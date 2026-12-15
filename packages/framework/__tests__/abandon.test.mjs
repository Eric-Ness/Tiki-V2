/**
 * plan.mjs abandon (from the unlazy skill's ABANDON): the honest way out of a
 * criterion that cannot be met in this issue.
 *
 *   - it needs a reason and who decided it; a proven criterion cannot be abandoned;
 *   - the criterion is never verified; SHIP (ship-check and ship-finalize) no
 *     longer blocks on it but lists it under handoffs;
 *   - verify-criteria --run and red-check skip it, so a failing check of an
 *     abandoned criterion does not trigger auto-heal;
 *   - --clear restores the block; the plan stays schema-valid throughout.
 */

import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PLAN = path.join(__dirname, "..", "scripts", "plan.mjs");
const STATE = path.join(__dirname, "..", "scripts", "state.mjs");

const temps = [];
after(() => {
  for (const d of temps) fs.rmSync(d, { recursive: true, force: true });
});

// Real oracles (the AUDIT lint rejects fixed-output checks): each reads a file.
const PASS = `node -e "require('fs').statSync('built.txt'); console.log('# fail 0')"`;
const FAIL = `node -e "require('fs').statSync('windows-build.txt'); console.log('# fail 0')"`;

function setup() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "tiki-abandon-"));
  temps.push(root);
  fs.writeFileSync(path.join(root, "built.txt"), "x");
  const tiki = path.join(root, ".tiki");
  const tp = ["--tiki-path", tiki];
  const run = (script, args, opts = {}) =>
    spawnSync(process.execPath, [script, ...args, ...tp], { encoding: "utf-8", cwd: root, ...opts });
  const plan = {
    schemaVersion: 1,
    issue: { number: 7, title: "Abandon" },
    createdAt: new Date().toISOString(),
    successCriteria: [
      { id: "SC1", category: "testing", description: "Core works", kind: "auto", check: { command: PASS, expect: "/# fail 0/" } },
      { id: "SC2", category: "testing", description: "Works on a platform we cannot test", kind: "auto", check: { command: FAIL, expect: "/# fail 0/" } },
    ],
    phases: [{ number: 1, title: "Do", status: "completed", content: "x", addressesCriteria: ["SC1", "SC2"] }],
    coverageMatrix: { SC1: [1], SC2: [1] },
  };
  assert.equal(run(PLAN, ["write", "7", "--json", "-"], { input: JSON.stringify(plan) }).status, 0);
  const read = () => JSON.parse(fs.readFileSync(path.join(tiki, "plans", "issue-7.json"), "utf-8"));
  return { tiki, run, read };
}

test("abandon needs an SC id, a reason and who decided it", () => {
  const { run } = setup();
  assert.equal(run(PLAN, ["abandon", "7", "SC2", "--by", "eric"]).status, 1);
  assert.equal(run(PLAN, ["abandon", "7", "SC2", "--reason", "x"]).status, 1);
  assert.equal(run(PLAN, ["abandon", "7", "SC9", "--reason", "x", "--by", "eric"]).status, 1);
  assert.equal(run(PLAN, ["abandon", "7", "nope", "--reason", "x", "--by", "eric"]).status, 1);
});

test("an abandoned criterion is a handoff: never verified, SHIP passes and lists it, checks skip it", () => {
  const { run, read } = setup();
  // Before: SC2's check fails, so verify-criteria --run fails and SHIP is refused.
  assert.equal(run(PLAN, ["verify-criteria", "7", "--run"]).status, 1);
  assert.equal(run(PLAN, ["ship-check", "7"]).status, 1);

  const ab = run(PLAN, ["abandon", "7", "SC2", "--reason", "no runner for that platform yet", "--by", "eric"]);
  assert.equal(ab.status, 0, ab.stderr);
  const sc2 = read().successCriteria.find((c) => c.id === "SC2");
  assert.equal(sc2.abandoned.reason, "no runner for that platform yet");
  assert.equal(sc2.abandoned.by, "eric");
  assert.ok(!Number.isNaN(Date.parse(sc2.abandoned.at)));
  assert.notEqual(sc2.verified, true);

  const v = run(PLAN, ["verify-criteria", "7", "--run"]);
  assert.equal(v.status, 0, v.stderr);
  const out = JSON.parse(v.stdout);
  assert.deepEqual(out.verified, ["SC1"]);
  assert.deepEqual(out.abandoned, ["SC2"]);
  assert.ok(!out.ran.some((r) => r.id === "SC2"), "the abandoned check is not run");

  const sc = run(PLAN, ["ship-check", "7"]);
  assert.equal(sc.status, 0, sc.stderr);
  assert.deepEqual(JSON.parse(sc.stdout).handoffs, ["SC2: abandoned by eric: no runner for that platform yet"]);
  assert.equal(run(PLAN, ["validate", "7"]).status, 0, "schema-valid with the abandoned field");

  // ship-finalize honours the same gate.
  run(STATE, ["step", "issue:7", "GET"]);
  run(STATE, ["step", "issue:7", "EXECUTE"]);
  run(STATE, ["step", "issue:7", "SHIP"]);
  const fin = run(STATE, ["ship-finalize", "7", "--title", "Abandon"]);
  assert.equal(fin.status, 0, fin.stdout + fin.stderr);
});

test("a criterion already proven by evidence cannot be abandoned; --clear restores the block", () => {
  const { run, read } = setup();
  run(PLAN, ["verify-criteria", "7", "--run"]);
  assert.equal(run(PLAN, ["abandon", "7", "SC1", "--reason", "x", "--by", "eric"]).status, 1, "SC1 is proven");

  run(PLAN, ["abandon", "7", "SC2", "--reason", "later", "--by", "eric"]);
  assert.equal(run(PLAN, ["ship-check", "7"]).status, 0);
  assert.equal(run(PLAN, ["abandon", "7", "SC2", "--clear"]).status, 0);
  assert.equal(read().successCriteria.find((c) => c.id === "SC2").abandoned, undefined);
  assert.equal(run(PLAN, ["ship-check", "7"]).status, 1, "the block is back");
});

test("red-check skips an abandoned criterion", () => {
  const { run, read } = setup();
  run(PLAN, ["abandon", "7", "SC2", "--reason", "later", "--by", "eric"]);
  const r = run(PLAN, ["red-check", "7"]);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const p = read();
  assert.equal(p.successCriteria.find((c) => c.id === "SC2").redEvidence, undefined);
  assert.ok(p.successCriteria.find((c) => c.id === "SC1").redEvidence, "SC1 was red-checked");
});
