/** run-evals.mjs itself: a wrong expectation must be reported, whatever the tier. */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fakeSpawn, run, SCRIPTS } from "./helpers.mjs";
import { cleanup, fixtureDir, formatResults, runAll, runGolden, runScenario } from "../evals/run-evals.mjs";

const RUN_EVALS = path.resolve(SCRIPTS, "..", "evals", "run-evals.mjs");
const scenario = (steps, expect, extra) => runScenario({ id: "t", fixture: "mid-execute", steps, expect, ...extra });

test("an unknown fixture is an error", () => {
  assert.throws(() => fixtureDir("no-such-fixture"), /unknown fixture 'no-such-fixture'/);
});

test("scenario steps that go wrong are reported", () => {
  for (const [step, message] of [
    [{ nonsense: 1 }, /unknown step \{"nonsense":1\}/],
    [{ cli: "state.mjs" }, /step state\.mjs : exit 1, expected 0\n.*unknown subcommand/],
    [{ cli: "state.mjs", args: ["step", "issue:42", "SHIP"], exit: 3 }, /SHIP: exit 0, expected 3/],
    [{ desktop: "pause", workId: "issue:9" }, /error: desktop pause: issue:9 not in activeWork/],
    [{ desktop: "explode", workId: "issue:42" }, /error: unknown desktop action 'explode'/],
  ]) {
    const r = scenario([step]);
    assert.equal(r.ok, false);
    assert.equal(r.failures.length, 1);
    assert.match(r.failures[0], message);
  }
  cleanup();
});

test("scenario expectations that do not hold are reported", () => {
  const { ok, failures } = scenario([], {
    violations: ["history-unique"],
    state: [
      { path: ["activeWork", "issue:42", "status"], equals: "shipping" },
      { path: ["activeWork", "issue:42", "status"], absent: true },
      { path: ["nope", "deeper"], absent: true },
    ],
    files: ["nope.json"],
    noFiles: ["state.json"],
  });
  assert.equal(ok, false);
  assert.deepEqual(failures, [
    "expected violation history-unique did not occur",
    'state activeWork.issue:42.status is "executing", expected "shipping"',
    'state activeWork.issue:42.status should be absent, is "executing"',
    "expected file .tiki/nope.json does not exist",
    "file .tiki/state.json should not exist",
  ]);
  const drifted = runScenario({ id: "t", fixture: "drift-ghost-release" });
  assert.match(drifted.failures.join(), /unexpected violation changelog-has-def/);
  cleanup();
});

test("desktop actions and every kind of cli input change the state as the real ones do", () => {
  const r = scenario(
    [
      { desktop: "pause", workId: "issue:42" },
      { cli: "state.mjs", args: ["enrich", "issue:42", "--json", "-"], input: '{"state":"OPEN"}' },
      { cli: "state.mjs", args: ["enrich", "issue:42", "--json", "-"], input: { url: "u" } },
      { cli: "init-project.mjs", args: ["--dry-run"] },
    ],
    {
      state: [
        { path: ["activeWork", "issue:42", "status"], equals: "paused" },
        { path: ["activeWork", "issue:42", "issue", "state"], equals: "OPEN" },
        { path: ["activeWork", "issue:42", "issue", "url"], equals: "u" },
      ],
    }
  );
  assert.deepEqual(r.failures, []);
  const removed = scenario([{ desktop: "remove", workId: "issue:42" }, { reconcile: { tags: ["v1"] } }], {
    state: [{ path: ["activeWork", "issue:42"], absent: true }, { path: ["history", "removed", 0, "workId"], equals: "issue:42" }],
    violations: [],
  });
  assert.deepEqual(removed.failures, []);
  const children = runScenario({
    id: "t",
    fixture: "release-children-done",
    steps: [{ cli: "state.mjs", args: ["remove", "issue:999"], exit: 1 }, { reconcile: { tags: ["v2.0.0"] } }],
    expect: { files: ["releases/archive/v2.0.0.json"] },
  });
  assert.deepEqual(children.failures, []);
  cleanup();
});

test("stateWriteFails fails only the state write: the release def still moves", () => {
  const r = runScenario({
    id: "t",
    fixture: "release-children-done",
    steps: [{ reconcile: { tags: ["v2.0.0"], stateWriteFails: true } }],
    expect: {
      files: ["releases/archive/v2.0.0.json"],
      state: [{ path: ["activeWork", "release:v2.0.0", "type"], equals: "release" }],
    },
  });
  assert.deepEqual(r.failures, []);
  cleanup();
});

test("desktop remove replaces an older tombstone for the same work", () => {
  const r = scenario([
    { desktop: "remove", workId: "issue:42" },
    { cli: "state.mjs", args: ["step", "issue:42", "GET"] },
    { desktop: "remove", workId: "issue:42" },
  ], { state: [{ path: ["history", "removed", "length"], equals: 1 }] });
  assert.deepEqual(r.failures, []);
  cleanup();
});

test("a golden fixture that is unlisted, or listed wrongly, fails", () => {
  assert.deepEqual(runGolden("fresh-get", {}).failures, ["fixture 'fresh-get' is not listed in evals/golden.json"]);
  assert.deepEqual(runGolden("fresh-get", { "fresh-get": ["journal-floor"] }).failures, ["expected violation journal-floor did not occur"]);
  assert.match(runGolden("drift-ghost-release", { "drift-ghost-release": [] }).failures[0], /unexpected violation changelog-has-def/);
  assert.equal(runGolden("fresh-get").ok, true);
});

test("the static tier reports failing guards, and a run that produced no counts", (t) => {
  const answers = [
    { status: 1, stdout: "ok 1 - a\nnot ok 2 - b\n# pass 1\n# fail 1\n", stderr: "" },
    { status: 1, stdout: "", stderr: "crashed" },
    { status: 0, stdout: "", stderr: "" },
  ];
  fakeSpawn(t, () => answers.shift());
  const once = () => runAll({ tiers: ["static"] })[0];
  const failing = once();
  assert.deepEqual([failing.ok, failing.failures], [false, ["not ok 2 - b"]]);
  assert.match(failing.detail, /^1 pass \/ 1 fail across \d+ guard files$/);
  assert.deepEqual(once().failures, ["crashed"]);
  assert.equal(once().ok, false);
  assert.deepEqual(runAll({ tiers: ["static"], only: "x" }), []);
});

test("the report shows failures, known failures and the totals", () => {
  const text = formatResults([
    { id: "a", ok: true, status: "pass", failures: [], detail: "3 pass" },
    { id: "b", ok: false, status: "FAIL", failures: ["one\ntwo"] },
    { id: "c", ok: true, status: "known (#1)", knownFailure: "#1", failures: ["still broken"] },
  ]);
  assert.match(text, /^pass +a {2}\(3 pass\)\nFAIL +b\n {4}one\n {4}two\nknown \(#1\) +c\n {4}still broken\n\nEVALS: 2\/3 ok, 1 known failure\(s\), \d+ invariants\n$/);
});

test("CLI: picks cases, and exits 1 on a failure in either format", () => {
  const unknown = run(RUN_EVALS, ["--nope"]);
  assert.equal(unknown.code, 2);
  assert.match(unknown.err, /unknown argument --nope/);
  const one = run(RUN_EVALS, ["--tier", "golden,scenario", "--only", "golden:fresh-get"]);
  assert.equal(one.code, 0);
  assert.match(one.out, /^pass +golden:fresh-get\n\nEVALS: 1\/1 ok/);
  const faults = { spawn: [{ match: "--test", status: 1, stdout: "not ok 1 - x" }] };
  for (const extra of [[], ["--json"]]) {
    const failed = run(RUN_EVALS, ["--tier", "static", ...extra], { faults });
    assert.equal(failed.code, 1, "a failing tier must fail the run");
    assert.match(failed.out, /not ok 1 - x/);
  }
});

test("CLI: the static tier really runs the guard tests, also from inside a test run", () => {
  const r = run(RUN_EVALS, ["--tier", "static", "--json"]);
  const [result] = JSON.parse(r.out);
  assert.equal(r.code, 0, result.failures.join("\n"));
  assert.match(result.detail, /^[1-9]\d* pass \/ 0 fail/);
  assert.equal(fs.existsSync(RUN_EVALS), true);
});
