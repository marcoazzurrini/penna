import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { Metrics } from "../src/server/metrics.ts";

test("opt-in performance counters survive restart, stay local to the root and reset", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "penna-stats-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const root = "/project/private";
  const stats = new Metrics(root, dir);
  stats.operation("Insert");
  stats.add("committed");
  stats.elapsed("commit", performance.now() - 3);
  stats.flush();
  const file = path.join(dir, fs.readdirSync(dir)[0]);
  assert.ok(!fs.readFileSync(file, "utf8").includes(root));
  const resumed = new Metrics(root, dir);
  assert.equal(resumed.report().operations.Insert, 1);
  assert.equal(resumed.report().phases.commit.samples, 1);
  assert.deepEqual(new Metrics("another", dir).report().counts, {});
  resumed.report(true);
  assert.deepEqual(new Metrics(root, dir).report().operations, {});
});
