import type { PennaDoc, PennaNode, PennaPage } from "../shared/types.ts";
import type { LayoutReport } from "./headless.ts";
import type { RunOutput } from "./session.ts";
import type { Selection } from "./store.ts";

// Numeric references are positions in the last immutable snapshot sent by the
// server. A worker never speculatively advances its cache to an uncommitted edit.
interface Delta extends Omit<PennaDoc, "pages"> {
  pages: (number | { id: string; name: string; children: (number | PennaNode)[] })[];
}

export function pack(doc: PennaDoc, base?: PennaDoc): Delta {
  return { ...doc, pages: doc.pages.map((page, i) => {
    const prev = base?.pages[i];
    if (page === prev) return i;
    return { ...page, children: page.children.map((n, j) => n === prev?.children[j] ? j : n) };
  }) };
}

export function unpack(delta: Delta, base?: PennaDoc): PennaDoc {
  const pages = delta.pages.map((p, i): PennaPage => {
    const prev = base?.pages[i];
    if (typeof p === "number") {
      if (!prev || p !== i) throw new Error("Missing page snapshot.");
      return prev;
    }
    return { id: p.id, name: p.name, children: p.children.map((n, j) => {
      if (typeof n !== "number") return n;
      if (n !== j || !prev?.children[j]) throw new Error("Missing screen snapshot.");
      return prev.children[j];
    }) };
  });
  return { version: 2, pages, variables: delta.variables, themes: delta.themes, keyframes: delta.keyframes };
}

export interface Evaluate {
  type: "evaluate";
  id: number;
  key: string;
  code: string;
  sync: number;
  doc: Delta;
  rev: number;
  viewing: string | null;
  selection: Selection | null;
  sizes: [string, [number, number]][];
  reserved: string[];
  verify: boolean;
}

export type ToChild = Evaluate | { type: "layout"; id: number; job: number; report?: LayoutReport; error?: string };
export type Result = { type: "result"; id: number; output: RunOutput; page: string; edit?: Delta; error?: string };
export type FromChild = Result | { type: "layout"; id: number; job: number; target: string; doc: Delta } | { type: "ready" };

export function formatError(err: unknown): string {
  // Errors thrown by snippet code come from the sandbox realm, so instanceof Error fails.
  if (!err || typeof err !== "object" || !("message" in err)) return String(err);
  const e = err as { message: string; name?: string; stack?: string; code?: string };
  if (e.code === "ERR_SCRIPT_EXECUTION_TIMEOUT") return `The snippet ran for too long (${e.message.match(/\d+ms/)?.[0] ?? "time limit"}). Look for a loop that never ends.`;
  const m = e.stack?.match(/snippet\.js:(\d+)/);
  const prefix = e.name && e.name !== "Error" ? e.name + ": " : "";
  return prefix + e.message + (m ? ` (line ${m[1]})` : "");
}
