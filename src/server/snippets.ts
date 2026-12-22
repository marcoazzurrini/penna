import { fork, type ChildProcess } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { PennaDoc } from "../shared/types.ts";
import type { Metrics } from "./metrics.ts";
import type { Renderer } from "./headless.ts";
import { formatError, pack, unpack, type FromChild, type Result, type ToChild } from "./snippet-protocol.ts";
import type { Store } from "./store.ts";
import { WorkDoc } from "./workdoc.ts";

interface Run {
  id: number;
  base: PennaDoc;
  result: PromiseWithResolvers<Result>;
}

/** One warm evaluator for the serialized writer. Only the server can commit. */
export class Snippets {
  private child?: ChildProcess;
  private active?: Run;
  private last?: PennaDoc;
  private ready?: PromiseWithResolvers<void>;
  private closed = false;
  private serial = 0;
  private icons: string;
  private renderer: Renderer;

  private metrics: Metrics;

  constructor(icons: string, renderer: Renderer, metrics: Metrics) {
    this.metrics = metrics;
    this.icons = icons;
    this.renderer = renderer;
  }

  private start() {
    const source = import.meta.url.endsWith(".ts");
    const file = fileURLToPath(new URL(source ? "./snippet-worker.ts" : "./snippet-worker.js", import.meta.url));
    const code = source ? path.dirname(path.dirname(file)) : file;
    const pkg = fileURLToPath(new URL(source ? "../../package.json" : "../package.json", import.meta.url));
    const child = fork(file, [this.icons], {
      env: {}, cwd: path.dirname(file), stdio: ["ignore", "ignore", "ignore", "ipc"],
      execArgv: ["--permission", "--max-old-space-size=256", "--disable-proto=throw",
        "--allow-fs-read=" + code, "--allow-fs-read=" + pkg, "--allow-fs-read=" + path.dirname(this.icons)],
    });
    this.metrics.add("evaluatorStarts");
    this.child = child;
    this.ready = Promise.withResolvers<void>();
    child.on("message", (message: FromChild) => {
      if (this.child !== child) return;
      if (message.type === "ready") return this.ready?.resolve();
      const run = this.active;
      if (!run || message.id !== run.id) return;
      if (message.type === "result") run.result.resolve(message);
      else void this.layout(run, message);
    });
    const failed = () => {
      if (this.child === child) this.stop(new Error("Snippet process stopped unexpectedly. Session globals were reset."));
    };
    child.on("error", failed);
    child.once("exit", failed);
    child.unref();
  }

  private send(message: ToChild) {
    const child = this.child!;
    child.send(message, (error) => {
      if (error && child === this.child) this.stop(error);
    });
  }

  private async layout(run: Run, message: Extract<FromChild, { type: "layout" }>) {
    const { id, job, target } = message;
    try {
      const doc = unpack(message.doc, run.base);
      const report = await this.renderer.layout(doc, new WorkDoc(doc, null), target);
      if (this.active === run) this.send({ type: "layout", id, job, report });
    } catch (error) {
      if (this.active === run) this.send({ type: "layout", id, job, error: formatError(error) });
    }
  }

  async evaluate(store: Store, key: string, code: string, limits: { sync: number; total: number }) {
    if (this.closed) throw new Error("Snippet executor is closed.");
    const base = store.get();
    const id = ++this.serial;
    const request: ToChild = {
      type: "evaluate", id, key, code, sync: limits.sync, doc: pack(base, this.last),
      rev: store.rev, viewing: store.viewing, selection: store.selection, sizes: [...store.sizes],
      reserved: store.reservedPageIds(), verify: !!process.env.PENNA_VERIFY_INDEX,
    };
    if (!this.child) this.start();
    this.child!.channel?.ref();
    let timer = setTimeout(() => this.stop(new Error("Snippet process failed to start.")), 10_000);
    try {
      await this.ready!.promise;
      clearTimeout(timer);
      if (!this.child) throw new Error("Snippet executor stopped.");
      const result = Promise.withResolvers<Result>();
      this.active = { id, base, result };
      timer = setTimeout(() => {
        this.metrics.add("evaluatorTimeouts");
        this.stop(new Error(`The snippet did not finish within ${limits.total / 1000} s. Session globals were reset.`), false);
      }, limits.total);
      this.send(request);
      const response = await result.promise;
      this.last = base;
      return response;
    } finally {
      clearTimeout(timer);
      this.active = undefined;
      this.child?.channel?.unref();
    }
  }

  private stop(error: Error, failure = true) {
    if (failure) this.metrics.add("evaluatorFailures");
    const child = this.child;
    this.child = undefined;
    this.last = undefined;
    this.ready?.reject(error);
    this.active?.result.reject(error);
    this.active = undefined;
    child?.kill("SIGKILL");
  }

  close() {
    this.closed = true;
    this.stop(new Error("Snippet executor is closed."), false);
  }
}
