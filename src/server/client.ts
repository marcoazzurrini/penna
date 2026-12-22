import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import type { ExecRequest } from "./execute.ts";
import { AlreadyRunning, lockFile, startServer, toWire, type PennaServer, type ServerInfo, type WireResult } from "./http.ts";
import { gitBranch, gitRoot, worktrees } from "./project.ts";

/** The running server for this project, if any. */
export async function findServer(root: string): Promise<ServerInfo | null> {
  let info: ServerInfo;
  try {
    info = JSON.parse(fs.readFileSync(lockFile(root), "utf8"));
  } catch {
    return null;
  }
  try {
    if (!Number.isInteger(info.port) || info.port < 1 || info.port > 65535 || info.url !== `http://localhost:${info.port}` || info.root !== root) return null;
    const res = await fetch(info.url + "/api/ping", { redirect: "error", signal: AbortSignal.timeout(1500) });
    const body = (await res.json()) as { root: string; branch?: string | null };
    // The branch can change while the server runs, so prefer the live answer.
    return body.root === root ? { ...info, branch: body.branch ?? info.branch ?? null } : null;
  } catch {
    return null;
  }
}

/**
 * Start `penna dev` as a detached background process and wait until it answers. With
 * `parent`, the server stops when the process with that pid is gone.
 */
export async function spawnServer(root: string, parent?: number): Promise<ServerInfo> {
  // argv[1] is the penna CLI script, whether it runs from src/ or dist/.
  const args = [process.argv[1], "dev", "--quiet", ...(parent ? ["--parent", String(parent)] : [])];
  const child = spawn(process.execPath, args, { cwd: root, detached: true, stdio: "ignore" });
  child.unref();
  for (let i = 0; i < 100; i++) {
    await new Promise((r) => setTimeout(r, 100));
    const info = await findServer(root);
    if (info) return info;
  }
  throw new Error("The penna server did not start.");
}

export interface WorktreeServer {
  /** Project root in that worktree. */
  root: string;
  branch: string | null;
  /** The worktree that `root` passed to `listServers` is in. */
  current: boolean;
  server: ServerInfo | null;
}

/**
 * The penna project in every git worktree of the repo, and its server when one runs.
 * When `.penna/` sits in a subfolder of the repo, the same subfolder is used in each worktree.
 */
export async function listServers(root: string): Promise<WorktreeServer[]> {
  const top = gitRoot(root);
  const real = (p: string) => {
    try {
      return fs.realpathSync(p);
    } catch {
      return path.resolve(p);
    }
  };
  const here = real(root);
  const rel = top ? path.relative(top, root) : "";
  const trees = top ? await worktrees(top) : [];
  const roots = trees.length ? trees.map((t) => path.join(t, rel)) : [root];
  return Promise.all(
    roots.map(async (r) => ({ root: r, branch: gitBranch(r), current: real(r) === here, server: await findServer(r) })),
  );
}

/**
 * Routes exec calls to the project's server. Uses a running server when there is one,
 * otherwise starts one: inside this process, or with `ownProcess` as a process of its
 * own that stops with this one.
 *
 * An agent's MCP server needs `ownProcess`. T3 Code lists the local servers of a chat,
 * and skips a server that runs in the agent's own process group.
 */
export class ExecClient {
  private local: PennaServer | null = null;
  private starting: Promise<PennaServer> | null = null;
  private spawning: Promise<ServerInfo> | null = null;
  /** Pid of the server this client started as its own process. */
  private spawned: number | null = null;
  private root: string;
  private ownProcess: boolean;

  constructor(root: string, opts: { ownProcess?: boolean } = {}) {
    this.root = root;
    this.ownProcess = opts.ownProcess ?? false;
  }

  /** Whether the project's server was started by this client and stops with it. */
  owns(info: ServerInfo): boolean {
    return this.local !== null || info.pid === this.spawned;
  }

  /** The project's server: a running one, else one started in this process. */
  async server(): Promise<{ info: ServerInfo; local: PennaServer | null }> {
    if (this.local) return { info: this.local.info, local: this.local };
    const remote = await findServer(this.root);
    if (remote) return { info: remote, local: null };
    if (this.ownProcess) {
      // Calls that arrive while the server starts share one start.
      this.spawning ??= spawnServer(this.root, process.pid).finally(() => {
        this.spawning = null;
      });
      const info = await this.spawning;
      // Another process may have won the start. Then the server is not ours to stop.
      this.spawned ??= info.pid;
      return { info, local: null };
    }
    // Calls that arrive while the server starts share one start.
    this.starting ??= startServer(this.root)
      .then((s) => {
        this.local = s;
        process.stderr.write(`penna: viewer at ${s.info.url}\n`);
        return s;
      })
      .finally(() => {
        this.starting = null;
      });
    try {
      const local = await this.starting;
      return { info: local.info, local };
    } catch (err) {
      // Another process started the project's server at the same moment. Use that one.
      const other = err instanceof AlreadyRunning ? await findServer(this.root) : null;
      if (!other) throw err;
      return { info: other, local: null };
    }
  }

  async exec(req: ExecRequest): Promise<WireResult & { info: ServerInfo }> {
    const { info, local } = await this.server();
    if (local) return { ...toWire(await local.exec(req)), info };
    const res = await fetch(info.url + "/api/exec", {
      method: "POST",
      redirect: "error",
      headers: { "content-type": "application/json", authorization: `Bearer ${info.token}` },
      body: JSON.stringify(req),
      // A little longer than the server allows a snippet and its screenshots.
      signal: AbortSignal.timeout(180_000),
    });
    if (!res.ok) throw new Error(`penna server refused the call (${res.status}): ${await res.text()}`);
    return { ...((await res.json()) as WireResult), info };
  }

  /**
   * Start the project's server if none runs, and tell it which T3 Code thread this
   * session runs in, so comments reach it before its first edit.
   */
  async hello(thread: string | undefined) {
    const { info, local } = await this.server();
    if (!thread) return;
    if (local) return local.hello(thread);
    // A server from an older version has no such route. Comments then wait for the first call.
    await fetch(info.url + "/api/hello", {
      redirect: "error",
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${info.token}` },
      body: JSON.stringify({ thread }),
      signal: AbortSignal.timeout(3000),
    }).catch(() => {});
  }

  async close() {
    await this.local?.close();
    if (this.spawned === null) return;
    const info = await findServer(this.root);
    if (info?.pid === this.spawned) {
      try {
        process.kill(this.spawned, "SIGTERM");
      } catch {}
    }
  }
}
