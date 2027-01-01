/** reconcile-state.mjs: gh/git lookups, malformed state, degraded I/O and the CLI's exit codes. */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { failFs, fakeSpawn, project, run } from "./helpers.mjs";
import {
  archivedPlanCovers,
  buildReport,
  deriveReleaseTarget,
  fetchIssueStateViaGh,
  findBootstrapCandidates,
  formatReport,
  reconcile as reconcileRaw,
  releaseChildren,
  removedAfter,
  shippedSince,
  tagExistsViaGit,
} from "../scripts/reconcile-state.mjs";

const T0 = "2026-01-01T00:00:00.000Z";
const T1 = "2026-02-01T00:00:00.000Z";
const reconcile = (tiki, opts = {}) =>
  reconcileRaw(tiki, { fetchIssueState: () => null, tagExists: () => false, ...opts });

const issue = (number, extra = {}) => ({
  type: "issue",
  issue: { number, title: `Title ${number}` },
  status: "executing",
  pipelineStep: "EXECUTE",
  createdAt: T0,
  ...extra,
});
const release = (version, extra = {}, issues = [1, 2]) => ({
  type: "release",
  release: { version, issues },
  status: "executing",
  pipelineStep: "EXECUTE",
  ...extra,
});
const plan = (number, phases = [], extra = {}) => ({
  issue: { number, title: `Plan ${number}` },
  createdAt: T0,
  phases: phases.map((status, i) => ({ number: i + 1, status })),
  ...extra,
});
const workspace = (activeWork, history = {}, files = {}) =>
  project({ "state.json": { schemaVersion: 1, activeWork, history }, ...files });

test("fetchIssueStateViaGh maps gh's answer and degrades every failure to null", (t) => {
  const answers = [
    [{ status: 0, stdout: '{"state":"closed"}' }, "CLOSED"],
    [{ status: 0, stdout: '{"state":"OPEN"}' }, "OPEN"],
    [{ status: 0, stdout: '{"state":"MERGED"}' }, null],
    [{ status: 0, stdout: '{"state":7}' }, null],
    [{ status: 0, stdout: "not json" }, null],
    [{ status: 1, stdout: "" }, null],
    [{ status: null, error: new Error("ENOENT") }, null],
  ];
  const calls = [];
  fakeSpawn(t, (cmd, args) => {
    calls.push([cmd, ...args].join(" "));
    return answers[calls.length - 1][0];
  });
  for (const [, expected] of answers) assert.equal(fetchIssueStateViaGh(42), expected);
  assert.equal(calls[0], "gh issue view 42 --json state");
});

test("tagExistsViaGit tries the version with and without its v", (t) => {
  const { tiki } = project();
  const asked = [];
  fakeSpawn(t, (cmd, args) => {
    asked.push(args.at(-1));
    return { status: args.at(-1) === "refs/tags/v1.0" ? 0 : 1 };
  });
  assert.equal(tagExistsViaGit(tiki, "1.0"), true);
  assert.equal(tagExistsViaGit(tiki, "v2.0"), false);
  assert.deepEqual(asked, ["refs/tags/1.0", "refs/tags/v1.0", "refs/tags/v2.0", "refs/tags/2.0"]);
});

test("tagExistsViaGit is false for a version git cannot be asked about", () => {
  assert.equal(tagExistsViaGit(project().tiki, "v1\0"), false);
});

test("the default tag check runs git in the project", (t) => {
  const p = workspace({ "release:v1.0": release("v1.0", {}, [1]), "issue:1": issue(1, { status: "completed", pipelineStep: "SHIP", parentRelease: "v1.0" }) }, {}, {
    "releases/v1.0.json": { version: "v1.0", issues: [1] },
  });
  const cwds = [];
  fakeSpawn(t, (cmd, args, options) => {
    cwds.push(options.cwd);
    return { status: 0 };
  });
  const { changes } = reconcileRaw(p.tiki, { fetchIssueState: () => null });
  assert.match(changes[0].action, /release: archived/);
  assert.deepEqual(cwds, [p.root]);
});

test("shippedSince, removedAfter and archivedPlanCovers treat unknown dates as the legacy rule", () => {
  assert.equal(shippedSince(null, 1, T0), false);
  assert.equal(shippedSince({ recentIssues: "junk" }, 1, T0), false);
  const shipped = { recentIssues: [null, { number: 1, completedAt: T0 }] };
  assert.equal(shippedSince(shipped, 1, Infinity), true);
  assert.equal(shippedSince(shipped, 1, T1), false);

  const removed = (removedAt) => ({ removed: [null, { workId: "issue:2", removedAt: T1 }, { workId: "issue:1", removedAt }] });
  assert.equal(removedAfter(undefined, "issue:1", T0), false);
  assert.equal(removedAfter(removed(T0), "issue:1", T1), false);
  assert.equal(removedAfter(removed(T1), "issue:1", T0), true);
  assert.equal(removedAfter(removed("?"), "issue:1", T0), true);
  assert.equal(removedAfter(removed(T0), "issue:1", undefined), true);

  const p = project({ "plans/archive/issue-1.json": "{oops", "plans/archive/issue-2.json": {}, "plans/archive/issue-3.json": { createdAt: T0 } });
  assert.equal(archivedPlanCovers(p.tiki, 1, T0), true);
  assert.equal(archivedPlanCovers(p.tiki, 2, T0), true);
  assert.equal(archivedPlanCovers(p.tiki, 2, undefined), true);
  assert.equal(archivedPlanCovers(p.tiki, 3, T1), false);
});

test("releaseChildren falls back to the release def, and survives a corrupt or empty one", () => {
  const p = project({ "releases/v1.json": { issues: [1, { number: 2 }, null, "x"] }, "releases/v2.json": "{oops", "releases/v3.json": {} });
  const children = (version, state) => releaseChildren(state, { release: {} }, p.tiki, version);
  const state = { activeWork: { "issue:1": issue(1) }, history: { recentIssues: [null, { number: 2 }] } };
  assert.deepEqual(children("v1", state), { numbers: [1, 2], completed: [2], started: [1] });
  assert.deepEqual(children("v1", null), { numbers: [1, 2], completed: [], started: [] });
  for (const v of ["v2", "v3", "v4"]) assert.deepEqual(children(v, state).numbers, []);
  assert.equal(deriveReleaseTarget(children("v1", null)), null);
});

test("findBootstrapCandidates ignores junk and names an untitled plan after its issue", () => {
  const now = Date.now();
  const fresh = new Date(now).toISOString();
  const p = project({
    "plans/notes.txt": "x",
    "plans/issue-5.json": plan(5, ["pending"], { createdAt: undefined, updatedAt: fresh, issue: { number: 5 } }),
  });
  const journal = [
    null,
    { workId: 7 },
    { workId: "release:v1", step: "GET", ts: fresh },
    { workId: "issue:8", step: "GET", ts: "?" },
    { workId: "issue:9", step: "NOPE", ts: fresh },
    { workId: "issue:10", step: "GET", ts: fresh },
    { workId: "issue:10", step: "GET", ts: new Date(now - 1000).toISOString() },
    { workId: "issue:11", step: "GET", ts: fresh },
  ];
  const state = { activeWork: {}, history: { removed: [{ workId: "issue:11", removedAt: fresh }] } };
  const found = (s, j) => findBootstrapCandidates(s, p.tiki, now, j).map((c) => [c.workId, c.title, c.target.step]);
  assert.deepEqual(found(state, journal), [["issue:5", "Issue 5", "PLAN"], ["issue:10", "Issue 10", "GET"]]);
  assert.deepEqual(found(null, null), [["issue:5", "Issue 5", "PLAN"]]);
});

test("a plan removed by hand after its last edit is not bootstrapped", () => {
  const fresh = new Date().toISOString();
  const p = workspace({}, { removed: [{ workId: "issue:5", removedAt: fresh }] }, { "plans/issue-5.json": plan(5, ["pending"], { createdAt: fresh }) });
  assert.deepEqual(reconcile(p.tiki).changes, []);
});

test("malformed entries are skipped by both the pass and the report", () => {
  const p = workspace({
    "issue:1": null,
    "issue:2": { type: "issue" },
    "issue:3": issue("three"),
    "other:4": issue(4),
    "release:v1": null,
    "release:v2": release("", { pipelineStep: undefined, status: undefined }),
    "release:v3": release("v3", {}, []),
  });
  assert.deepEqual(reconcile(p.tiki).changes, []);
  const rows = buildReport(p.json("state.json"), p.tiki);
  assert.deepEqual(rows.map((r) => [r.workId, r.drift, r.note]), [
    ["issue:3", false, "no plan (pre-PLAN, see #247)"],
    ["release:v2", false, "no version recorded"],
    ["release:v3", false, "release in flight"],
  ]);
  assert.deepEqual(buildReport(null, p.tiki), []);
});

test("nothing happens without a readable state.json", () => {
  assert.deepEqual(reconcile(project().tiki), { changes: [], journalPruned: 0 });
  const corrupt = project({ "state.json": "{oops" });
  assert.deepEqual(reconcile(corrupt.tiki).changes, []);
  assert.equal(fs.readFileSync(corrupt.file("state.json"), "utf-8"), "{oops");
  assert.deepEqual(reconcile(project({ "state.json": { schemaVersion: 1 } }).tiki).changes, []);
});

test("an unreadable plan is the same as no plan", () => {
  const p = workspace({ "issue:1": issue(1, { status: "planning", pipelineStep: "PLAN" }) }, {}, { "plans/issue-1.json": "{oops" });
  assert.deepEqual(reconcile(p.tiki).changes, []);
});

test("report: a plan without phases, a recorded phase, and a throwing GitHub lookup", () => {
  const p = workspace(
    {
      "issue:1": issue(1, { status: undefined, pipelineStep: undefined }),
      "issue:2": issue(2, { phase: {} }),
      "issue:3": issue(3, { parentRelease: "v1" }),
      "issue:4": issue(4, { parentRelease: "v1" }),
    },
    { recentIssues: [{ number: 4, completedAt: T1 }] },
    { "plans/issue-1.json": {}, "plans/issue-2.json": plan(2, ["executing"]), "plans/archive/issue-3.json": plan(3) }
  );
  const report = (fetchIssueState) => buildReport(p.json("state.json"), p.tiki, { fetchIssueState });
  const rows = report(() => {
    throw new Error("offline");
  });
  assert.deepEqual(rows.map((r) => [r.workId, r.derivedStatus, r.drift, r.note]), [
    ["issue:1", null, false, "plan has no phases"],
    ["issue:2", "executing", true, ""],
    ["issue:3", "executing", false, "archived plan; gh unavailable/open"],
    ["issue:4", "completed", true, "in history"],
  ]);
  const closed = report(() => "CLOSED")[2];
  assert.deepEqual([closed.derivedStatus, closed.derivedStep, closed.note], ["completed", "SHIP", "archived plan; gh closed"]);
  const text = formatReport(rows);
  assert.match(text, /4 active entries/);
  assert.match(text, /issue:1 +recorded: -\/- /);
  assert.match(text, /issue:2 +recorded: executing\/EXECUTE \?\/\? +derived: executing\/EXECUTE 1\/1 +<-- DRIFT\n/);
  assert.match(text, /2 entries drifted/);
});

test("formatReport handles nothing, one in sync, and one drifted entry", () => {
  const row = { workId: "issue:1", recordedStatus: "pending", recordedStep: "GET", derivedStatus: "pending", derivedStep: "GET", drift: false };
  assert.match(formatReport(null), /no active entries/);
  assert.match(formatReport([row]), /1 active entry\n[\s\S]* ok\n\nAll active entries are in sync/);
  assert.match(formatReport([{ ...row, drift: true }]), /1 entry drifted/);
});

test("report: a release whose children are done shows the tag verdict, its progress, or neither", () => {
  const done = (extra) => ({
    activeWork: { "release:v1": release("v1", extra, [1]), "issue:1": issue(1, { status: "completed", pipelineStep: "SHIP" }) },
  });
  const row = (state, tagExists) => buildReport(state, project().tiki, { tagExists })[0];
  const tagged = row(done(), () => true);
  assert.deepEqual([tagged.derivedStatus, tagged.note], ["(released → archive)", "1/1 children completed; tag exists"]);
  const broken = row(done({ pipelineStep: undefined }), () => {
    throw new Error("no git");
  });
  assert.deepEqual([broken.derivedStatus, broken.derivedStep, broken.note], ["shipping", "SHIP", "1/1 children completed"]);
  const current = row(done({ status: "shipping", pipelineStep: "SHIP" }));
  assert.deepEqual([current.drift, current.note], [false, "release in flight (1/1 children completed)"]);
});

test("report: a paused release, a shipped standalone issue and a closed candidate", () => {
  const fresh = new Date().toISOString();
  const p = workspace(
    { "release:v1": release("v1", { status: "paused" }), "issue:1": issue(1) },
    { recentIssues: [{ number: 1, completedAt: T1 }], recentReleases: [{ version: "v0" }] },
    { "plans/issue-5.json": plan(5, ["pending"], { createdAt: fresh }) }
  );
  const rows = (fetchIssueState) => buildReport(p.json("state.json"), p.tiki, { fetchIssueState });
  assert.deepEqual(rows(() => "CLOSED").map((r) => [r.workId, r.derivedStatus, r.note]), [
    ["release:v1", "paused", "frozen (paused)"],
    ["issue:1", "(shipped → remove)", "in history"],
  ]);
  assert.equal(rows(() => "OPEN")[2].note, "would create (bootstrap #270)");
});

test("report: a missing phase counts as drift", () => {
  const p = workspace({ "issue:1": issue(1) }, {}, { "plans/issue-1.json": plan(1, ["executing"]) });
  const [row] = buildReport(p.json("state.json"), p.tiki);
  assert.equal(row.drift, true);
  assert.deepEqual(row.derivedPhase, { current: 1, total: 1, status: "executing" });
});

test("a shipped release child that cannot legally complete is left alone", () => {
  const pending = { status: "pending", pipelineStep: "GET", parentRelease: "v1" };
  const inHistory = workspace({ "issue:1": issue(1, pending) }, { recentIssues: [{ number: 1, completedAt: T1 }] });
  assert.deepEqual(reconcile(inHistory.tiki).changes, []);
  const archived = workspace({ "issue:1": issue(1, pending) }, {}, { "plans/archive/issue-1.json": plan(1) });
  assert.deepEqual(reconcile(archived.tiki, { fetchIssueState: () => "CLOSED" }).changes, []);
});

test("ship derivation: a throwing GitHub lookup changes nothing; CLOSED replaces older ship records", () => {
  const p = workspace({ "issue:1": issue(1) }, { recentIssues: [null, { number: 1, completedAt: "2025-01-01T00:00:00Z" }, { number: 2 }] }, {
    "plans/archive/issue-1.json": plan(1),
  });
  const offline = reconcile(p.tiki, {
    fetchIssueState: () => {
      throw new Error("offline");
    },
  });
  assert.deepEqual(offline.changes, []);
  assert.deepEqual(reconcile(p.tiki, { fetchIssueState: () => "CLOSED" }).changes, [{ workId: "issue:1", action: "ship-derived: removed" }]);
  assert.deepEqual(p.json("state.json").history.recentIssues.map((r) => r?.number), [1, undefined, 2]);
});

test("an entry with no step or phase is healed from its plan", () => {
  const p = workspace({ "issue:1": issue(1, { pipelineStep: undefined }), "issue:2": issue(2) }, {}, {
    "plans/issue-1.json": plan(1, ["pending"]),
    "plans/issue-2.json": plan(2, [null, "executing"]),
  });
  // issue:1 would need executing -> planning, a legal back-edge.
  assert.deepEqual(reconcile(p.tiki).changes, [
    { workId: "issue:1", action: "advanced to PLAN" },
    { workId: "issue:2", action: "phase 1/2" },
  ]);
  assert.deepEqual(p.json("state.json").activeWork["issue:2"].phase, { current: 1, total: 2, status: "executing" });
});

test("release teardown falls back to the entry's issues when the archived def is corrupt or empty", () => {
  for (const [def, entry, issues] of [
    ["{oops", release("v1"), [1, 2]],
    [{}, { ...release("v1"), release: { version: "v1" } }, []],
  ]) {
    const p = workspace({ "release:v1": entry }, { recentReleases: [null, { version: "v0" }] }, { "releases/archive/v1.json": def });
    assert.equal(reconcile(p.tiki).changes[0].action, "release: torn down (archived def)");
    const { recentReleases } = p.json("state.json").history;
    assert.deepEqual(recentReleases[0].issues, issues);
    assert.deepEqual(recentReleases.slice(1), [null, { version: "v0" }]);
  }
});

const finishedRelease = (childExtra = {}, history = {}) =>
  workspace(
    {
      "release:v1": release("v1", { pipelineStep: undefined }),
      "issue:1": issue(1, { status: "completed", pipelineStep: "SHIP", parentRelease: "v1", ...childExtra }),
      "issue:2": issue(2, { status: "completed", pipelineStep: "SHIP" }),
    },
    history,
    { "releases/v1.json": { version: "v1", issues: [1, 2] } }
  );

test("a tagged release is archived with its children; a child of another release stays", () => {
  const p = finishedRelease({ issue: {} });
  reconcile(p.tiki, { tagExists: () => true });
  const state = p.json("state.json");
  assert.deepEqual(Object.keys(state.activeWork), ["issue:2"]);
  assert.equal(state.history.recentIssues[0].title, "Issue 1");
  assert.equal(p.json("releases/archive/v1.json").status, "shipped");

  const known = finishedRelease({}, { recentIssues: [{ number: 1, title: "Kept" }] });
  reconcile(known.tiki, { tagExists: () => true });
  assert.deepEqual(known.json("state.json").history.recentIssues, [{ number: 1, title: "Kept" }]);
});

test("a release that cannot be archived, or whose tag check fails, is not torn down", (t) => {
  const throws = finishedRelease();
  const { changes } = reconcile(throws.tiki, {
    tagExists: () => {
      throw new Error("no git");
    },
  });
  assert.deepEqual(changes, [{ workId: "release:v1", action: "release: advanced to SHIP; completedIssues +1,2" }]);
  const p = finishedRelease();
  failFs(t, "writeFileSync", /archive/);
  assert.deepEqual(reconcile(p.tiki, { tagExists: () => true }).changes, []);
  assert.ok(p.json("state.json").activeWork["release:v1"]);
});

test("a dry run of a release teardown moves nothing", () => {
  const p = finishedRelease();
  const { changes } = reconcile(p.tiki, { tagExists: () => true, dryRun: true });
  assert.equal(changes[0].action, "release: archived (children completed, tag exists)");
  assert.equal(fs.existsSync(p.file("releases/v1.json")), true);
});

test("completedIssues keeps what it has, and an up-to-date release is unchanged", () => {
  const entry = release("v1", {}, [1, 2]);
  entry.release.completedIssues = [1];
  const p = workspace({ "release:v1": entry, "issue:2": issue(2) }, { recentIssues: [{ number: 1 }] });
  assert.deepEqual(reconcile(p.tiki).changes, []);
  assert.deepEqual(p.json("state.json").activeWork["release:v1"].release.completedIssues, [1]);
});

test("a failed state write keeps the old file and leaves no temp file behind", (t) => {
  const p = workspace({ "issue:1": issue(1) }, { recentIssues: [{ number: 1, completedAt: T1 }] });
  const before = fs.readFileSync(p.file("state.json"), "utf-8");
  failFs(t, "renameSync", /state\.json/);
  reconcile(p.tiki);
  assert.deepEqual(fs.readdirSync(p.tiki), ["state.json"]);
  failFs(t, "unlinkSync", /state\.json.*\.tmp$/);
  assert.equal(reconcile(p.tiki).journalPruned, 0);
  assert.equal(fs.readFileSync(p.file("state.json"), "utf-8"), before);
});

test("CLI: --print reports and never writes, with or without a state file", () => {
  const p = workspace({ "issue:1": issue(1), "release:v1": release("v1", {}, [2]) }, { recentIssues: [{ number: 2, completedAt: T1 }] }, {
    "plans/archive/issue-1.json": plan(1),
  });
  const before = fs.readFileSync(p.file("state.json"), "utf-8");
  const faults = { spawn: [{ match: "^gh ", stdout: '{"state":"CLOSED"}' }, { match: "^git ", status: 0 }] };
  const r = run("reconcile-state.mjs", ["extra", "--print", "--tiki-path", p.tiki], { faults });
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /\(ship-derived → remove\)/);
  assert.match(r.out, /\(released → archive\)/);
  assert.equal(fs.readFileSync(p.file("state.json"), "utf-8"), before);
  assert.match(run("reconcile-state.mjs", ["--print", "--tiki-path", project().tiki]).out, /no active entries/);
});

test("CLI: an unexpected error is exit 2 by hand, and exit 0 in hook mode", () => {
  const faults = { cwd: true };
  const loud = run("reconcile-state.mjs", [], { faults });
  assert.equal(loud.code, 2);
  assert.match(loud.err, /reconcile-state\.mjs: ENOENT: cwd is gone/);
  const quiet = run("reconcile-state.mjs", ["--quiet"], { faults });
  assert.deepEqual([quiet.code, quiet.out, quiet.err], [0, "", ""]);
});

test("CLI: only the Stop event judges dropped steps", () => {
  const invoked = { ts: new Date(Date.now() - 1000).toISOString(), event: "invoked", command: "plan", workId: "issue:1" };
  const p = project({ "journal.ndjson": JSON.stringify(invoked) + "\n" });
  const hook = (event) =>
    run("reconcile-state.mjs", ["--detect-drops", "--tiki-path", p.tiki], { input: JSON.stringify({ hook_event_name: event }) });
  assert.deepEqual(JSON.parse(hook("SubagentStop").out), { changes: [], journalPruned: 0 });
  assert.equal(fs.existsSync(p.file("insights/findings.ndjson")), false);
  assert.equal(hook("Stop").code, 0);
  assert.match(fs.readFileSync(p.file("insights/findings.ndjson"), "utf-8"), /"kind":"dropped-step"/);
});
