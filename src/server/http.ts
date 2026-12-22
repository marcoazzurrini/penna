import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { WebSocketServer, type WebSocket } from "ws";
import { cleanComments, formatComments } from "../shared/comments.ts";
import { indexDoc } from "../shared/tree.ts";
import { loadThreads, saveThreads, sendToThread, validThread, type Threads } from "./chat.ts";
import { Executor, type ExecRequest, type ExecResult } from "./execute.ts";
import { fontsCss } from "./fonts.ts";
import { Headless } from "./headless.ts";
import { pkgPath, resolveDep } from "./paths.ts";
import { defaultPort, gitBranch, portAllowed, repoName } from "./project.ts";
import { Store } from "./store.ts";
import { Tailwind } from "./tailwind.ts";
import { Dictation } from "./dictation/ears.ts";
import { Metrics } from "./metrics.ts";
import { Wire } from "./wire.ts";

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".avif": "image/avif",
  ".woff2": "font/woff2",
  ".json": "application/json",
};

export interface ServerInfo {
  port: number;
  pid: number;
  url: string;
  root: string;
  /** Repository name, which stays the same in every worktree. */
  project: string;
  /** Branch checked out when the server started. Use `gitBranch()` for the current one. */
  branch: string | null;
  /** Secret required by /api/exec. Only readable by the local user, via the lock file. */
  token: string;
}

const MAX_BODY = 32 * 1024 * 1024;

/** Thrown by `startServer` when another process already serves this project. */
export class AlreadyRunning extends Error {
  readonly port: number;

  constructor(port: number) {
    super(`penna is already running for this project on port ${port}.`);
    this.port = port;
  }
}

/** Whether a penna server for `root` answers on `port`. */
async function servesRoot(port: number, root: string): Promise<boolean> {
  try {
    const res = await fetch(`http://localhost:${port}/api/ping`, { signal: AbortSignal.timeout(1000) });
    return ((await res.json()) as { root?: string }).root === root;
  } catch {
    return false;
  }
}

export interface PennaServer {
  info: ServerInfo;
  store: Store;
  exec(req: ExecRequest): Promise<ExecResult>;
  /** An agent session says which T3 Code thread it runs in, before its first call. */
  hello(thread: unknown): void;
  /** Where viewer comments go. Tests replace `send`. */
  chat: { send(thread: string, text: string): Promise<void> };
  close(): Promise<void>;
}

/** JSON-safe form of an exec result, used over HTTP. */
export interface WireResult extends Omit<ExecResult, "shots"> {
  shots: { id: string; name: string; png: string }[];
}

export function toWire(r: ExecResult): WireResult {
  return { ...r, shots: r.shots.map((s) => ({ id: s.id, name: s.name, png: s.png.toString("base64") })) };
}

export function lockFile(root: string) {
  return path.join(root, ".penna", ".server.json");
}

/**
 * Start the server. The port defaults to one derived from `root`; pass 0 for any free port.
 * Throws `AlreadyRunning` if a port it tries is held by a penna server for the same
 * project, which happens when two processes start at once.
 */
export async function startServer(root: string, preferredPort = defaultPort(root)): Promise<PennaServer> {
  const store = new Store(root);
  store.ensureDir();
  store.watch();

  const clientDir = pkgPath("dist", "client");
  const iconDir = path.join(resolveDep("lucide-static"), "icons");
  const project = repoName(root);
  const wire = new Wire(project, await Tailwind.create(), () => gitBranch(root));
  const dictation = new Dictation();
  const metrics = new Metrics(process.env.PENNA_STATS === "1" ? root : undefined);
  if (store.recovery) metrics.add(store.recovery);

  let url = "";
  const headless = new Headless(() => url, (doc) => wire.cssFor(doc));
  const executor = new Executor(store, headless, iconDir, () => url, metrics);

  const clients = new Set<WebSocket>();
  let active: WebSocket | undefined;

  store.on("change", (files: Set<string>, focus?: string) => {
    if (!clients.size) return;
    const started = performance.now();
    const msg = wire.update(store.get(), store.rev, files, store.problems());
    if (focus) msg.focus = focus;

    const text = JSON.stringify(msg);
    for (const ws of clients) {
      if (ws.bufferedAmount > 8 * 1024 * 1024) ws.terminate(); // reconnect with a full snapshot
      else if (ws.readyState === ws.OPEN) ws.send(text);
    }
    metrics.add("socketBytes", Buffer.byteLength(text) * clients.size);
    metrics.elapsed("publish", started);
  });

  // Viewer comments go to the agent that last edited the design, or else to the one that
  // last called. Only agents inside T3 Code send a thread id.
  const chat = { send: sendToThread };
  const threads = loadThreads(root);
  const note = (key: keyof Threads, thread: unknown) => {
    if ((thread !== null && !validThread(thread)) || threads[key] === thread) return;
    threads[key] = thread;
    saveThreads(root, threads);
  };
  const exec = (req: ExecRequest) => {
    return executor.run(req).then((result) => {
      if (result.ok && !result.replayed) note("calledBy", req.thread);
      return result;
    });
  };
  // A session that just started is the one the user talks to, also before it edits. A
  // thread saved by an earlier session must not keep the comments.
  const hello = (thread: unknown) => {
    if (!validThread(thread)) return;
    if (threads.editedBy !== thread) note("editedBy", null);
    note("calledBy", thread);
  };

  async function sendComments(input: unknown): Promise<{ ok: boolean; error?: string }> {
    const comments = cleanComments(input);
    if (!comments.length) return { ok: false, error: "There is no comment to send." };
    const thread = threads.editedBy ?? threads.calledBy;
    if (!thread) return { ok: false, error: "No T3 Code agent has used this canvas yet. Copy the comments instead." };
    const doc = store.get();
    try {
      await chat.send(thread, formatComments(doc, indexDoc(doc), comments));
      return { ok: true };
    } catch (err) {
      return { ok: false, error: `Could not send to T3 Code: ${(err as Error).message}` };
    }
  }
  const token = crypto.randomBytes(32).toString("base64url");
  let port = 0;

  // Browsers let any website send requests to localhost. Reject requests whose Host is
  // not ours (DNS rebinding) and cross-site WebSockets. /api/exec also needs the token.
  const hostOk = (req: http.IncomingMessage) => {
    const host = (req.headers.host ?? "").toLowerCase();
    return host === `localhost:${port}` || host === `127.0.0.1:${port}` || host === `[::1]:${port}`;
  };
  const originOk = (req: http.IncomingMessage) => {
    const origin = req.headers.origin;
    return !origin || origin === `http://localhost:${port}` || origin === `http://127.0.0.1:${port}` || origin === `http://[::1]:${port}`;
  };
  const tokenOk = (req: http.IncomingMessage) => {
    const given = Buffer.from(String(req.headers.authorization ?? ""));
    const want = Buffer.from(`Bearer ${token}`);
    return given.length === want.length && crypto.timingSafeEqual(given, want);
  };
  executor.onCommit = (_page, req) => {
    note("editedBy", req.thread);
  };

  const server = http.createServer(async (req, res) => {
    try {
      await handle(req, res);
    } catch (err) {
      if (res.headersSent) return res.destroy();
      res.writeHead(500, { "content-type": "text/plain" });
      res.end(String((err as Error)?.message ?? err));
    }
  });

  async function handle(req: http.IncomingMessage, res: http.ServerResponse) {
    res.setHeader("x-content-type-options", "nosniff");
    res.setHeader("x-frame-options", "DENY");
    if (!hostOk(req)) return deny(res, 421, "Unknown host.");
    const u = new URL(req.url ?? "/", "http://x");
    const p = decodeURIComponent(u.pathname);

    if (p === "/api/ping") return json(res, { ok: true, root, project, branch: gitBranch(root), url, pid: process.pid });
    if (p === "/api/stats") {
      if (!tokenOk(req) || !originOk(req)) return deny(res, 403, "Missing or wrong token.");
      if (req.method !== "GET" && req.method !== "POST") return deny(res, 405, "Use GET or POST.");
      return json(res, metrics.report(req.method === "POST"));
    }
    if (p === "/api/dictate") {
      if (req.method !== "POST") return deny(res, 405, "Use POST.");
      if (req.headers.origin !== "http://" + req.headers.host) return deny(res, 403, "Use the local viewer.");
      if (req.headers["content-type"] !== "audio/pcm") return deny(res, 415, "Expected mono PCM.");
      const size = Number(req.headers["content-length"]);
      if (!Number.isInteger(size) || size < 6400 || size > 62 * 32000 || size % 2) return deny(res, 400, "Invalid recording length.");
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk);
      const start = performance.now();
      try {
        const text = await dictation.transcribe(Buffer.concat(chunks));
        metrics.add("dictations");
        return json(res, { text });
      } catch (error) {
        metrics.add("dictationFailed");
        return deny(res, 503, (error as Error).message);
      } finally {
        metrics.elapsed("dictation", start);
      }
    }
    if (p === "/api/exec") {
      if (req.method !== "POST") return deny(res, 405, "Use POST.");
      if (!originOk(req) || !tokenOk(req)) return deny(res, 403, "Missing or wrong token.");
      if (!String(req.headers["content-type"] ?? "").startsWith("application/json")) return deny(res, 415, "Send application/json.");
      const body = JSON.parse(await readBody(req)) as ExecRequest;
      return json(res, toWire(await exec(body)));
    }
    if (p === "/api/hello") {
      if (req.method !== "POST") return deny(res, 405, "Use POST.");
      if (!originOk(req) || !tokenOk(req)) return deny(res, 403, "Missing or wrong token.");
      hello((JSON.parse(await readBody(req)) as { thread?: unknown }).thread);
      return json(res, { ok: true });
    }
    if (p === "/fonts.css") {
      const families = (u.searchParams.get("f") ?? "").split("|").filter(Boolean);
      const fonts = await fontsCss(families);
      // An answer cut short by a network failure must not stick in the browser's cache.
      res.writeHead(200, { "content-type": "text/css; charset=utf-8", "cache-control": fonts.complete ? "max-age=3600" : "no-store" });
      return res.end(fonts.css);
    }
    if (p.startsWith("/icon/")) {
      const name = path.basename(p.slice(6), ".svg");
      return sendFile(res, path.join(iconDir, name + ".svg"), "max-age=86400");
    }
    if (p.startsWith("/files/")) {
      // Never serve dotfiles such as .server.json, which holds the exec token.
      if (p.split("/").some((seg) => seg.startsWith("."))) return deny(res, 404, "Not found");
      const asset = safeJoin(store.dir, p.slice(7));
      const type = MIME[path.extname(asset).toLowerCase()];
      if (!asset || !type || !/^(image|font)\//.test(type)) return deny(res, 404, "Not found");
      if (fs.existsSync(asset) && fs.realpathSync(asset) !== path.join(fs.realpathSync(store.dir), p.slice(7))) return deny(res, 404, "Not found");
      res.setHeader("content-security-policy", "default-src 'none'; style-src 'unsafe-inline'; sandbox");
      return sendFile(res, asset);
    }
    const file = safeJoin(clientDir, p === "/" ? "index.html" : p.slice(1));
    if (file && fs.existsSync(file) && fs.statSync(file).isFile()) return sendFile(res, file);
    return sendFile(res, path.join(clientDir, "index.html"));
  }

  const wss = new WebSocketServer({ noServer: true, maxPayload: 2 * 1024 * 1024 });
  server.on("upgrade", (req, socket, head) => {
    if (req.url !== "/ws" || !hostOk(req) || !originOk(req)) return socket.destroy();
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit("connection", ws));
  });
  wss.on("connection", (ws: WebSocket) => {
    ws.on("error", () => ws.terminate());
    try {
      if (!clients.size) wire.update(store.get(), store.rev, undefined, store.problems());
    } catch {
      ws.close(1011, "Could not render the design.");
      return;
    }
    clients.add(ws);
    const full = JSON.stringify(wire.full(store.get(), store.rev));
    metrics.add("socketBytes", Buffer.byteLength(full));
    ws.send(full);
    ws.on("close", () => {
      clients.delete(ws);
      if (active === ws) {
        active = undefined;
        store.selection = store.viewing = null;
      }
    });
    ws.on("message", (data, binary) => {
      if (binary) return;
      let msg: { t: string; batch?: string; page?: string; ids?: string[]; sizes?: Record<string, [number, number]>; comments?: unknown };
      try {
        msg = JSON.parse(String(data));
      } catch {
        return;
      }
      if (!msg || typeof msg !== "object") return;
      if (msg.t === "view" || msg.t === "select") {
        const page = store.get().pages.find((p) => p.id === msg.page);
        if (!page) return;
        active = ws;
        store.viewing = page.id;
        const ids = Array.isArray(msg.ids) ? msg.ids.filter((id) => typeof id === "string").slice(0, 12) : [];
        store.selection = { page: page.id, ids };
      }
      else if (msg.t === "sizes" && msg.sizes && typeof msg.sizes === "object") {
        for (const [id, s] of Object.entries(msg.sizes)) {
          if (Array.isArray(s) && Number.isFinite(s[0]) && Number.isFinite(s[1])) store.sizes.set(id, [s[0], s[1]]);
        }
      }
      else if (msg.t === "comments") {
        void sendComments(msg.comments).then((r) => {
          metrics.add(r.ok ? "commentsSent" : "commentsFailed");
          if (ws.readyState === ws.OPEN) ws.send(JSON.stringify({ t: "commented", batch: msg.batch, ...r }));
        });
      }
      else if (msg.t === "undo") store.undo();
      else if (msg.t === "redo") store.redo();
    });
  });

  try {
    port = await listen(server, preferredPort, root);
  } catch (err) {
    store.unwatch();
    throw err;
  }
  url = `http://localhost:${port}`;
  const info: ServerInfo = { port, pid: process.pid, url, root, project, branch: gitBranch(root), token };
  fs.rmSync(lockFile(root), { force: true });
  fs.writeFileSync(lockFile(root), JSON.stringify(info), { mode: 0o600 });

  const close = async () => {
    try {
      const current = JSON.parse(fs.readFileSync(lockFile(root), "utf8")) as ServerInfo;
      if (current.pid === process.pid) fs.unlinkSync(lockFile(root));
    } catch {}
    store.unwatch();
    executor.close();
    metrics.flush();
    dictation.close();
    await headless.close();
    for (const ws of clients) ws.terminate();
    wss.close();
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
  };
  return { info, store, exec, hello, chat, close };
}

function listen(server: http.Server, port: number, root: string, tries = 20): Promise<number> {
  return new Promise((resolve, reject) => {
    const onError = async (err: NodeJS.ErrnoException) => {
      server.off("listening", onListening);
      if (err.code !== "EADDRINUSE") return reject(err);
      // Two processes that start together both find no server and race for the port.
      // The loser must use the winner's server, not open a second one next to it.
      if (await servesRoot(port, root)) return reject(new AlreadyRunning(port));
      if (tries <= 1) return reject(err);
      let next = port + 1;
      while (!portAllowed(next)) next++;
      resolve(listen(server, next, root, tries - 1));
    };
    const onListening = () => {
      server.off("error", onError);
      resolve((server.address() as { port: number }).port);
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(port, "127.0.0.1");
  });
}

function safeJoin(base: string, rel: string): string {
  const full = path.resolve(base, rel);
  return full.startsWith(path.resolve(base) + path.sep) ? full : "";
}

function sendFile(res: http.ServerResponse, file: string, cache = "no-cache") {
  if (!file || !fs.existsSync(file) || !fs.statSync(file).isFile()) {
    res.writeHead(404, { "content-type": "text/plain" });
    return res.end("Not found");
  }
  res.writeHead(200, { "content-type": MIME[path.extname(file).toLowerCase()] ?? "application/octet-stream", "cache-control": cache });
  fs.createReadStream(file).on("error", () => res.destroy()).pipe(res);
}

function deny(res: http.ServerResponse, status: number, message: string) {
  res.writeHead(status, { "content-type": "text/plain" });
  res.end(message);
}

function json(res: http.ServerResponse, data: unknown) {
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify(data));
}

function readBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let body = "";
    req.setEncoding("utf8");
    req.on("data", (c) => {
      body += c;
      if (body.length > MAX_BODY) {
        reject(new Error("Request too large."));
        req.destroy();
      }
    });
    req.on("end", () => resolve(body));
    req.on("error", reject);
  });
}
