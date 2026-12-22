import vm from "node:vm";
import type { PennaDoc } from "../shared/types.ts";
import type { LayoutReport } from "./headless.ts";
import { Icons } from "./icons.ts";
import { Session } from "./session.ts";
import { formatError, pack, unpack, type Evaluate, type FromChild, type ToChild } from "./snippet-protocol.ts";

const icons = new Icons(process.argv[2]);
const contexts = new Map<string, vm.Context>();
const layouts = new Map<number, PromiseWithResolvers<LayoutReport>>();
const send = (message: FromChild) => process.send!(message);
let snapshot: PennaDoc | undefined;
let job = 0;

function freeze(value: unknown) {
  if (!value || typeof value !== "object" || Object.isFrozen(value)) return;
  Object.freeze(value);
  for (const child of Object.values(value)) freeze(child);
}

async function evaluate(req: Evaluate) {
  const base = snapshot = unpack(req.doc, snapshot);
  freeze(base);
  const ctx = contexts.get(req.key) ?? vm.createContext({});
  contexts.delete(req.key);
  contexts.set(req.key, ctx);
  if (contexts.size > 32) contexts.delete(contexts.keys().next().value!);
  const session = new Session({
    get: () => base, reservedPageIds: () => req.reserved, sizes: new Map(req.sizes),
    rev: req.rev, selection: req.selection, viewing: req.viewing,
  }, icons, {
    layout(doc, _index, target) {
      const result = Promise.withResolvers<LayoutReport>();
      layouts.set(++job, result);
      send({ type: "layout", id: req.id, job, target, doc: pack(doc, base) });
      return result.promise;
    },
  });
  const result = () => ({ type: "result" as const, id: req.id, page: session.work.pageId, output: session.output });
  try {
    const api = session.api();
    Object.defineProperties(ctx, {
      page: { get: () => session.work.pageId, configurable: true, enumerable: true },
      __pennaApi: { value: Object.values(api), configurable: true },
    });
    const source = `(function (${Object.keys(api).join(", ")}) { return (async () => {\n${req.code}\n})(); })(...__pennaApi)`;
    const script = new vm.Script(source, { filename: "snippet.js", lineOffset: -1 });
    await script.runInContext(ctx, { timeout: req.sync });
    session.close();
    if (req.verify) session.work.verify();
    session.checkTriggers();
    // Drain queued microtasks under the parent's watchdog before accepting the result.
    await new Promise<void>((resolve) => setImmediate(resolve));
    send({ ...result(), edit: session.changed ? pack(session.doc, base) : undefined });
  } catch (error) {
    send({ ...result(), error: formatError(error) });
  } finally {
    layouts.clear();
    session.close();
    Reflect.deleteProperty(ctx, "__pennaApi");
    Reflect.deleteProperty(ctx, "page");
  }
}

process.on("message", (msg: ToChild) => {
  if (msg.type === "evaluate") return void evaluate(msg);
  const pending = layouts.get(msg.job);
  if (!pending) return;
  layouts.delete(msg.job);
  if (msg.report) pending.resolve(msg.report);
  else pending.reject(new Error(msg.error));
});
process.on("disconnect", () => process.exit(0));
send({ type: "ready" });
