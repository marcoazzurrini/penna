import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/** Fixed-cardinality counters. Never accept arbitrary labels or payloads. */
const bounds = [1, 5, 10, 25, 50, 100, 250, 500, 1000, 2500, 5000, 15000, 60000];
type Phase = "queue" | "evaluate" | "commit" | "verify" | "total" | "dictation" | "publish";
type Count = "evaluatorStarts" | "evaluatorTimeouts" | "evaluatorFailures" | "savesRolledBack" | "commitsRecovered" | "replays" | "committed" | "unchanged" | "rejected" | "conflict" | "recovery" | "verificationFailed" | "truncated" | "commentsSent" | "commentsFailed" | "socketBytes" | "dictations" | "dictationFailed";

export class Metrics {
  private file?: string;
  private timer?: NodeJS.Timeout;
  private operations: Record<string, number> = {};
  private since = Date.now();
  private counts: Partial<Record<Count, number>> = {};
  private times: Partial<Record<Phase, number[]>> = {};

  /** Persistence is opt-in. Keep only the current seven-day window per worktree. */
  constructor(root?: string, directory = path.join(os.homedir(), ".cache", "penna", "stats")) {
    if (!root) return;
    this.file = path.join(directory, createHash("sha256").update(root).digest("hex") + ".json");
    try {
      if (fs.statSync(this.file).size > 64 * 1024) return;
      const data = JSON.parse(fs.readFileSync(this.file, "utf8"));
      if (!Number.isSafeInteger(data.since) || Date.now() - data.since >= 7 * 86400_000) return;
      const counters = (value: Record<string, number>) =>
        Object.values(value).every((n) => Number.isSafeInteger(n) && n >= 0);
      if (!counters(data.counts) || !counters(data.operations)) return;
      if (!Object.values(data.times).every((b) => Array.isArray(b) && b.length === bounds.length + 1 && b.every(Number.isSafeInteger))) return;
      this.since = data.since;
      this.counts = data.counts;
      this.operations = data.operations;
      this.times = data.times;
    } catch { /* Missing or invalid metrics never prevent opening a design. */ }
  }

  private schedule() {
    if (!this.file || this.timer) return;
    if (Date.now() - this.since >= 7 * 86400_000) this.reset();
    this.timer = setTimeout(() => this.flush(), 5000);
    this.timer.unref();
  }

  flush() {
    if (!this.file) return;
    clearTimeout(this.timer);
    this.timer = undefined;
    const tmp = this.file + "." + randomUUID();
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
      const { since, counts, operations, times } = this;
      fs.writeFileSync(tmp, JSON.stringify({ since, counts, operations, times }), { flag: "wx", mode: 0o600 });
      fs.renameSync(tmp, this.file);
    } catch {
      process.stderr.write("penna: could not persist local metrics.\n");
    }
  }

  private reset() {
    this.counts = {};
    this.operations = {};
    this.times = {};
    this.since = Date.now();
  }

  /** Names come only from the fixed Session API, never from snippet arguments. */
  operation(name: string, count = 1) {
    this.schedule();
    this.operations[name] = (this.operations[name] ?? 0) + count;
  }

  add(name: Count, amount = 1) {
    this.schedule();
    this.counts[name] = (this.counts[name] ?? 0) + amount;
  }

  elapsed(name: Phase, start: number) {
    this.schedule();
    const buckets = this.times[name] ??= Array<number>(bounds.length + 1).fill(0);
    const ms = performance.now() - start;
    const i = bounds.findIndex((limit) => ms <= limit);
    buckets[i < 0 ? bounds.length : i]++;
  }

  report(reset = false) {
    if (reset || (this.file && Date.now() - this.since >= 7 * 86400_000)) {
      this.reset();
      this.flush();
    }
    const phases = Object.fromEntries(Object.entries(this.times).map(([name, buckets]) => {
      const samples = buckets.reduce((sum, n) => sum + n, 0);
      const percentile = (q: number) => {
        let rank = Math.ceil(samples * q);
        return bounds[buckets.findIndex((n) => (rank -= n) <= 0)] ?? ">60000";
      };
      return [name, { samples, p50UpperMs: percentile(.5), p95UpperMs: percentile(.95), buckets: [...buckets] }];
    }));
    return { persistent: !!this.file, since: new Date(this.since).toISOString(), counts: { ...this.counts }, operations: { ...this.operations }, bucketUpperMs: [...bounds, ">60000"], phases };
  }
}
