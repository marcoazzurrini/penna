#!/usr/bin/env node
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { ownThread } from "./server/chat.ts";
import { ExecClient, findServer, listServers, spawnServer } from "./server/client.ts";
import { AlreadyRunning, startServer } from "./server/http.ts";
import { runMcp } from "./server/mcp.ts";
import { pkgPath } from "./server/paths.ts";
import { defaultPort } from "./server/project.ts";
import { findRoot, Store } from "./server/store.ts";

const HELP = `penna: an agent-first design canvas that lives in your repo.

Usage:
  penna [dev] [--port N] [--open]   Start the viewer for this project
  penna url                          Print this project's viewer URL, starting it in the background if needed
  penna stats [--reset]              Show or clear this running server’s local performance counters
  penna ls                           List the viewers of every git worktree of this repo
  penna mcp                          Run the MCP server (stdio) for agents
  penna exec [CODE | -]              Run a snippet (reads stdin when CODE is - or missing)
  penna init                         Create .penna/ and print agent setup
  penna skill                        Print the agent skill (SKILL.md)
  penna --version                    Print the version

Each folder gets its own port, derived from its path, so every git worktree has a
separate viewer whose URL stays the same across restarts.
`;

async function main() {
  const args = process.argv.slice(2);
  if (args.some((a) => a === "-h" || a === "--help")) return void process.stdout.write(HELP);
  if (args[0] === "-v" || args[0] === "--version") return void console.log(version());
  const cmd = args[0] && !args[0].startsWith("-") ? args.shift()! : "dev";
  const flag = (name: string) => {
    const i = args.indexOf(name);
    if (i === -1) return undefined;
    const v = args[i + 1];
    args.splice(i, v && !v.startsWith("-") ? 2 : 1);
    return v && !v.startsWith("-") ? v : "";
  };
  const root = findRoot(process.cwd());
  // Commands that run until stopped must not swallow a mistyped flag silently.
  const noExtraArgs = () => {
    if (!args.length) return;
    process.stderr.write(`Unknown argument "${args[0]}".\n\n${HELP}`);
    process.exit(1);
  };

  switch (cmd) {
    case "dev": {
      const portFlag = flag("--port");
      const open = flag("--open") !== undefined;
      const quiet = flag("--quiet") !== undefined;
      const parentFlag = flag("--parent");
      noExtraArgs();
      const parent = parentFlag ? Number(parentFlag) : null;
      if (parent !== null && (!Number.isInteger(parent) || parent <= 1)) {
        process.stderr.write(`Invalid parent pid "${parentFlag}".\n`);
        process.exit(1);
      }
      const port = portFlag ? Number(portFlag) : defaultPort(root);
      if (!Number.isInteger(port) || port < 0 || port > 65535) {
        process.stderr.write(`Invalid port "${portFlag}".\n`);
        process.exit(1);
      }
      const existing = await findServer(root);
      if (existing) {
        console.log(`penna is already running for this project: ${existing.url}`);
        if (open) openBrowser(existing.url);
        return;
      }
      const server = await startServer(root, port).catch(async (err) => {
        // Lost a race with another process that started this project's server.
        if (!(err instanceof AlreadyRunning)) throw err;
        const other = await findServer(root);
        if (!quiet) console.log(`penna is already running for this project: ${other?.url ?? `http://localhost:${err.port}`}`);
        if (open && other) openBrowser(other.url);
        return null;
      });
      if (!server) return;
      // Started by an agent: comments go to its chat, also before its first edit.
      server.hello(ownThread());
      if (!quiet) {
        console.log(`penna  ${server.info.url}`);
        console.log(`       ${path.relative(process.cwd(), server.store.dir) || ".penna"}/ · ${server.store.get().pages.length} page(s)`);
      }
      if (open) openBrowser(server.info.url);
      const stop = async () => {
        await server.close();
        process.exit(0);
      };
      process.on("SIGINT", stop);
      process.on("SIGTERM", stop);
      // Started for one agent session: stop when that session is gone, however it ended.
      if (parent !== null) {
        setInterval(() => {
          try {
            process.kill(parent, 0);
          } catch {
            void stop();
          }
        }, 2000).unref();
      }
      return;
    }
    case "url": {
      noExtraArgs();
      const info = (await findServer(root)) ?? (await spawnServer(root));
      console.log(info.url);
      return;
    }
    case "stats": {
      const reset = args[0] === "--reset";
      if (reset) args.shift();
      noExtraArgs();
      const info = await findServer(root);
      if (!info) throw new Error("No running penna server for this project.");
      const res = await fetch(info.url + "/api/stats", {
        method: reset ? "POST" : "GET", headers: { authorization: `Bearer ${info.token}` }, redirect: "error", signal: AbortSignal.timeout(3000),
      });
      if (!res.ok) throw new Error("Could not read server metrics.");
      console.log(JSON.stringify(await res.json(), null, 2));
      return;
    }
    case "ls":
    case "list": {
      noExtraArgs();
      const list = await listServers(root);
      const width = Math.max(...list.map((w) => (w.branch ?? "-").length));
      for (const w of list) {
        const mark = w.current ? "*" : " ";
        console.log(`${mark} ${(w.branch ?? "-").padEnd(width)}  ${(w.server?.url ?? "not running").padEnd(22)}  ${w.root}`);
      }
      return;
    }
    case "mcp":
      noExtraArgs();
      return runMcp(root);
    case "exec": {
      let code = args.join(" ");
      if (!code || code === "-") code = fs.readFileSync(0, "utf8");
      if (!(await findServer(root))) await spawnServer(root);
      const client = new ExecClient(root);
      const r = await client.exec({ code, thread: ownThread() });
      console.log(r.text);
      if (r.shots.length) {
        const dir = path.join(root, ".penna", ".shots");
        fs.mkdirSync(dir, { recursive: true });
        for (const s of r.shots) {
          const out = path.join(dir, `${s.id.replace(/[^\w.-]/g, "_")}-${Date.now()}.png`);
          fs.writeFileSync(out, Buffer.from(s.png, "base64"));
          console.log(`Screenshot ${s.name}: ${out}`);
        }
      }
      process.exit(r.ok ? 0 : 1);
    }
    case "init": {
      new Store(root).ensureDir();
      console.log(`Created ${path.join(root, ".penna")}/

Install penna once, so agents start it without an npx registry check:
  npm i -g @marcoazzurrini/penna

Add it to Claude Code for this repo and all its worktrees (writes .mcp.json; commit it):
  claude mcp add --scope project penna -- penna mcp

Or any MCP client: command "penna", args ["mcp"], run from this project.
Then run "penna --open" to open the viewer, or "penna ls" to see every worktree's viewer.`);
      return;
    }
    case "skill":
    case "guide":
      process.stdout.write(fs.readFileSync(pkgPath("skill", "SKILL.md"), "utf8"));
      return;
    case "help":
      process.stdout.write(HELP);
      return;
    default:
      process.stderr.write(`Unknown command "${cmd}".\n\n${HELP}`);
      process.exit(1);
  }
}

function version(): string {
  return (JSON.parse(fs.readFileSync(pkgPath("package.json"), "utf8")) as { version: string }).version;
}

function openBrowser(url: string) {
  const bin = process.platform === "darwin" ? "open" : process.platform === "win32" ? "start" : "xdg-open";
  spawn(bin, [url], { stdio: "ignore", detached: true, shell: process.platform === "win32" }).unref();
}

main().catch((err) => {
  process.stderr.write(String(err?.stack ?? err) + "\n");
  process.exit(1);
});
