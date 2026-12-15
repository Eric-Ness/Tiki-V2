/**
 * #308 — plans from release-wave worktrees, and release children.
 * #312 — script-owned release defs and reconciler-derived release progress.
 *
 *   #308 SC1: from a linked worktree (real `git worktree add`), plan create ->
 *             phase update -> archive all land in the MAIN repo's .tiki.
 *   #308 SC2: a release run's children carry parentRelease (flag passed, and
 *             auto-detected when the flag is dropped), through ship-finalize.
 *   #312:     `state.mjs release create|archive`; the reconciler derives the
 *             release step from its children and archives the def when every
 *             child is completed and the tag exists (fixture
 *             fixtures/release-children-done, tag check injected).
 */

import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { reconcile, buildReport } from "../scripts/reconcile-state.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SCRIPTS = path.join(__dirname, "..", "scripts");
const STATE = path.join(SCRIPTS, "state.mjs");
const PLAN = path.join(SCRIPTS, "plan.mjs");
const FIXTURE = path.join(__dirname, "fixtures", "release-children-done", "tiki");

const temps = [];
after(() => {
  for (const d of temps) fs.rmSync(d, { recursive: true, force: true });
});

function tmpDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  temps.push(dir);
  return dir;
}

function run(script, args, { input, allowFail = false, cwd } = {}) {
  const res = spawnSync(process.execPath, [script, ...args], { encoding: "utf-8", input, cwd });
  if (!allowFail) {
    assert.equal(res.status, 0, `${path.basename(script)} ${args.join(" ")} exited ${res.status}\n${res.stdout}\n${res.stderr}`);
  }
  return res;
}

function git(cwd, args) {
  const res = spawnSync("git", args, { cwd, encoding: "utf-8" });
  assert.equal(res.status, 0, `git ${args.join(" ")}: ${res.stderr}`);
  return res.stdout;
}

const readJson = (file) => JSON.parse(fs.readFileSync(file, "utf-8"));

function planFor(number, title) {
  return {
    schemaVersion: 1,
    issue: { number, title },
    successCriteria: [{ id: "SC1", category: "functional", description: "It works" }],
    phases: [
      { number: 1, title: "Only phase", status: "pending", content: "Do it.", addressesCriteria: ["SC1"] },
    ],
    coverageMatrix: { SC1: [1] },
  };
}

// ---------------------------------------------------------------------------
// #308 SC1: real git worktree.
// ---------------------------------------------------------------------------

test("from a linked git worktree, plan write -> phase -> archive land in the MAIN .tiki (#308)", () => {
  const base = tmpDir("tiki-wt-");
  const main = path.join(base, "main");
  fs.mkdirSync(main);
  git(main, ["init", "-q"]);
  git(main, ["config", "user.email", "test@example.invalid"]);
  git(main, ["config", "user.name", "Test"]);
  fs.writeFileSync(path.join(main, "README.txt"), "x\n");
  git(main, ["add", "README.txt"]);
  git(main, ["commit", "-q", "-m", "init"]);
  const wt = path.join(base, "wave-issue-61");
  git(main, ["worktree", "add", "-q", "-b", "wave-61", wt]);
  assert.ok(fs.statSync(path.join(wt, ".git")).isFile(), "a linked worktree has a .git FILE");

  // Everything below runs with cwd = the worktree and NO --tiki-path.
  const opts = { cwd: wt };
  run(STATE, ["step", "issue:61", "GET", "--title", "Wave child"], opts);
  run(PLAN, ["write", "61", "--json", "-"], { ...opts, input: JSON.stringify(planFor(61, "Wave child")) });
  const mainPlan = path.join(main, ".tiki", "plans", "issue-61.json");
  assert.ok(fs.existsSync(mainPlan), "plan created in the main .tiki");
  assert.ok(!fs.existsSync(path.join(wt, ".tiki")), "nothing written under the worktree");

  run(PLAN, ["phase", "61", "--number", "1", "--status", "completed"], opts);
  assert.equal(readJson(mainPlan).phases[0].status, "completed", "phase update reached the main plan");

  run(PLAN, ["archive", "61"], opts);
  assert.ok(!fs.existsSync(mainPlan));
  assert.ok(fs.existsSync(path.join(main, ".tiki", "plans", "archive", "issue-61.json")), "archived in main");
  assert.ok(!fs.existsSync(path.join(wt, ".tiki")), "still nothing under the worktree");
  assert.ok(readJson(path.join(main, ".tiki", "state.json")).activeWork["issue:61"], "state in main too");

  // archive is idempotent; a missing plan is an error.
  assert.match(run(PLAN, ["archive", "61"], opts).stdout, /already-archived/);
  assert.equal(run(PLAN, ["archive", "999"], { ...opts, allowFail: true }).status, 1);
});

test("plan.mjs write validates the whole plan against the schema and the issue number (#308)", () => {
  const tiki = path.join(tmpDir("tiki-planwrite-"), ".tiki");
  const tp = ["--tiki-path", tiki];
  const bad = planFor(70, "Bad");
  bad.successCriteria[0].category = "functionality"; // not in the enum
  const r1 = run(PLAN, ["write", "70", "--json", "-", ...tp], { input: JSON.stringify(bad), allowFail: true });
  assert.equal(r1.status, 1);
  assert.match(r1.stderr, /plan\.schema\.json/);
  assert.ok(!fs.existsSync(path.join(tiki, "plans", "issue-70.json")), "nothing written");

  const r2 = run(PLAN, ["write", "71", "--json", "-", ...tp], { input: JSON.stringify(planFor(70, "x")), allowFail: true });
  assert.equal(r2.status, 1);
  assert.match(r2.stderr, /does not match/);

  run(PLAN, ["write", "70", "--json", "-", ...tp], { input: JSON.stringify(planFor(70, "Good")) });
  const written = readJson(path.join(tiki, "plans", "issue-70.json"));
  assert.ok(!Number.isNaN(Date.parse(written.createdAt)), "createdAt filled in");
  run(PLAN, ["write", "70", "--json", "-", ...tp], { input: JSON.stringify(planFor(70, "Replanned")) });
  const replaced = readJson(path.join(tiki, "plans", "issue-70.json"));
  assert.equal(replaced.createdAt, written.createdAt, "re-plan keeps createdAt");
  assert.ok(replaced.updatedAt, "re-plan stamps updatedAt");
});

// ---------------------------------------------------------------------------
// #308 SC2: release children carry parentRelease.
// ---------------------------------------------------------------------------

test("a release run's children carry parentRelease, with the flag and when it was dropped (#308)", () => {
  const tiki = path.join(tmpDir("tiki-children-"), ".tiki");
  const tp = ["--tiki-path", tiki];
  run(STATE, ["release", "create", "v3.0.0", "--issues-json", "-", ...tp], {
    input: JSON.stringify([{ number: 81, title: "A" }, { number: 82, title: "B" }]),
  });
  run(STATE, ["step", "release:v3.0.0", "EXECUTE", "--release-issues", "81,82", ...tp]);

  // 81: /tiki:release -> /tiki:yolo 81 --parent-release v3.0.0 -> GET with the flag.
  run(STATE, ["step", "issue:81", "GET", "--title", "A", "--parent-release", "v3.0.0", ...tp]);
  // 82: the flag got dropped; the shim finds the release that lists the issue.
  run(STATE, ["step", "issue:82", "GET", "--title", "B", ...tp]);
  // An issue that is in no release stays standalone.
  run(STATE, ["step", "issue:83", "GET", "--title", "C", ...tp]);

  for (const n of [81, 82]) {
    for (const step of ["REVIEW", "PLAN"]) run(STATE, ["step", `issue:${n}`, step, ...tp]);
    run(PLAN, ["write", String(n), "--json", "-", ...tp], { input: JSON.stringify(planFor(n, `T${n}`)) });
    run(STATE, ["step", `issue:${n}`, "EXECUTE", "--phase-current", "1", "--phase-total", "1", "--phase-status", "executing", ...tp]);
    run(STATE, ["step", `issue:${n}`, "SHIP", ...tp]);
    assert.equal(readJson(path.join(tiki, "state.json")).activeWork[`issue:${n}`].parentRelease, "v3.0.0");
    run(STATE, ["ship-finalize", `issue:${n}`, ...tp]);
  }

  const state = readJson(path.join(tiki, "state.json"));
  for (const n of [81, 82]) {
    const e = state.activeWork[`issue:${n}`];
    assert.equal(e.status, "completed", `#${n} kept for the release teardown`);
    assert.equal(e.parentRelease, "v3.0.0");
    assert.equal(state.history.recentIssues.find((r) => r.number === n).parentRelease, "v3.0.0");
  }
  assert.equal(state.activeWork["issue:83"].parentRelease, undefined);
  assert.deepEqual(state.activeWork["release:v3.0.0"].release.completedIssues, [81, 82]);

  // Every child is done: the reconciler derives SHIP for the release.
  const r = reconcile(tiki, { fetchIssueState: () => null, tagExists: () => false });
  assert.deepEqual(r.changes, [{ workId: "release:v3.0.0", action: "release: advanced to SHIP" }]);
});

// ---------------------------------------------------------------------------
// #312: state.mjs release create | archive.
// ---------------------------------------------------------------------------

test("state.mjs release create/archive own the def lifecycle (#312)", () => {
  const tiki = path.join(tmpDir("tiki-reldef-"), ".tiki");
  const tp = ["--tiki-path", tiki];
  // Concatenated pretty-printed objects, as a `for n in ...; gh issue view` loop prints them.
  const ghLoop = [{ number: 5, title: "Five" }, { number: 6, title: 'Six "quoted" {brace}' }]
    .map((o) => JSON.stringify(o, null, 2))
    .join("\n");
  const created = run(STATE, ["release", "create", "v1.5.0", "--issues-json", "-", "--name", "Spring", ...tp], { input: ghLoop });
  assert.match(created.stdout, /TIKI-STATE: release:v1\.5\.0 def=created issues=5,6/);
  const active = path.join(tiki, "releases", "v1.5.0.json");
  const def = readJson(active);
  assert.equal(def.status, "active");
  assert.equal(def.name, "Spring");
  assert.deepEqual(def.issues, [{ number: 5, title: "Five" }, { number: 6, title: 'Six "quoted" {brace}' }]);
  assert.ok(!Number.isNaN(Date.parse(def.createdAt)));

  assert.match(run(STATE, ["release", "create", "v1.5.0", "--issues", "9", ...tp]).stdout, /def=exists \(unchanged\)/);
  assert.deepEqual(readJson(active).issues.map((i) => i.number), [5, 6]);

  const archived = run(STATE, ["release", "archive", "v1.5.0", "--completed-at", "2026-12-15T10:00:00.000Z", ...tp]);
  assert.match(archived.stdout, /def=archived/);
  assert.ok(!fs.existsSync(active));
  const shipped = readJson(path.join(tiki, "releases", "archive", "v1.5.0.json"));
  assert.equal(shipped.status, "shipped");
  assert.equal(shipped.shipped, true);
  assert.equal(shipped.completedAt, "2026-12-15T10:00:00.000Z");
  assert.equal(shipped.name, "Spring");

  assert.match(run(STATE, ["release", "archive", "v1.5.0", ...tp]).stdout, /def=already-archived/);
  assert.equal(run(STATE, ["release", "create", "v1.5.0", "--issues", "1", ...tp], { allowFail: true }).status, 1);
  assert.equal(run(STATE, ["release", "archive", "v7.0.0", ...tp], { allowFail: true }).status, 1);
  assert.equal(run(STATE, ["release", "create", "not-a-version", "--issues", "1", ...tp], { allowFail: true }).status, 1);
  // --issues alone still makes a valid def (placeholder titles).
  run(STATE, ["release", "create", "1.6", "--issues", "7,8", ...tp]);
  assert.deepEqual(readJson(path.join(tiki, "releases", "1.6.json")).issues, [
    { number: 7, title: "Issue 7" },
    { number: 8, title: "Issue 8" },
  ]);
});

test("state.mjs release archive records the release in history, once (#317)", () => {
  const tiki = path.join(tmpDir("tiki-relhist-"), ".tiki");
  const tp = ["--tiki-path", tiki];
  // An existing older release and an unrelated issue must survive.
  fs.mkdirSync(tiki, { recursive: true });
  fs.writeFileSync(
    path.join(tiki, "state.json"),
    JSON.stringify({
      schemaVersion: 1,
      activeWork: {},
      history: {
        recentIssues: [{ number: 1, title: "One", completedAt: "2026-01-01T00:00:00.000Z" }],
        recentReleases: [{ version: "v1.4.0", issues: [1], completedAt: "2026-01-02T00:00:00.000Z", tag: "v1.4.0" }],
      },
    })
  );
  run(STATE, ["release", "create", "v1.5.0", "--issues", "5,6", ...tp]);

  // Dry run reports but writes nothing.
  assert.match(run(STATE, ["release", "archive", "v1.5.0", "--dry-run", ...tp]).stdout, /history=recorded \[dry-run\]/);
  assert.equal(readJson(path.join(tiki, "state.json")).history.recentReleases.length, 1);

  const out = run(STATE, ["release", "archive", "v1.5.0", "--completed-at", "2026-12-15T10:00:00.000Z", ...tp]);
  assert.match(out.stdout, /def=archived .*history=recorded/);
  const s = readJson(path.join(tiki, "state.json"));
  assert.deepEqual(s.history.recentReleases[0], {
    version: "v1.5.0",
    issues: [5, 6],
    completedAt: "2026-12-15T10:00:00.000Z",
    tag: "v1.5.0", // defaults to the version
  });
  assert.equal(s.history.lastCompletedRelease.version, "v1.5.0");
  assert.equal(s.history.recentReleases[1].version, "v1.4.0");
  assert.equal(s.history.recentIssues.length, 1);

  // Re-running (already archived) and an explicit --tag replace, never duplicate.
  run(STATE, ["release", "archive", "v1.5.0", "--tag", "release-1.5", ...tp]);
  const again = readJson(path.join(tiki, "state.json")).history.recentReleases;
  assert.deepEqual(again.map((r) => r.version), ["v1.5.0", "v1.4.0"]);
  assert.equal(again[0].tag, "release-1.5");
  assert.equal(again[0].completedAt, "2026-12-15T10:00:00.000Z", "keeps the archived def's completedAt");
});

// ---------------------------------------------------------------------------
// #312: derived release progress (fixture release-children-done).
// ---------------------------------------------------------------------------

function copyFixture() {
  const dest = path.join(tmpDir("tiki-relfix-"), ".tiki");
  fs.cpSync(FIXTURE, dest, { recursive: true });
  return dest;
}

test("fixture release-children-done: reconcile derives SHIP from the children and fills completedIssues; no tag, no archive (#312)", () => {
  const tiki = copyFixture();
  const calls = [];
  const r = reconcile(tiki, { fetchIssueState: () => null, tagExists: (v) => (calls.push(v), false) });
  assert.deepEqual(r.changes, [
    { workId: "release:v2.0.0", action: "release: advanced to SHIP; completedIssues +71,72" },
  ]);
  assert.deepEqual(calls, ["v2.0.0"], "the tag is checked once, only because every child is completed");
  const rel = readJson(path.join(tiki, "state.json")).activeWork["release:v2.0.0"];
  assert.equal(rel.status, "shipping");
  assert.equal(rel.pipelineStep, "SHIP");
  assert.deepEqual(rel.release.completedIssues, [71, 72]);
  assert.ok(fs.existsSync(path.join(tiki, "releases", "v2.0.0.json")), "def stays active until the tag exists");

  // A second pass is a no-op (advance-only, idempotent).
  assert.deepEqual(reconcile(tiki, { fetchIssueState: () => null, tagExists: () => false }).changes, []);
});

test("fixture release-children-done: with the tag present the reconciler archives the def and tears the release down (#312)", () => {
  const tiki = copyFixture();
  const r = reconcile(tiki, { fetchIssueState: () => null, tagExists: (v) => v === "v2.0.0" });
  assert.deepEqual(r.changes, [
    { workId: "release:v2.0.0", action: "release: archived (children completed, tag exists)" },
  ]);
  const state = readJson(path.join(tiki, "state.json"));
  assert.equal(state.activeWork["release:v2.0.0"], undefined);
  assert.equal(state.activeWork["issue:71"], undefined, "completed child removed with the release");
  assert.equal(state.history.recentReleases[0].version, "v2.0.0");
  assert.deepEqual(state.history.recentReleases[0].issues, [71, 72]);
  assert.ok(!fs.existsSync(path.join(tiki, "releases", "v2.0.0.json")));
  const def = readJson(path.join(tiki, "releases", "archive", "v2.0.0.json"));
  assert.equal(def.status, "shipped");
  assert.equal(def.shipped, true);
  // Nothing comes back on the next pass.
  assert.deepEqual(reconcile(tiki, { fetchIssueState: () => null, tagExists: () => true }).changes, []);
});

test("release progress: a pending release with one child started derives EXECUTE; no child started derives nothing (#312)", () => {
  const tiki = copyFixture();
  const stateFile = path.join(tiki, "state.json");
  const state = readJson(stateFile);
  state.activeWork["release:v2.0.0"].status = "pending";
  delete state.activeWork["release:v2.0.0"].pipelineStep;
  state.activeWork["issue:71"].status = "executing";
  state.activeWork["issue:71"].pipelineStep = "EXECUTE";
  state.history.recentIssues = [];
  fs.writeFileSync(stateFile, JSON.stringify(state, null, 2));

  let tagChecks = 0;
  const r = reconcile(tiki, { fetchIssueState: () => null, tagExists: () => (tagChecks++, true) });
  assert.deepEqual(r.changes, [{ workId: "release:v2.0.0", action: "release: advanced to EXECUTE" }]);
  assert.equal(tagChecks, 0, "no tag lookup while children are unfinished");
  assert.equal(readJson(stateFile).activeWork["release:v2.0.0"].status, "executing");

  // Frozen releases are never touched.
  const s2 = readJson(stateFile);
  s2.activeWork["release:v2.0.0"].status = "paused";
  s2.activeWork["issue:71"].status = "completed";
  fs.writeFileSync(stateFile, JSON.stringify(s2, null, 2));
  assert.deepEqual(reconcile(tiki, { fetchIssueState: () => null, tagExists: () => true }).changes, []);
});

test("--print report mirrors the derived release progress read-only (#312)", () => {
  const tiki = copyFixture();
  const before = fs.readFileSync(path.join(tiki, "state.json"), "utf-8");
  const state = JSON.parse(before);
  const noTag = buildReport(state, tiki, { tagExists: () => false }).find((r) => r.workId === "release:v2.0.0");
  assert.equal(noTag.drift, true);
  assert.equal(noTag.derivedStatus, "shipping");
  assert.equal(noTag.derivedStep, "SHIP");
  assert.match(noTag.note, /2\/2 children completed/);
  const tagged = buildReport(state, tiki, { tagExists: () => true }).find((r) => r.workId === "release:v2.0.0");
  assert.equal(tagged.derivedStatus, "(released → archive)");
  assert.equal(fs.readFileSync(path.join(tiki, "state.json"), "utf-8"), before);
  assert.ok(fs.existsSync(path.join(tiki, "releases", "v2.0.0.json")), "--print never archives");
});
