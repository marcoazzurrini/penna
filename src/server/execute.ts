import { createHash } from "node:crypto";
import type { FilmReport } from "../shared/motion.ts";
import type { LayoutReport, Renderer } from "./headless.ts";
import { Conflict, RecoveryRequired } from "./files.ts";
import { Metrics } from "./metrics.ts";
import { Snippets } from "./snippets.ts";
import { formatError, unpack } from "./snippet-protocol.ts";
import { randomId } from "./normalize.ts";
import { RunOutput, type FilmJob } from "./session.ts";
import { WorkDoc } from "./workdoc.ts";
import type { Store } from "./store.ts";

export interface Edit {
  find: string;
  replace: string;
  all?: boolean;
}

export interface ExecRequest {
  code?: string;
  expectedRevision?: number;
  sessionId?: string;
  requestId?: string;
  editId?: string;
  edits?: Edit[];
  /** The T3 Code thread of the agent that makes the call, so viewer comments can reach it. */
  thread?: string;
}

export interface Shot {
  id: string;
  name: string;
  png: Buffer;
}

export interface ExecResult {
  ok: boolean;
  outcome: "committed" | "unchanged" | "rejected" | "conflict" | "recovery";
  revision: number;
  verification?: { kind: string; id: string; error?: string }[];
  truncated?: boolean;
  replayed?: boolean;
  /** Print output, created ids, warnings, and errors, ready to show the agent. */
  text: string;
  editId?: string;
  shots: Shot[];
}

/** Longest the snippet may run before its first `await`, which catches most endless loops. */
const SYNC_LIMIT = 5000;
/** Longest a whole snippet may take, including the time it waits on Layout. */
const TOTAL_LIMIT = 60_000;

/**
 * Runs agent snippets against a working copy of the document and commits on success.
 * Evaluate and commit in order. Verification uses a snapshot outside the writer.
 */
export class Executor {
  private failed = new Map<string, { owner: string; code: string }>();
  private receipts = new Map<string, { digest: string; result: Promise<ExecResult>; expiry: number }>();
  private metrics: Metrics;
  private queue: Promise<unknown> = Promise.resolve();
  /** Called after a successful change, with the page the snippet worked on. */
  onCommit?: (page: string, req: ExecRequest) => void;
  /** Time limits in ms. Tests shorten them. */
  limits = { sync: SYNC_LIMIT, total: TOTAL_LIMIT };

  private store: Store;
  private renderer: Renderer;
  private snippets: Snippets;
  private url: () => string;

  constructor(store: Store, renderer: Renderer, iconDir: string, url: () => string, metrics = new Metrics()) {
    this.metrics = metrics;
    this.store = store;
    this.renderer = renderer;
    this.snippets = new Snippets(iconDir, renderer, metrics);
    this.url = url;
  }

  /** Deduplicate retries within one server session without retaining image buffers. */
  async run(req: ExecRequest): Promise<ExecResult> {
    if (!req.requestId) return this.enqueue(req);
    const key = JSON.stringify([req.sessionId ?? req.thread, req.requestId]);
    const digest = createHash("sha256").update(JSON.stringify([req.code, req.editId, req.edits, req.expectedRevision])).digest("hex");
    const now = Date.now();
    for (const [k, item] of this.receipts) if (item.expiry <= now) this.receipts.delete(k);
    const existing = this.receipts.get(key);
    if (existing) {
      if (existing.digest !== digest) {
        return { ok: false, outcome: "rejected", revision: this.store.rev, text: "requestId already used for a different request.", shots: [] };
      }
      this.metrics.add("replays");
      return existing.result;
    }
    if (this.receipts.size >= 128) {
      const oldest = [...this.receipts].find(([, v]) => Number.isFinite(v.expiry));
      if (!oldest) return { ok: false, outcome: "rejected", revision: this.store.rev, text: "Too many pending requests.", shots: [] };
      this.receipts.delete(oldest[0]);
    }
    const result = this.enqueue(req);
    const item = { digest, expiry: Infinity, result: result.then((r): ExecResult => {
      item.expiry = Date.now() + 10 * 60_000;
      const note = r.shots.length ? " Images omitted. Request verification separately." : "";
      return { ...r, shots: [], replayed: true, text: r.text + "\nPrevious result." + note };
    }, (): ExecResult => {
      item.expiry = Date.now() + 10 * 60_000;
      return { ok: false, outcome: "recovery", revision: this.store.rev, text: "Outcome unknown. Inspect the design before retrying.", shots: [] };
    }) };
    this.receipts.set(key, item);
    return result;
  }

  private enqueue(req: ExecRequest): Promise<ExecResult> {
    const start = performance.now();
    const write = this.queue.then(() => {
      this.metrics.elapsed("queue", start);
      return this.runNow(req);
    });
    this.queue = write.then(() => {}, () => {});
    // Only evaluation and commit hold the writer. Each render keeps its own snapshot.
    return write.then(async (result) => {
      const r = typeof result === "function" ? await result() : result;
      this.metrics.add(r.outcome);
      if (r.truncated) this.metrics.add("truncated");
      return r;
    }).finally(() => this.metrics.elapsed("total", start));
  }

  private async runNow(req: ExecRequest): Promise<ExecResult | (() => Promise<ExecResult>)> {
    const base = this.store.rev;
    const rejected = { ok: false, outcome: "rejected", revision: base, shots: [] } as const;
    if (req.expectedRevision !== undefined && req.expectedRevision !== base) {
      return { ...rejected, shots: [], outcome: "conflict", text: "Revision changed. Read the current design before editing." };
    }
    const key = req.sessionId ?? req.thread ?? "";
    let code = req.code ?? "";
    if (req.editId) {
      const prev = this.failed.get(req.editId);
      if (!prev || prev.owner !== key) {
        return { ...rejected, text: `Unknown editId "${req.editId}". Send the full snippet as code instead.`, shots: [] };
      }
      code = prev.code;
      for (const e of req.edits ?? []) {
        if (!e.find) return this.fail(req, code, "Edit failed: find is empty.");
        const count = code.split(e.find).length - 1;
        if (count === 0) return this.fail(req, code, `Edit failed: text not found: ${JSON.stringify(e.find.slice(0, 80))}`);
        if (count > 1 && !e.all) return this.fail(req, code, `Edit failed: text found ${count} times; make it unique or set all:true: ${JSON.stringify(e.find.slice(0, 80))}`);
        code = e.all ? code.split(e.find).join(e.replace) : code.replace(e.find, () => e.replace);
      }
    }
    if (!code.trim()) return { ...rejected, text: "Empty snippet.", shots: [] };

    const previous = this.store.get();
    let snapshot = previous;
    let page: string;
    let committed = false;
    const output = new RunOutput();
    try {
      const start = performance.now();
      const result = await this.snippets.evaluate(this.store, key, code, this.limits)
        .finally(() => this.metrics.elapsed("evaluate", start));
      Object.assign(output, result.output);
      for (const [name, count] of Object.entries(output.operations)) this.metrics.operation(name, count);
      if (result.error !== undefined) throw new Error(result.error);
      page = result.page;
      if (result.edit) {
        const doc = unpack(result.edit, previous);
        const touched = new Set(doc.pages.filter((p, i) => p !== previous.pages[i]).map((p) => p.id));
        const start = performance.now();
        try { committed = this.store.commit(doc, touched, base, page); }
        finally { this.metrics.elapsed("commit", start); }
        if (committed) snapshot = this.store.get();
      }
    } catch (err) {
      if (err instanceof RecoveryRequired || err instanceof Conflict) {
        return { ...rejected, shots: [], outcome: err instanceof Conflict ? "conflict" : "recovery", text: err.message };
      }
      let message = formatError(err);
      if (message.startsWith("ReferenceError")) message += ". Globals are listed in the penna skill (read_skill tool, or `penna skill`).";
      return this.fail(req, code, message, output);
    }
    if (committed) this.onCommit?.(page, req);
    const revision = committed ? this.store.rev : base;
    if (req.editId) this.failed.delete(req.editId);
    for (const p of this.store.problems()) output.warn(p);
    return () => this.verify(output, new WorkDoc(snapshot, page), committed, revision);
  }

  close() {
    this.snippets.close();
  }

  private async verify(output: RunOutput, snapshot: WorkDoc, committed: boolean, revision: number): Promise<ExecResult> {
    const shots: Shot[] = [];
    const verification: NonNullable<ExecResult["verification"]> = [];
    const start = performance.now();
    const doc = snapshot.doc;
    const job = async (kind: string, id: string, run: () => Promise<void>) => {
      try {
        if (performance.now() - start > 60_000) throw new Error("Verification budget exhausted.");
        await run();
        verification.push({ kind, id });
      } catch (err) {
        const error = formatError(err);
        verification.push({ kind, id, error });
        this.metrics.add("verificationFailed");
        output.warn(`Rendering failed: ${error} (${kind} ${id}).${committed ? " Edit already saved." : ""}`);
      }
    };
    const layouts = new Map<string, LayoutReport>();
    for (const { ids, scale } of output.shotJobs) {
      for (const id of ids) await job("Screenshot", id, async () => {
        const collect = output.checkJobs.includes(id) && !layouts.has(id);
        const png = await this.renderer.screenshot(doc, snapshot, id, scale, collect ? (r) => layouts.set(id, r) : undefined);
        shots.push({ id, name: snapshot.nameOf(id), png });
      });
    }
    for (const id of output.checkJobs) await job("Check", id, async () => {
      const report = layouts.get(id) ?? await this.renderer.layout(doc, snapshot, id);
      output.print(formatProblems(snapshot.nameOf(id), report));
    });
    for (const film of output.filmJobs) await job(film.image ? "Filmstrip" : "Motion", film.req.target, async () => {
      const name = snapshot.nameOf(film.req.target);
      const { report, png } = await this.renderer.film(doc, snapshot, film.req, film.image);
      if (png) shots.push({ id: film.req.target, name: `filmstrip of ${name}`, png });
      output.print(formatFilm(name, film, report));
    });
    if (verification.length) this.metrics.elapsed("verify", start);
    return { ok: true, outcome: committed ? "committed" : "unchanged", revision, verification, truncated: output.truncated, text: output.summary(this.url(), committed), shots };
  }

  private fail(req: ExecRequest, code: string, message: string, output?: RunOutput): ExecResult {
    const id = req.editId ?? randomId(8);
    this.failed.set(id, { owner: req.sessionId ?? req.thread ?? "", code });
    if (this.failed.size > 50) this.failed.delete(this.failed.keys().next().value!);
    const out = output?.outputLines.length ? "\nOutput before the error:\n" + output.outputLines.join("\n") : "";
    return {
      ok: false,
      outcome: "rejected", revision: this.store.rev, truncated: output?.truncated,
      editId: id,
      text: `Error: ${message}\nNo design changes saved. Fix it by calling execute with editId "${id}" and edits.${out}`,
      shots: [],
    };
  }
}

function formatFilm(name: string, job: FilmJob, r: FilmReport): string {
  const lines: string[] = [];
  const moving = r.tracks.length + r.hidden > 0;
  const when = r.times.map((t) => Math.round(t)).join(", ");
  lines.push(`Motion ${name} (${job.cause}): ` + (moving ? `${Math.round(r.duration)} ms, sampled at ${when} ms` : "nothing animates"));
  for (const t of r.tracks) lines.push(`  ${t.name} (${t.id}) ${t.property}: ${t.values.join(" → ")}`);
  if (r.hidden) lines.push(`  ${r.hidden} more animation(s) not listed: no visible change, or over the limit.`);
  if (r.outside && !moving) lines.push(`  ${r.outside} animation(s) ran outside ${name}.`);
  for (const p of r.problems) lines.push("  Problem: " + p);
  return lines.join("\n");
}

function formatProblems(name: string, r: LayoutReport): string {
  if (!r.problems.length) return `Check ${name}: no layout problems (${r.width}×${r.height}).`;
  return `Check ${name} (${r.width}×${r.height}): ${r.problems.length} problem(s)\n` + r.problems.map((p) => "  " + p).join("\n");
}
