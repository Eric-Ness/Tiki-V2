/**
 * #307 — ship-finalize: one atomic SHIP teardown that runs BEFORE the commit,
 * and runtime state that git no longer tracks.
 *
 *   SC "after /tiki:ship the working tree is clean": ship-finalize does the
 *     whole teardown (history, remove/complete, plan archive) in one call that
 *     precedes `git commit` (order pinned by artifact-ownership.test.mjs), and
 *     state.json / journal.ndjson are git-ignored and untracked here.
 *   SC "killing ship after the commit leaves no resurrectable state": the
 *     kill-after-commit fixture below drives a real pipeline through the shim,
 *     stops right after ship-finalize (= the commit point), and asserts that
 *     reconcile passes (gh OPEN or CLOSED) recreate nothing.
 *   SC "`git ls-files .tiki/state.json` is empty": asserted against this repo.
 */

import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { reconcile } from "../scripts/reconcile-state.mjs";
import { readJournalEntries } from "../scripts/state.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SCRIPTS = path.join(__dirname, "..", "scripts");
const STATE = path.join(SCRIPTS, "state.mjs");
const PLAN = path.join(SCRIPTS, "plan.mjs");
const REPO_ROOT = path.resolve(__dirname, "..", "..", "..");

const temps = [];
after(() => {
  for (const d of temps) fs.rmSync(d, { recursive: true, force: true });
});

function tmpTiki() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tiki-ship-finalize-"));
  temps.push(dir);
  return path.join(dir, ".tiki");
}

function run(script, args, { input, allowFail = false, cwd } = {}) {
  const res = spawnSync(process.execPath, [script, ...args], { encoding: "utf-8", input, cwd });
  if (!allowFail) {
    assert.equal(res.status, 0, `${path.basename(script)} ${args.join(" ")} exited ${res.status}\n${res.stdout}\n${res.stderr}`);
  }
  return res;
}

const readState = (tiki) => JSON.parse(fs.readFileSync(path.join(tiki, "state.json"), "utf-8"));

function planFor(number, title, nPhases = 2) {
  return {
    schemaVersion: 1,
    issue: { number, title },
    successCriteria: [{ id: "SC1", category: "functional", description: "It works" }],
    phases: Array.from({ length: nPhases }, (_, i) => ({
      number: i + 1,
      title: `Phase ${i + 1}`,
      status: "pending",
      content: "Do the thing.",
      verification: ["tests pass"],
      addressesCriteria: ["SC1"],
    })),
    coverageMatrix: { SC1: Array.from({ length: nPhases }, (_, i) => i + 1) },
  };
}

/** Drive issue N from GET to SHIP through the real shims (fresh timestamps). */
function driveToShip(tiki, number, title, extra = []) {
  const tp = ["--tiki-path", tiki];
  run(STATE, ["step", `issue:${number}`, "GET", "--title", title, ...extra, ...tp]);
  run(STATE, ["step", `issue:${number}`, "REVIEW", ...tp]);
  run(STATE, ["step", `issue:${number}`, "PLAN", ...tp]);
  run(PLAN, ["write", String(number), "--json", "-", ...tp], { input: JSON.stringify(planFor(number, title)) });
  run(STATE, ["step", `issue:${number}`, "AUDIT", ...tp]);
  run(STATE, ["step", `issue:${number}`, "AUDIT", "--outcome", "ok", ...tp]);
  for (const n of [1, 2]) {
    run(STATE, ["step", `issue:${number}`, "EXECUTE", "--phase-current", String(n), "--phase-total", "2", "--phase-status", "executing", ...tp]);
    run(PLAN, ["phase", String(number), "--number", String(n), "--status", "completed", ...tp]);
  }
  run(STATE, ["step", `issue:${number}`, "SHIP", ...tp]);
}

const OPEN = () => "OPEN";
const CLOSED = () => "CLOSED";

// ---------------------------------------------------------------------------

test("ship-finalize (standalone): history, removal, plan archive and SHIP ok journal in one call", () => {
  const tiki = tmpTiki();
  driveToShip(tiki, 42, "Add widgets");
  const res = run(STATE, ["ship-finalize", "issue:42", "--tiki-path", tiki]);
  assert.match(res.stdout, /TIKI-STATE: issue:42 ship-finalize .*entry=removed history=recorded plan=archived/);

  const state = readState(tiki);
  assert.equal(state.activeWork["issue:42"], undefined, "standalone entry removed");
  const rec = state.history.recentIssues[0];
  assert.equal(rec.number, 42);
  assert.equal(rec.title, "Add widgets", "title taken from the entry");
  assert.deepEqual(state.history.lastCompletedIssue, rec);
  assert.ok(state.history.removed.some((t) => t.workId === "issue:42" && t.removedAt === rec.completedAt));

  assert.ok(fs.existsSync(path.join(tiki, "plans", "archive", "issue-42.json")));
  assert.ok(!fs.existsSync(path.join(tiki, "plans", "issue-42.json")));

  const last = readJournalEntries(tiki).filter((e) => e.workId === "issue:42").at(-1);
  assert.equal(last.step, "SHIP");
  assert.equal(last.event, "ok");
  assert.equal(last.ts, rec.completedAt, "journal line is never newer than the ship record");
});

test("ship-finalize (release child): stays completed with parentRelease, recorded in the release", () => {
  const tiki = tmpTiki();
  run(STATE, ["step", "release:v1.2", "EXECUTE", "--release-issues", "43", "--tiki-path", tiki]);
  driveToShip(tiki, 43, "Child", ["--parent-release", "v1.2"]);
  run(STATE, ["ship-finalize", "43", "--tiki-path", tiki]);

  const state = readState(tiki);
  const child = state.activeWork["issue:43"];
  assert.equal(child.status, "completed");
  assert.equal(child.pipelineStep, "SHIP");
  assert.equal(child.parentRelease, "v1.2");
  assert.equal(child.phase, undefined);
  assert.equal(state.history.recentIssues[0].parentRelease, "v1.2");
  assert.deepEqual(state.activeWork["release:v1.2"].release.completedIssues, [43]);
  assert.ok(fs.existsSync(path.join(tiki, "plans", "archive", "issue-43.json")));
});

test("ship-finalize refuses work that has not reached SHIP, and changes nothing", () => {
  const tiki = tmpTiki();
  const tp = ["--tiki-path", tiki];
  run(STATE, ["step", "issue:44", "GET", "--title", "Early", ...tp]);
  run(STATE, ["step", "issue:44", "PLAN", ...tp]);
  const before = fs.readFileSync(path.join(tiki, "state.json"), "utf-8");
  const res = run(STATE, ["ship-finalize", "issue:44", ...tp], { allowFail: true });
  assert.equal(res.status, 1);
  assert.match(res.stdout, /TIKI-STATE: REJECTED issue:44/);
  assert.equal(fs.readFileSync(path.join(tiki, "state.json"), "utf-8"), before);
});

test("ship-finalize is idempotent: a re-run finishes a partial finalize without duplicates", () => {
  const tiki = tmpTiki();
  driveToShip(tiki, 45, "Twice");
  run(STATE, ["ship-finalize", "45", "--tiki-path", tiki]);
  // Simulate an interrupted archive: put the plan back in the active location.
  fs.renameSync(path.join(tiki, "plans", "archive", "issue-45.json"), path.join(tiki, "plans", "issue-45.json"));
  const res = run(STATE, ["ship-finalize", "45", "--tiki-path", tiki]);
  assert.match(res.stdout, /entry=no entry history=recorded plan=archived/);
  const res2 = run(STATE, ["ship-finalize", "45", "--tiki-path", tiki]);
  assert.match(res2.stdout, /plan=already-archived/);
  const state = readState(tiki);
  assert.equal(state.history.recentIssues.filter((r) => r.number === 45).length, 1);
  assert.equal(state.history.recentIssues[0].title, "Twice", "title recovered from history/plan");
});

// ---------------------------------------------------------------------------
// Kill-after-commit fixture (SC2).
// ---------------------------------------------------------------------------

for (const [label, fetchIssueState] of [["gh says OPEN (not closed yet)", OPEN], ["gh says CLOSED", CLOSED]]) {
  test(`kill after the ship commit leaves nothing to resurrect (${label})`, () => {
    const tiki = tmpTiki();
    driveToShip(tiki, 50, "Killed after commit");
    run(STATE, ["ship-finalize", "issue:50", "--tiki-path", tiki]);
    // <- the ship commit happens here; the session is killed before push/close.
    const snapshot = fs.readFileSync(path.join(tiki, "state.json"), "utf-8");

    for (let pass = 0; pass < 2; pass++) {
      const r = reconcile(tiki, { fetchIssueState, tagExists: () => false });
      assert.deepEqual(r.changes, [], `pass ${pass}: the reconciler must not touch finalized work`);
    }
    const state = readState(tiki);
    assert.equal(state.activeWork["issue:50"], undefined, "no entry resurrected");
    assert.equal(fs.readFileSync(path.join(tiki, "state.json"), "utf-8"), snapshot);
    assert.ok(fs.existsSync(path.join(tiki, "plans", "archive", "issue-50.json")));
  });
}

test("control: the pre-#307 order (commit first, teardown later) leaves an un-shipped entry when killed after the commit", () => {
  const tiki = tmpTiki();
  driveToShip(tiki, 51, "Old order");
  // Old ship.md: commit + push + close happened, then the session died before
  // `step SHIP ok` / remove / append-history / mv. The reconciler cannot
  // finish it: with gh unavailable the shipped issue stays live in activeWork.
  reconcile(tiki, { fetchIssueState: () => null, tagExists: () => false });
  const state = readState(tiki);
  assert.equal(state.activeWork["issue:51"]?.status, "shipping", "still live: the failure ship-finalize removes");
  assert.equal((state.history.recentIssues || []).length, 0);
});

test("a stray `step SHIP --outcome ok` after ship-finalize is a no-op (no completed entry is recreated)", () => {
  const tiki = tmpTiki();
  driveToShip(tiki, 52, "Stray ok");
  run(STATE, ["ship-finalize", "issue:52", "--tiki-path", tiki]);
  const res = run(STATE, ["step", "issue:52", "SHIP", "--outcome", "ok", "--tiki-path", tiki]);
  assert.match(res.stdout, /already finalized/);
  assert.equal(readState(tiki).activeWork["issue:52"], undefined);
  const r = reconcile(tiki, { fetchIssueState: OPEN, tagExists: () => false });
  assert.deepEqual(r.changes, []);
});

// ---------------------------------------------------------------------------
// Runtime state is not tracked (SC3).
// ---------------------------------------------------------------------------

test("this repo does not track .tiki/state.json or .tiki/journal.ndjson, and ignores them (#307)", () => {
  const ls = spawnSync("git", ["ls-files", ".tiki/state.json", ".tiki/journal.ndjson"], {
    cwd: REPO_ROOT,
    encoding: "utf-8",
  });
  assert.equal(ls.status, 0, ls.stderr);
  assert.equal(ls.stdout.trim(), "", "git ls-files must print nothing");
  for (const file of [".tiki/state.json", ".tiki/journal.ndjson"]) {
    const check = spawnSync("git", ["check-ignore", "-q", file], { cwd: REPO_ROOT });
    assert.equal(check.status, 0, `.gitignore must ignore ${file}`);
  }
  const plans = spawnSync("git", ["check-ignore", "-q", ".tiki/plans/archive/issue-1.json"], { cwd: REPO_ROOT });
  assert.equal(plans.status, 1, "plans stay tracked");
  const defs = spawnSync("git", ["check-ignore", "-q", ".tiki/releases/v9.9.9.json"], { cwd: REPO_ROOT });
  assert.equal(defs.status, 1, "release defs stay tracked");
});
