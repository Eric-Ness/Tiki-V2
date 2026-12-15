/**
 * The eval suite's own checks (packages/framework/evals/):
 *
 *   - every invariant CAN fail: a minimal mutation of a clean golden fixture
 *     makes exactly that invariant fire (and no other), so none passes
 *     vacuously, and the table below covers every invariant;
 *   - the golden and scenario tiers meet their expectations (the static tier
 *     is the guard tests, which this suite already runs on its own);
 *   - knownFailure is honest both ways;
 *   - scenarios are well-formed and each names the issue it pins.
 */

import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { INVARIANTS, checkInvariants } from "../scripts/invariants.mjs";
import { runAll, settle, fixtureDir, loadScenarios, listGoldenFixtures, loadGoldenExpectations } from "../evals/run-evals.mjs";

const temps = [];
after(() => {
  for (const d of temps) fs.rmSync(d, { recursive: true, force: true });
});
function copy(name) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `tiki-inv-${name}-`));
  temps.push(root);
  const tiki = path.join(root, ".tiki");
  fs.cpSync(fixtureDir(name), tiki, { recursive: true });
  return tiki;
}
const rd = (f) => JSON.parse(fs.readFileSync(f, "utf-8"));
const wr = (f, v) => fs.writeFileSync(f, JSON.stringify(v, null, 2));
function edit(file, fn) {
  const v = rd(file);
  fn(v);
  wr(file, v);
}

// invariant id -> [clean fixture, mutation that breaks exactly this rule]
const MUTATIONS = {
  "active-step-has-plan": ["mid-execute", (t) => fs.rmSync(path.join(t, "plans", "issue-42.json"))],
  "execute-needs-audit": ["mid-execute", (t) => edit(path.join(t, "plans", "issue-42.json"), (p) => (p.audited = false))],
  "phase-total-matches-plan": ["mid-execute", (t) => edit(path.join(t, "state.json"), (s) => (s.activeWork["issue:42"].phase.total = 7))],
  "journal-floor": [
    "fresh-get",
    (t) =>
      fs.appendFileSync(
        path.join(t, "journal.ndjson"),
        JSON.stringify({ ts: new Date().toISOString(), workId: "issue:42", step: "EXECUTE", event: "start" }) + "\n"
      ),
  ],
  "completed-entry-is-release-child": [
    "shipped-release-child",
    (t) => edit(path.join(t, "state.json"), (s) => delete s.activeWork["release:v1.2.0"]),
  ],
  "parent-release-lists-child": [
    "shipped-release-child",
    (t) => edit(path.join(t, "releases", "v1.2.0.json"), (d) => (d.issues = d.issues.filter((i) => (i.number ?? i) !== 43))),
  ],
  "stale-active-plan": [
    "shipped-standalone",
    (t) => fs.copyFileSync(path.join(t, "plans", "archive", "issue-42.json"), path.join(t, "plans", "issue-42.json")),
  ],
  "release-def-location": [
    "archived-release",
    (t) => {
      const from = path.join(t, "releases", "archive", "v1.1.0.json");
      const def = rd(from);
      def.status = "shipped";
      wr(path.join(t, "releases", "v1.1.0.json"), def);
      fs.rmSync(from);
    },
  ],
  "changelog-has-def": ["fresh-get", (t) => {
    fs.mkdirSync(path.join(t, "releases"), { recursive: true });
    fs.writeFileSync(path.join(t, "releases", "v9.9.9-changelog.md"), "# v9.9.9\n");
  }],
  "archived-release-in-history": [
    "archived-release",
    (t) => wr(path.join(t, "releases", "archive", "v1.2.0.json"), {
      version: "v1.2.0",
      status: "shipped",
      issues: [{ number: 50, title: "x" }],
      completedAt: "2026-02-01T00:00:00.000Z",
    }),
  ],
  "history-unique": [
    "shipped-standalone",
    (t) => edit(path.join(t, "state.json"), (s) => s.history.recentIssues.push({ ...s.history.recentIssues[0] })),
  ],
  "verified-has-evidence": [
    "evidence-criteria",
    (t) =>
      edit(path.join(t, "plans", "issue-43.json"), (p) => {
        const c = p.successCriteria.find((x) => x.kind === "auto" && x.evidence && x.evidence.passed === false);
        c.verified = true;
      }),
  ],
  "requirements-covered": [
    "mid-execute",
    (t) =>
      edit(path.join(t, "plans", "issue-42.json"), (p) => {
        p.requirements = [{ id: "R1", text: "Widget shows drift", criteria: [p.successCriteria[0].id] }, { id: "R2", text: "Dropped by the plan" }];
      }),
  ],
  "abandoned-not-verified": [
    "evidence-criteria",
    (t) =>
      edit(path.join(t, "plans", "issue-43.json"), (p) => {
        const c = p.successCriteria.find((x) => x.verified === true);
        c.abandoned = { reason: "cannot be met here", by: "user", at: new Date().toISOString() };
      }),
  ],
  "red-before-green": [
    "evidence-criteria",
    (t) =>
      edit(path.join(t, "plans", "issue-43.json"), (p) => {
        const c = p.successCriteria.find((x) => x.redEvidence && x.evidence?.passed === true);
        c.redEvidence.ts = new Date(Date.parse(c.evidence.ts) + 1000).toISOString();
      }),
  ],
};

test("every invariant has a mutation case (none can pass vacuously)", () => {
  assert.deepEqual(Object.keys(MUTATIONS).sort(), INVARIANTS.map((i) => i.id).sort());
});

for (const [id, [fixture, mutate]] of Object.entries(MUTATIONS)) {
  test(`invariant ${id}: clean on ${fixture}, fires alone after its mutation`, () => {
    const t = copy(fixture);
    assert.deepEqual(checkInvariants(t).violations, [], `${fixture} must start clean`);
    mutate(t);
    const fired = [...new Set(checkInvariants(t).violations.map((v) => v.invariant))];
    assert.deepEqual(fired, [id]);
  });
}

test("golden and scenario tiers meet their expectations", () => {
  const results = runAll({ tiers: ["golden", "scenario"] });
  const bad = results.filter((r) => !r.ok);
  assert.deepEqual(bad.map((r) => `${r.id}: ${r.failures.join("; ")}`), []);
  assert.ok(results.length >= 21, `expected the full set, ran ${results.length}`);
});

test("every golden fixture is listed in golden.json, and nothing else is", () => {
  assert.deepEqual(Object.keys(loadGoldenExpectations()).sort(), listGoldenFixtures());
});

test("knownFailure is honest both ways", () => {
  assert.equal(settle({ id: "a", ok: false, failures: ["x"], knownFailure: "#1" }).ok, true);
  const fixed = settle({ id: "a", ok: true, failures: [], knownFailure: "#1" });
  assert.equal(fixed.ok, false, "a known failure that passes must fail the run so the marker is removed");
  assert.match(fixed.failures[0], /remove the marker/);
  assert.equal(settle({ id: "a", ok: false, failures: ["x"] }).ok, false);
});

test("scenarios are well-formed and each names the issue it pins", () => {
  const ids = new Set();
  const known = new Set(INVARIANTS.map((i) => i.id));
  for (const sc of loadScenarios()) {
    assert.ok(sc.id && !ids.has(sc.id), `${sc.file}: unique id`);
    ids.add(sc.id);
    assert.equal(`${sc.id}.json`, sc.file, "file is named after the id");
    assert.match(sc.issue || "", /^#\d+$/, `${sc.id}: issue`);
    assert.ok(sc.description && sc.description.length > 20, `${sc.id}: description`);
    assert.ok(Array.isArray(sc.steps) && sc.steps.length > 0, `${sc.id}: steps`);
    if (sc.knownFailure) assert.match(sc.knownFailure, /^#\d+$/);
    for (const v of sc.expect?.violations || []) assert.ok(known.has(v), `${sc.id}: unknown invariant ${v}`);
    fixtureDir(sc.fixture);
  }
});
