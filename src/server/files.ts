import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { createHash, randomUUID } from "node:crypto";

export class Conflict extends Error {}
export class RecoveryRequired extends Error {}

export function missing(err: unknown) {
  return (err as NodeJS.ErrnoException).code === "ENOENT";
}

export function checkDirectory(dir: string) {
  const stat = fs.lstatSync(dir, { throwIfNoEntry: false });
  if (stat && !stat.isDirectory()) throw new Error(`Expected a real directory at ${dir}.`);
}

export function readDesign(file: string) {
  try {
    if (!fs.lstatSync(file).isFile()) throw new Error(`Expected a regular file at ${file}.`);
    return fs.readFileSync(file, "utf8");
  } catch (err) {
    if (missing(err)) return null;
    throw err;
  }
}

export interface Change {
  rel: string;
  cur: string | null;
  text: string | null;
  data?: unknown;
}

const prefix = ".penna-save-";
type Fingerprint = string | null;
interface Manifest {
  version: 1;
  owner: number;
  entries: { rel: string; before: Fingerprint; after: Fingerprint }[];
}

const hash = (text: string) => createHash("sha256").update(text).digest("hex");
const fingerprint = (text: string | null) => text === null ? null : hash(text);

// Only this user's private record authorizes recovery. A checkout can supply
// arbitrary journal files, including links. Never take target paths from them.
function recordFor(dir: string, name: string) {
  const stat = fs.statSync(dir);
  const key = hash(JSON.stringify([fs.realpathSync(dir), stat.dev, stat.ino, name]));
  return path.join(os.homedir(), ".local", "state", "penna", "recovery", key);
}

function verify(dir: string, rel: string, expected: string | null) {
  if (readDesign(path.join(dir, rel)) !== expected) throw new Conflict(`.penna/${rel} changed on disk. Reload before editing.`);
}

/** An atomic replacement, shared by ordinary saves and restartable rollback. */
function replace(dir: string, { rel, text, cur }: Change) {
  const dest = path.join(dir, rel);
  if (text === null) {
    verify(dir, rel, cur);
    fs.unlinkSync(dest);
    return;
  }
  const tmp = path.join(dir, "." + randomUUID());
  const fd = fs.openSync(tmp, "wx");
  try {
    try { fs.writeFileSync(fd, text); }
    finally { fs.closeSync(fd); }
    verify(dir, rel, cur);
    fs.renameSync(tmp, dest);
  } finally {
    if (fs.existsSync(tmp)) fs.rmSync(tmp, { force: true });
  }
}

function cleanup(journal: string, record: string) {
  // Remove the authority last. A crash during cleanup leaves a recoverable record.
  fs.rmSync(journal, { recursive: true, force: true });
  fs.rmSync(record, { force: true });
}

// Never recursively remove unrelated files that someone put in a journal.
// Incomplete staging and interrupted cleanup can both leave a subset of files.
function checkJournal(journal: string, manifest: Manifest) {
  const expected = new Set(["before", "after", "stage", "before/pages", "after/pages", "stage/pages"]);
  for (const { rel, before, after } of manifest.entries) {
    if (before !== null) expected.add("before/" + rel);
    if (after !== null) {
      expected.add("after/" + rel);
      expected.add("stage/" + rel);
    }
  }
  function inspect(subdir: string) {
    for (const item of fs.readdirSync(path.join(journal, subdir), { withFileTypes: true })) {
      const rel = subdir + item.name;
      const directory = rel.split("/").length === 1 || rel.endsWith("/pages");
      if (!expected.has(rel) || !(directory ? item.isDirectory() : item.isFile())) {
        throw new Error(`Unexpected journal entry ${rel}.`);
      }
      if (directory) inspect(rel + "/");
    }
  }
  inspect("");
}

function recover(dir: string, name: string) {
  const journal = path.join(dir, name);
  checkDirectory(journal);
  checkDirectory(path.join(dir, "pages"));
  const pending = recordFor(dir, name);
  const committed = fs.existsSync(pending + ".committed");
  const record = committed ? pending + ".committed" : pending;
  const raw = readDesign(record);
  if (!raw) throw new Error("Missing local transaction record.");
  const manifest: Manifest = JSON.parse(raw);
  if (manifest.version !== 1 || !Number.isSafeInteger(manifest.owner) || manifest.owner <= 0 ||
      !Array.isArray(manifest.entries) || !manifest.entries.length) throw new Error("Invalid transaction record.");
  try {
    process.kill(manifest.owner, 0);
    throw new Error("The saving process is still running.");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ESRCH") throw e;
  }
  checkJournal(journal, manifest);

  // Verify ALL target versions and required copies before changing any file.
  // Missing bytes are a distinct state for both creation and deletion.
  const rollback: Change[] = [];
  const seen = new Set<string>();
  for (const { rel, before, after } of manifest.entries) {
    if (typeof rel !== "string" || (rel !== "project.json" && !/^pages\/[\w][\w.-]*\.json$/.test(rel)) || seen.has(rel) ||
        ![before, after].every((v) => v === null || (typeof v === "string" && /^[a-f0-9]{64}$/.test(v)))) {
      throw new Error("Invalid transaction entry.");
    }
    seen.add(rel);
    const cur = readDesign(path.join(dir, rel));
    const actual = fingerprint(cur);
    if (actual === (committed ? after : before)) continue;
    if (committed || actual !== after) throw new Error(`${rel} has unexpected contents.`);
    let text = null;
    if (before !== null) {
      checkDirectory(path.join(journal, "before"));
      checkDirectory(path.join(journal, "before", "pages"));
      text = readDesign(path.join(journal, "before", rel));
      if (fingerprint(text) !== before) throw new Error(`Invalid backup of ${rel}.`);
    }
    rollback.push({ rel, cur, text });
  }
  for (const change of rollback.reverse()) replace(dir, change);
  cleanup(journal, record);
  return committed ? "commitsRecovered" as const : "savesRolledBack" as const;
}

export function checkRecovery(dir: string) {
  if (!fs.existsSync(dir)) return;
  const pending = fs.readdirSync(dir).filter((name) => name.startsWith(prefix));
  if (!pending.length) return;
  try {
    if (pending.length !== 1) throw new Error("Multiple transactions need review.");
    return recover(dir, pending[0]);
  } catch (error) {
    throw new RecoveryRequired(`Interrupted save in .penna/${pending[0]}. ${(error as Error).message} Compare the before and after copies with the design before moving the journal aside.`);
  }
}

/** Returns a warning when a committed transaction still needs cleanup. */
export function saveFiles(dir: string, changes: Change[]): string | void {
  if (!changes.length) return;
  checkDirectory(dir);
  checkDirectory(path.join(dir, "pages"));
  fs.mkdirSync(path.join(dir, "pages"), { recursive: true });
  if (changes.length === 1) return replace(dir, changes[0]);

  const name = prefix + randomUUID();
  const journal = path.join(dir, name);
  const pending = recordFor(dir, name);
  const manifest: Manifest = {
    version: 1, owner: process.pid,
    entries: changes.map(({ rel, cur, text }) => ({ rel, before: fingerprint(cur), after: fingerprint(text) })),
  };
  fs.mkdirSync(path.dirname(pending), { recursive: true, mode: 0o700 });
  fs.writeFileSync(pending, JSON.stringify(manifest), { mode: 0o600, flag: "wx", flush: true });
  try { fs.mkdirSync(journal, { mode: 0o700 }); }
  catch (error) {
    fs.rmSync(pending, { force: true });
    throw error;
  }
  const local = (kind: string, rel: string) => path.join(journal, kind, rel);
  const applied: Change[] = [];
  try {
    for (const kind of ["before", "after", "stage"]) fs.mkdirSync(local(kind, "pages"), { recursive: true });
    for (const { rel, cur, text } of changes) {
      verify(dir, rel, cur);
      if (cur !== null) fs.writeFileSync(local("before", rel), cur);
      if (text !== null) {
        fs.writeFileSync(local("after", rel), text);
        fs.writeFileSync(local("stage", rel), text);
      }
    }
    for (const change of changes) {
      const { rel, cur, text } = change;
      verify(dir, rel, cur);
      if (text === null) fs.unlinkSync(path.join(dir, rel));
      else fs.renameSync(local("stage", rel), path.join(dir, rel));
      applied.push(change);
    }
    // Only after every replacement succeeds is this transaction committed.
    fs.renameSync(pending, pending + ".committed");
  } catch (error) {
    try {
      for (const { rel, cur, text } of applied.reverse()) replace(dir, { rel, cur: text, text: cur });
    } catch {
      throw new RecoveryRequired(`Save interrupted. Review the before and after copies at ${journal} before retrying.`);
    }
    try { cleanup(journal, pending); }
    catch { throw new RecoveryRequired(`Check the saved files and remove the leftover journal at ${journal}.`); }
    throw error;
  }
  try { cleanup(journal, pending + ".committed"); }
  catch {
    return `Changes saved. Restart Penna to finish cleaning up ${journal} before editing again.`;
  }
}
