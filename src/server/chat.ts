import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// Comments from the viewer go to the chat of the agent that works on the design. Only
// T3 Code is supported: it gives each agent session its thread id, and its CLI can send
// a message to a thread.

/** The T3 Code thread this process runs in, if it was started by a T3 Code agent. */
export function ownThread(): string | undefined {
  return validThread(process.env.T3CODE_THREAD_ID) ? process.env.T3CODE_THREAD_ID : undefined;
}

/** A thread id is passed to a command, so it must not read as a flag or hold anything odd. */
export function validThread(id: unknown): id is string {
  return typeof id === "string" && /^[A-Za-z0-9][\w.:-]{0,127}$/.test(id);
}

/** The agents that used a project's canvas. */
export interface Threads {
  /** The thread that last changed the design. */
  editedBy: string | null;
  /** The thread that last called at all. */
  calledBy: string | null;
}

/**
 * Where a project's threads are kept. The server stops with the agent session that
 * started it, and a new one must still know where comments go. The file is outside the
 * project, so it never shows up in git.
 */
function threadsFile(root: string): string {
  const dir = process.env.PENNA_CACHE_DIR ?? path.join(os.homedir(), ".cache", "penna");
  return path.join(dir, "threads", crypto.createHash("sha256").update(root).digest("hex").slice(0, 16) + ".json");
}

export function loadThreads(root: string): Threads {
  try {
    const saved = JSON.parse(fs.readFileSync(threadsFile(root), "utf8")) as Partial<Threads>;
    return { editedBy: validThread(saved.editedBy) ? saved.editedBy : null, calledBy: validThread(saved.calledBy) ? saved.calledBy : null };
  } catch {
    return { editedBy: null, calledBy: null };
  }
}

export function saveThreads(root: string, threads: Threads) {
  try {
    const file = threadsFile(root);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(threads));
  } catch {
    // Comments still work until the server stops.
  }
}

function t3Cli(): string {
  const fromEnv = process.env.T3CODE_CLI_PATH;
  if (fromEnv && fs.existsSync(fromEnv)) return fromEnv;
  const home = path.join(process.env.T3CODE_HOME ?? path.join(os.homedir(), ".t3"), "bin", "t3");
  return fs.existsSync(home) ? home : "t3";
}

/** Send `text` to a T3 Code thread as a user message. A busy thread gets it as its next turn. */
export function sendToThread(thread: string, text: string): Promise<void> {
  return new Promise((resolve, reject) => {
    // The message goes over stdin, so its content can never be read as an argument.
    const child = execFile(t3Cli(), ["thread", "send", thread, "-"], { timeout: 30_000 }, (err, _out, stderr) => {
      if (!err) return resolve();
      const why = (err as NodeJS.ErrnoException).code === "ENOENT" ? "The T3 Code command line (t3) was not found." : stderr.trim().split("\n").pop() || err.message;
      reject(new Error(why));
    });
    child.stdin?.end(text);
  });
}
