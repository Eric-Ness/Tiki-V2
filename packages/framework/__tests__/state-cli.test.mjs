/** state.mjs CLI: argument validation, dry runs and the less common happy paths. */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { project, run, tmpDir, write } from "./helpers.mjs";

const issueEntry = (number, extra = {}) => ({
  type: "issue",
  issue: { number, title: `Title ${number}` },
  status: "executing",
  pipelineStep: "EXECUTE",
  createdAt: "2026-01-01T00:00:00.000Z",
  lastActivity: "2026-01-01T00:00:00.000Z",
  ...extra,
});
const releaseEntry = (version, extra = {}) => ({
  type: "release",
  release: { version, issues: [1, 2] },
  status: "executing",
  pipelineStep: "EXECUTE",
  ...extra,
});

function seeded(activeWork = {}, history = {}, files = {}) {
  const p = project({ "state.json": { schemaVersion: 1, activeWork, history }, ...files });
  p.run = (args, opts) => run("state.mjs", [...args, "--tiki-path", p.tiki], { cwd: p.root, ...opts });
  p.ok = (args, opts) => {
    const r = p.run(args, opts);
    assert.equal(r.code, 0, r.err + r.out);
    return r;
  };
  p.state = () => p.json("state.json");
  return p;
}

const basic = () =>
  seeded({
    "issue:1": issueEntry(1),
    "issue:2": issueEntry(2, { phase: { current: 1, total: 2, status: "executing" } }),
    "issue:3": releaseEntry("odd"),
    "release:v1.0": releaseEntry("v1.0"),
    "release:odd": issueEntry(9),
  });

// Each row: arguments, exit code, what stderr must say.
const REJECTED = [
  [[], 1, /unknown subcommand 'undefined'/],
  [["nope"], 1, /unknown subcommand 'nope'/],
  // transition
  [["transition"], 1, /missing <work-id>/],
  [["transition", "issue:1"], 1, /missing --to-status/],
  [["transition", "issue:1", "--to-status", "bogus"], 1, /invalid --to-status 'bogus'/],
  [["transition", "issue:1", "--to-status", "executing", "--to-step", "BOGUS"], 1, /invalid --to-step 'BOGUS'/],
  [["transition", "issue:1", "--to-status", "executing", "--phase-current", "1"], 1, /must all be provided together/],
  [["transition", "issue:1", "--to-status", "executing", "--phase-current", "x", "--phase-total", "2", "--phase-status", "executing"], 1, /must be numbers/],
  [["transition", "thing:1", "--to-status", "pending"], 1, /invalid work_id 'thing:1'/],
  [["transition", "issue:8", "--to-status", "pending"], 1, /creating new entry issue:8 requires --issue-number/],
  [["transition", "release:v9", "--to-status", "pending"], 1, /creating new entry release:v9 requires --release-version/],
  [["transition", "issue:3", "--to-status", "executing"], 1, /previously a release, cannot retype as issue/],
  [["transition", "release:odd", "--to-status", "executing"], 1, /previously a issue, cannot retype as release/],
  // get / remove
  [["get"], 1, /missing <work-id>/],
  [["get", "issue:77"], 1, /no active work for 'issue:77'/],
  [["get", "issue:1", "--field", "issue.nope"], 1, /field 'issue.nope' not present/],
  [["get", "issue:1", "--field", "status.deeper.still"], 1, /field 'status.deeper.still' not present/],
  [["remove"], 1, /missing <work-id>/],
  [["remove", "issue:77"], 1, /no active work for 'issue:77'/],
  // append-history
  [["append-history"], 1, /requires 'issue' or 'release' as the second argument/],
  [["append-history", "issue"], 1, /requires --number N/],
  [["append-history", "issue", "--number", "0"], 1, /invalid --number '0'/],
  [["append-history", "issue", "--number", "4", "--title"], 1, /requires --title/],
  [["append-history", "release"], 1, /requires --version V/],
  // parallel
  [["parallel"], 1, /missing <work-id>/],
  [["parallel", "release:v1.0", "--clear"], 1, /parallel requires an issue work_id/],
  [["parallel", "issue:1"], 1, /requires exactly one of/],
  [["parallel", "issue:1", "--clear", "--complete", "1"], 1, /accepts only one of/],
  [["parallel", "issue:1", "--start"], 1, /--start requires a comma-separated phase list/],
  [["parallel", "issue:1", "--start", ","], 1, /--start must list at least one phase/],
  [["parallel", "issue:1", "--start", "1,x", "--total", "2"], 1, /invalid --start value 'x'/],
  [["parallel", "issue:1", "--start", "1"], 1, /--start requires --total N/],
  [["parallel", "issue:1", "--start", "1", "--total", "0"], 1, /invalid --total '0'/],
  [["parallel", "issue:1", "--complete"], 1, /--complete requires a phase number/],
  [["parallel", "issue:1", "--complete", "1.5"], 1, /invalid --complete '1.5'/],
  [["parallel", "issue:1", "--complete", "1"], 1, /no parallelExecution group active/],
  [["parallel", "issue:77", "--clear"], 1, /no active work for 'issue:77'/],
  // heal-attempt
  [["heal-attempt"], 1, /missing <work-id>/],
  [["heal-attempt", "release:v1.0"], 1, /heal-attempt requires an issue work_id/],
  // enrich
  [["enrich"], 1, /missing <work-id>/],
  [["enrich", "issue:1"], 1, /enrich requires --json/],
  [["enrich", "issue:1", "--json", "does-not-exist.json"], 1, /--json file not found/],
  [["enrich", "issue:1", "--json", "."], 2, /failed to read/],
  // release-wave
  [["release-wave"], 1, /missing <release-id>/],
  [["release-wave", "release:v1.0", "--current"], 1, /--current requires a comma-separated issue list/],
  [["release-wave", "release:v1.0", "--completed-issue"], 1, /--completed-issue requires an issue number/],
  [["release-wave", "release:v1.0", "--completed-issue", "x"], 1, /invalid --completed-issue 'x'/],
  [["release-wave", "release:v1.0", "--completed-branch"], 1, /--completed-branch requires a branch name/],
  [["release-wave", "release:odd", "--current", "1"], 1, /requires a release entry; 'release:odd' is a issue/],
  // step
  [["step"], 1, /step: missing <work-id>/],
  [["step", "issue:1", "BOGUS"], 1, /step: invalid <STEP> 'BOGUS'/],
  [["step", "issue:1", "PLAN", "--outcome", "maybe"], 1, /step: invalid --outcome 'maybe'/],
  [["step", "issue:1", "EXECUTE", "--phase-total", "2"], 1, /must all be provided together/],
  [["step", "issue:1", "EXECUTE", "--phase-current", "1", "--phase-total", "x", "--phase-status", "executing"], 1, /must be numbers/],
  [["step", "issue:abc", "GET"], 1, /step: invalid issue number in 'issue:abc'/],
  [["step", "release:v7.0", "EXECUTE"], 1, /step rejected: no entry for release:v7.0/],
  // ship-finalize
  [["ship-finalize"], 1, /missing\/invalid <issue> \(got 'undefined'/],
  [["ship-finalize", "abc"], 1, /missing\/invalid <issue> \(got 'abc'/],
  [["ship-finalize", "1", "--completed-at", "soon"], 1, /invalid --completed-at 'soon'/],
  [["ship-finalize", "3"], 1, /issue:3 is a release entry/],
  // release
  [["release", "delete", "v1.0"], 1, /expected 'create' or 'archive' \(got 'delete'\)/],
  [["release", "create", "one"], 1, /invalid <version> 'one'/],
  [["release", "create", "v2.0"], 1, /requires --issues/],
  [["release", "create", "v2.0", "--issues", ","], 1, /the release has no issues/],
  [["release", "create", "v2.0", "--issues-json", "missing.json"], 1, /file not found/],
  [["release", "archive", "v2.0", "--completed-at", "soon"], 1, /invalid --completed-at 'soon'/],
  [["release", "archive", "v2.0"], 1, /no def for v2\.0/],
];

test("bad arguments exit non-zero with a reason and leave state.json alone", () => {
  const p = basic();
  const before = fs.readFileSync(p.file("state.json"), "utf-8");
  for (const [args, code, message] of REJECTED) {
    const r = p.run(args);
    assert.equal(r.code, code, `${args.join(" ")}: ${r.err}`);
    assert.match(r.err, message, args.join(" "));
    assert.equal(fs.readFileSync(p.file("state.json"), "utf-8"), before, `${args.join(" ")} changed state.json`);
  }
});

test("JSON arriving on stdin is validated before it is used", () => {
  const p = basic();
  const enrich = ["enrich", "issue:1", "--json", "-"];
  for (const [args, input, message] of [
    [enrich, "{oops", /not valid JSON/],
    [enrich, "[1]", /must be a JSON object/],
    [enrich, "{}", /no allowlisted keys/],
    [["enrich", "issue:3", "--json", "-"], '{"state":"OPEN"}', /requires an issue entry; 'issue:3' is a release/],
    [["release", "create", "v2.0", "--issues-json", "-"], '{"number":1} {"number":', /unbalanced JSON input/],
    [["release", "create", "v2.0", "--issues-json", "-"], '[{"number":"x"}]', /invalid issue \{"number":"x"\}/],
    [["release", "create", "v2.0", "--issues-json", "-"], "  ", /the release has no issues/],
  ]) {
    const r = p.run(args, { input });
    assert.equal(r.code, 1, r.err);
    assert.match(r.err, message);
  }
  assert.equal(fs.existsSync(p.file("releases/v2.0.json")), false);
});

test("stdin that cannot be read is an I/O error (exit 2)", () => {
  const p = basic();
  const faults = { fs: [{ fn: "readFileSync", match: "^0$" }] };
  const enrich = p.run(["enrich", "issue:1", "--json", "-"], { faults });
  assert.equal(enrich.code, 2);
  assert.match(enrich.err, /failed to read JSON from stdin: EIO/);
  const release = p.run(["release", "create", "v2.0", "--issues-json", "-"], { faults });
  assert.equal(release.code, 2);
  assert.match(release.err, /release create: failed to read stdin: EIO/);
});

test("corrupt or unreadable state.json is exit 2, never silently replaced", () => {
  const p = project({ "state.json": "{oops" });
  const bad = run("state.mjs", ["get", "issue:1", "--tiki-path", p.tiki]);
  assert.equal(bad.code, 2);
  assert.match(bad.err, /state\.json is not valid JSON/);

  const dir = project({ "state.json/keep": "x" });
  const unreadable = run("state.mjs", ["get", "issue:1", "--tiki-path", dir.tiki]);
  assert.equal(unreadable.code, 2);
  assert.match(unreadable.err, /failed to read .*state\.json/);
});

test("get prints scalars raw and everything else as JSON", () => {
  const p = seeded({ "issue:1": issueEntry(1, { error: null, flag: true }) });
  assert.equal(p.ok(["get", "issue:1", "--field", "status"]).out, "executing\n");
  assert.equal(p.ok(["get", "issue:1", "--field", "issue.number"]).out, "1\n");
  assert.equal(p.ok(["get", "issue:1", "--field", "flag"]).out, "true\n");
  assert.equal(p.ok(["get", "issue:1", "--field", "error"]).out, "null\n");
  assert.deepEqual(JSON.parse(p.ok(["get", "issue:1", "--field", "issue"]).out), { number: 1, title: "Title 1" });
  const whole = p.state().activeWork["issue:1"];
  assert.deepEqual(JSON.parse(p.ok(["get", "issue:1"]).out), whole);
  assert.deepEqual(JSON.parse(p.ok(["get", "issue:1", "--field", ""]).out), whole);
});

test("transition creates entries without a step or title, and tracks parentRelease", () => {
  const p = seeded();
  p.ok(["transition", "issue:5", "--to-status", "pending", "--issue-number", "5"]);
  const created = p.state().activeWork["issue:5"];
  assert.deepEqual(created.issue, { number: 5 });
  assert.equal("pipelineStep" in created, false);

  p.ok(["transition", "issue:5", "--to-status", "reviewing", "--parent-release", "v3.0"]);
  assert.equal(p.state().activeWork["issue:5"].parentRelease, "v3.0");
  assert.equal("pipelineStep" in p.state().activeWork["issue:5"], false);

  p.ok(["transition", "release:v3.0", "--to-status", "pending", "--release-version", "v3.0", "--release-issues", "5, x,6"]);
  p.ok(["transition", "release:v4.0", "--to-status", "pending", "--release-version", "v4.0"]);
  const work = p.state().activeWork;
  assert.deepEqual(work["release:v3.0"].release, { version: "v3.0", issues: [5, 6], completedIssues: [] });
  assert.deepEqual(work["release:v4.0"].release.issues, []);
  assert.equal("pipelineStep" in work["release:v4.0"], false);
});

test("append-history replaces an older record and normalizes a release's issues", () => {
  const p = seeded({}, { recentIssues: "junk", recentReleases: "junk" });
  p.ok(["append-history", "issue", "--number", "4", "--title", "Four"]);
  p.ok(["append-history", "issue", "--number", "4", "--title", "Four again", "--completed-at", "2026-01-02T00:00:00Z"]);
  assert.deepEqual(p.state().history.recentIssues, [
    { number: 4, title: "Four again", completedAt: "2026-01-02T00:00:00Z" },
  ]);

  p.ok(["append-history", "release", "--version", "v1.0"]);
  const bare = p.state().history.lastCompletedRelease;
  assert.deepEqual(Object.keys(bare), ["version", "completedAt"]);
  p.ok(["append-history", "release", "--version", "v1.0", "--issues", "1,x,2", "--tag", "v1.0", "--completed-at", "2026-01-03T00:00:00Z"]);
  const record = { version: "v1.0", issues: [1, 2], completedAt: "2026-01-03T00:00:00Z", tag: "v1.0" };
  assert.deepEqual(p.state().history.recentReleases, [record]);
  assert.deepEqual(p.state().history.lastCompletedRelease, record);
});

test("append-history starts from a state file with no history", () => {
  const p = project({ "state.json": { schemaVersion: 1 } });
  const r = run("state.mjs", ["append-history", "issue", "--number", "4", "--title", "Four", "--tiki-path", p.tiki]);
  assert.equal(r.code, 0, r.err);
  assert.equal(p.json("state.json").history.recentIssues[0].number, 4);
});

test("a state file without activeWork or history is treated as empty", () => {
  const bare = () => {
    const p = project({ "state.json": { schemaVersion: 1 } });
    return { ...p, run: (args) => run("state.mjs", [...args, "--tiki-path", p.tiki]) };
  };
  for (const args of [["get", "issue:1"], ["remove", "issue:1"], ["parallel", "issue:1", "--clear"]]) {
    const r = bare().run(args);
    assert.equal(r.code, 1);
    assert.match(r.err, /no active work for 'issue:1'/);
  }
  const step = bare();
  assert.equal(step.run(["step", "issue:1", "GET"]).code, 0);
  assert.equal(step.json("state.json").activeWork["issue:1"].status, "pending");
  const ship = bare();
  assert.equal(ship.run(["ship-finalize", "1"]).code, 0);
  assert.equal(ship.json("state.json").history.recentIssues[0].title, "Issue 1");
  const release = project({ "state.json": { schemaVersion: 1 }, "releases/v1.0.json": { version: "v1.0", issues: [1] } });
  assert.equal(run("state.mjs", ["release", "archive", "v1.0", "--tiki-path", release.tiki]).code, 0);
  assert.deepEqual(release.json("state.json").history.lastCompletedRelease.issues, [1]);
});

test("--dry-run reports the result of every mutating subcommand without writing", () => {
  const files = { "releases/v1.0.json": { version: "v1.0", issues: [1] } };
  const p = seeded(
    {
      "issue:1": issueEntry(1),
      "issue:2": issueEntry(2, { status: "shipping", pipelineStep: "SHIP", phase: { current: 1, total: 1, status: "executing" } }),
      "release:v1.0": releaseEntry("v1.0"),
    },
    {},
    files
  );
  const before = fs.readFileSync(p.file("state.json"), "utf-8");
  for (const [args, expected] of [
    [["transition", "issue:1", "--to-status", "paused"], /"status": "paused"/],
    [["remove", "issue:1"], /"number": 1/],
    [["append-history", "issue", "--number", "4", "--title", "T"], /"title": "T"/],
    [["parallel", "issue:1", "--start", "1,2", "--total", "2"], /"totalInGroup": 2/],
    [["heal-attempt", "issue:2", "--category", "other", "--outcome", "success"], /"category": "other"/],
    [["release-wave", "release:v1.0", "--current", "1"], /"currentIssues"/],
    [["step", "issue:1", "SHIP"], /status=shipping \(was executing\/EXECUTE\) \[dry-run\]/],
    [["ship-finalize", "2"], /entry=removed history=recorded plan=missing \[dry-run\]/],
    [["release", "create", "v2.0", "--issues", "7"], /def=created issues=7 .*\[dry-run\]/],
    [["release", "archive", "v1.0"], /def=archived file=.*v1\.0\.json history=recorded \[dry-run\]/],
  ]) {
    assert.match(p.ok([...args, "--dry-run"]).out, expected);
  }
  const enriched = p.ok(["enrich", "issue:1", "--dry-run", "--json", "-"], { input: '{"state":"OPEN"}' });
  assert.equal(JSON.parse(enriched.out).state, "OPEN");
  assert.equal(fs.readFileSync(p.file("state.json"), "utf-8"), before);
  assert.deepEqual(fs.readdirSync(p.tiki).sort(), ["releases", "state.json"]);
  assert.deepEqual(fs.readdirSync(p.file("releases")), ["v1.0.json"]);
});

test("parallel --complete repairs a malformed completed list", () => {
  const p = seeded({ "issue:1": issueEntry(1, { parallelExecution: { phases: [1], completedInGroup: "x", totalInGroup: 1 } }) });
  p.ok(["parallel", "issue:1", "--complete", "1"]);
  assert.deepEqual(p.state().activeWork["issue:1"].parallelExecution.completedInGroup, [1]);
});

test("enrich and release-wave fill in missing payload objects", () => {
  const p = seeded({ "issue:1": { type: "issue", status: "pending" }, "release:v1": { type: "release", status: "executing" } });
  p.ok(["enrich", "issue:1", "--json", "-"], { input: '{"url":"https://x"}' });
  p.ok(["release-wave", "release:v1", "--completed-issue", "4"]);
  p.ok(["release-wave", "release:v1", "--completed-issue", "4", "--completed-branch", "b"]);
  const work = p.state().activeWork;
  assert.deepEqual(work["issue:1"].issue, { url: "https://x" });
  assert.deepEqual(work["release:v1"].release, { completedIssues: [4], completedBranches: ["b"] });
});

test("journal warns and still exits 0 on every bad input", () => {
  const p = seeded();
  const file = write(path.join(tmpDir(), "plain-file"), "x");
  for (const [args, message] of [
    [["journal"], /missing <work-id>/],
    [["journal", "release:", "--step", "GET"], /invalid work_id 'release:'/],
    [["journal", "issue:1", "--step", "GET", "--phase-current", "1"], /must be provided together/],
    [["journal", "issue:1", "--step", "GET", "--phase-current", "x", "--phase-total", "2"], /must be numbers/],
  ]) {
    const r = p.ok(args);
    assert.match(r.err, message);
    assert.equal(r.out, "");
  }
  const unwritable = run("state.mjs", ["journal", "issue:1", "--step", "GET", "--tiki-path", file]);
  assert.equal(unwritable.code, 0);
  assert.match(unwritable.err, /failed to append to/);
  const noCwd = run("state.mjs", ["journal", "issue:1", "--step", "GET"], { faults: { cwd: true } });
  assert.equal(noCwd.code, 0);
  assert.match(noCwd.err, /journal warning \(ignored, exit 0\): ENOENT: cwd is gone/);
  assert.equal(fs.existsSync(p.file("journal.ndjson")), false);
});

test("journal records a custom event", () => {
  const p = seeded();
  p.ok(["journal", "release:v1", "--step", "SHIP", "--event", "complete"]);
  assert.equal(JSON.parse(fs.readFileSync(p.file("journal.ndjson"), "utf-8")).event, "complete");
});

test("findings summarizes malformed and partial records", () => {
  const lines = [
    { ts: "T1", kind: "dropped-step", command: "plan", expected: ["PLAN", "AUDIT"], workId: "issue:1", detail: "gone" },
    { ts: "T2", kind: "dropped-step", command: "plan", expected: ["PLAN", "AUDIT"] },
    { ts: "T3", kind: "step-rejected", step: "SHIP", workId: "issue:2", detail: "no" },
    { ts: "T4" },
  ];
  const p = seeded({}, {}, { "insights/findings.ndjson": lines.map((l) => JSON.stringify(l)).join("\n") + "\n{torn\n[1]\n" });
  const out = p.ok(["findings", "--limit", "3"]).out;
  assert.match(out, /^Findings: 4 total\n {2}dropped-step: 2\n/);
  assert.match(out, /\/tiki:plan PLAN\|AUDIT: 2\n/);
  assert.match(out, /\? SHIP: 1\n/);
  assert.match(out, /unknown: 1\n/);
  assert.match(out, /Newest 3:\n {2}T4 undefined -\n {2}T3 step-rejected issue:2 no\n {2}T2 dropped-step -\n$/);
});

test("step records pauses for unknown work, late release parents and retitled issues", () => {
  const p = seeded({ "issue:1": issueEntry(1) });
  assert.match(p.ok(["step", "issue:50", "REVIEW", "--outcome", "pause"]).out, /status=none/);
  assert.equal(JSON.parse(fs.readFileSync(p.file("journal.ndjson"), "utf-8")).event, "abort");

  assert.match(p.ok(["step", "issue:1", "GET", "--outcome", "ok", "--parent-release", "v5.0"]).out, /unchanged: already tracked/);
  const entry = p.state().activeWork["issue:1"];
  assert.equal(entry.parentRelease, "v5.0");
  assert.equal(entry.status, "executing");
  assert.notEqual(entry.lastActivity, "2026-01-01T00:00:00.000Z");
});

test("step reports '-' for an entry that has no pipeline step", () => {
  const p = seeded({ "issue:1": issueEntry(1, { status: "pending", pipelineStep: undefined }) });
  assert.match(p.ok(["step", "issue:1", "GET"]).out, /already tracked at pending\/-/);
  assert.match(p.ok(["step", "issue:1", "REVIEW"]).out, /\(was pending\/-\)/);
});

test("AUDIT ok is rejected when the plan is not valid JSON", () => {
  const p = seeded({ "issue:1": issueEntry(1, { status: "planning", pipelineStep: "PLAN" }) }, {}, { "plans/issue-1.json": "{oops" });
  const r = p.run(["step", "issue:1", "AUDIT", "--outcome", "ok"]);
  assert.equal(r.code, 1);
  assert.match(r.err, /plan .* is missing or not valid JSON \(.*JSON/);
  assert.equal(p.state().activeWork["issue:1"].pipelineStep, "PLAN");
});

test("reopening finished work through GET takes the new title", () => {
  const p = seeded({ "issue:1": issueEntry(1, { status: "completed", pipelineStep: "SHIP" }) });
  p.ok(["step", "issue:1", "GET", "--reopen", "--title", "Second round"]);
  const entry = p.state().activeWork["issue:1"];
  assert.equal(entry.status, "pending");
  assert.equal(entry.issue.title, "Second round");
});

test("SHIP ok after a finalize is a no-op, and needs no history to be absent", () => {
  const p = seeded({}, { recentIssues: [null, { number: 6, title: "Six", completedAt: "2026-01-01T00:00:00Z" }] });
  assert.match(p.ok(["step", "issue:6", "SHIP", "--outcome", "ok"]).out, /already finalized/);
  const fresh = seeded();
  assert.match(fresh.ok(["step", "issue:6", "SHIP", "--outcome", "ok"]).out, /status=completed \(was new\)/);
});

test("ship-finalize takes the title from history, and keeps --completed-at on the record", () => {
  const p = seeded({}, { recentIssues: [{ number: 6, title: "From history", completedAt: "2026-01-01T00:00:00Z" }] });
  p.ok(["ship-finalize", "#6", "--completed-at", "2026-02-02T00:00:00Z"]);
  assert.deepEqual(p.state().history.recentIssues, [
    { number: 6, title: "From history", completedAt: "2026-02-02T00:00:00Z" },
  ]);
});

test("ship-finalize of a release child creates the release's completed list", () => {
  for (const release of [undefined, { version: "v1.0", completedIssues: [6] }]) {
    const p = seeded({
      "issue:6": issueEntry(6, { status: "shipping", pipelineStep: "SHIP", parentRelease: "v1.0" }),
      "release:v1.0": { type: "release", status: "executing", ...(release ? { release } : {}) },
    });
    p.ok(["ship-finalize", "6"]);
    assert.deepEqual(p.state().activeWork["release:v1.0"].release.completedIssues, [6]);
    assert.equal(p.state().activeWork["issue:6"].status, "completed");
  }
});

test("ship-finalize reports a plan it could not archive (exit 2) after writing state", () => {
  const plan = { schemaVersion: 1, issue: { number: 6, title: "Six" }, phases: [] };
  const p = seeded({ "issue:6": issueEntry(6, { status: "shipping", pipelineStep: "SHIP" }) }, {}, {
    "plans/issue-6.json": plan,
    "plans/archive": "a file where the folder should be",
  });
  const r = p.run(["ship-finalize", "6"]);
  assert.equal(r.code, 2);
  assert.match(r.err, /state written, but archiving the plan failed/);
  assert.equal(p.state().history.recentIssues[0].title, "Title 6");
});

test("release create accepts numbers, objects and concatenated JSON, and drops duplicates", () => {
  const p = seeded();
  const input = '{"number":41,"title":"A \\"quoted\\" } brace"}\n[{"number":42},41]\n{"number":43,"title":""}';
  p.ok(["release", "create", "v2.0", "--name", "Two", "--issues-json", "-"], { input });
  const def = p.json("releases/v2.0.json");
  assert.equal(def.name, "Two");
  assert.deepEqual(def.issues, [
    { number: 41, title: 'A "quoted" } brace' },
    { number: 42, title: "Issue 42" },
    { number: 43, title: "Issue 43" },
  ]);
  const file = write(path.join(p.root, "issues.json"), '{"number":9,"title":"Nine"}');
  p.ok(["release", "create", "v2.1", "--issues-json", file]);
  assert.deepEqual(p.json("releases/v2.1.json").issues, [{ number: 9, title: "Nine" }]);
});

test("release archive: corrupt active def is exit 2; a corrupt archived def still records history", () => {
  const p = seeded({}, { recentReleases: [null] }, {
    "releases/v1.0.json": "{oops",
    "releases/archive/v2.0.json": "{oops",
    "releases/archive/v3.0.json": { version: "v3.0", issues: [1, { number: 2 }, null, 0], completedAt: "2026-01-01T00:00:00Z" },
  });
  const bad = p.run(["release", "archive", "v1.0"]);
  assert.equal(bad.code, 2);
  assert.match(bad.err, /release archive: .*JSON/);
  assert.match(p.ok(["release", "archive", "v2.0"]).out, /def=already-archived/);
  assert.deepEqual(p.state().history.lastCompletedRelease.issues, []);
  assert.match(p.ok(["release", "archive", "v3.0", "--dry-run"]).out, /def=already-archived/);
  p.ok(["release", "archive", "v3.0", "--tag", "3.0"]);
  const record = p.state().history.lastCompletedRelease;
  assert.deepEqual(record, { version: "v3.0", issues: [1, 2], completedAt: "2026-01-01T00:00:00Z", tag: "3.0" });
});
