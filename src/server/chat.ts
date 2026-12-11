import { execFile } from "node:child_process";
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
