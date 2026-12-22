import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { Store } from "../src/server/store.ts";

// Exit in the middle of real filesystem operations, bypassing catch and finally.
// Each case has an isolated project and a private state directory.
function interrupted(t: TestContext, phase: string) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "penna-restart-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  t.mock.method(os, "homedir", () => root);
  const dir = path.join(root, ".penna");
  const file = (rel: string) => path.join(dir, rel);
  const read = (rel: string) => fs.readFileSync(file(rel), "utf8");
  const write = (rel: string, text: string) => fs.writeFileSync(file(rel), text);
  const journal = () => fs.readdirSync(dir).find((f) => f.startsWith(".penna-save-"));
  const old = { version: 2 as const, variables: {}, themes: undefined, keyframes: undefined, pages: [
    { id: "removed", name: "Old", children: [] }, { id: "kept", name: "Before", children: [] },
  ] };
  const next = { version: 2 as const, variables: {}, themes: undefined, keyframes: undefined, pages: [
    { id: "kept", name: "After", children: [] }, { id: "added", name: "New", children: [] },
  ] };
  new Store(root).commit(old);
  const stop = (at: string) => {
    const script = `
      import fs from "node:fs";
      import { Store } from "${new URL("../src/server/store.ts", import.meta.url).href}";
      const store = new Store(process.cwd());
      const quit = at => { if (at === ${JSON.stringify(at)}) process.exit(77); };
      const { renameSync, unlinkSync, writeFileSync, rmSync } = fs;
      fs.writeFileSync = (...args) => {
        writeFileSync(...args);
        if (String(args[0]).includes(".penna-save-")) quit("staging");
      };
      fs.unlinkSync = (...args) => { unlinkSync(...args); quit("delete"); };
      fs.renameSync = (src, dest) => {
        renameSync(src, dest);
        if (dest.endsWith(".committed")) quit("committed");
        if (dest.endsWith("project.json")) quit("project");
        if (dest.endsWith("kept.json")) quit("update");
        if (dest.endsWith("added.json")) quit("create");
        if (dest.endsWith("removed.json")) quit("rollback");
      };
      fs.rmSync = (...args) => {
        if (String(args[0]).includes(".penna-save-")) quit("cleanup");
        rmSync(...args);
      };
      if (${JSON.stringify(at)} === "rollback") store.get();
      else store.commit(${JSON.stringify(next)});
    `;
    const child = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
      cwd: root, env: { ...process.env, HOME: root, USERPROFILE: root }, encoding: "utf8", timeout: 10000,
    });
    assert.equal(child.status, 77, at + " " + child.stderr);
    assert.ok(journal());
  };
  stop(phase);
  return { root, file, read, write, old, next, journal, stop };
}

for (const phase of ["staging", "delete", "project", "update", "create", "committed", "cleanup"]) {
  test("restart after interruption at " + phase, (t) => {
    const { root, old, next, journal } = interrupted(t, phase);
    const expected = phase === "committed" || phase === "cleanup" ? next : old;
    const store = new Store(root);
    assert.deepEqual(store.get(), expected);
    assert.equal(store.recovery, expected === next ? "commitsRecovered" : "savesRolledBack");
    assert.equal(journal(), undefined);
    assert.deepEqual(new Store(root).get(), expected);
  });
}

test("recovery can itself be interrupted and resumed", (t) => {
  const { root, old, stop, journal } = interrupted(t, "create");
  stop("rollback");
  assert.deepEqual(new Store(root).get(), old);
  assert.equal(journal(), undefined);
});

test("a later outside edit prevents even partial rollback", (t) => {
  const { root, read, write, file, journal } = interrupted(t, "create");
  const project = read("project.json");
  write("pages/added.json", "outside edit");
  assert.throws(() => new Store(root).get(), /unexpected contents/);
  assert.equal(read("pages/added.json"), "outside edit");
  assert.equal(read("project.json"), project);
  assert.equal(fs.existsSync(file("pages/removed.json")), false);
  assert.ok(journal());
});

test("a modified backup cannot authorize a write", (t) => {
  const { root, read, write, journal } = interrupted(t, "update");
  const target = "pages/kept.json";
  const current = read(target);
  write(journal() + "/before/" + target, "damaged");
  assert.throws(() => new Store(root).get(), /Invalid backup/);
  assert.equal(read(target), current);
});

test("a copied checkout has no authority to recover the original transaction", (t) => {
  const { root, file, journal } = interrupted(t, "create");
  const copy = path.join(root, "copy");
  fs.cpSync(file(""), path.join(copy, ".penna"), { recursive: true });
  assert.throws(() => new Store(copy).get(), /Missing local transaction record/);
  assert.ok(fs.existsSync(path.join(copy, ".penna", journal()!)));
});

test("recovery leaves unexpected journal files alone", (t) => {
  const { root, read, write, journal } = interrupted(t, "update");
  const extra = journal() + "/notes.txt";
  write(extra, "someone is reviewing this");
  assert.throws(() => new Store(root).get(), /Unexpected journal entry/);
  assert.equal(read(extra), "someone is reviewing this");
});

test("cleanup failure after commit keeps the new revision and blocks further writes", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "penna-cleanup-"));
  const remove = fs.rmSync;
  t.after(() => remove(root, { recursive: true, force: true }));
  t.mock.method(os, "homedir", () => root);
  const store = new Store(root);
  t.mock.method(fs, "rmSync", (dest: string, opts: fs.RmOptions) => {
    if (dest.includes(".penna-save-")) throw new Error("busy");
    remove(dest, opts);
  });
  const doc = { version: 2 as const, pages: [{ id: "saved", name: "Saved", children: [] }] };
  assert.equal(store.commit(doc), true);
  assert.equal(store.rev, 1);
  assert.equal(store.get().pages[0].name, "Saved");
  assert.match(store.problems().join(" "), /Changes saved.*Restart/);
  assert.throws(() => store.commit(doc), /Restart/);
  assert.throws(() => new Store(root).get(), /still running/);
});
