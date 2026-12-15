/**
 * #311: plan.mjs validates plans against plan.schema.json before it writes.
 * A write that adds a schema error is refused and the file stays as it was.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { PLAN_SCHEMA, validatePlan, newPlanErrors } from "../scripts/plan.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PLAN_MJS = path.join(__dirname, "..", "scripts", "plan.mjs");
const SCHEMA_FILE = path.join(__dirname, "..", "..", "shared", "schemas", "plan.schema.json");

const validPlan = () => ({
  schemaVersion: 1,
  issue: { number: 9, title: "Nine", url: "https://github.com/example/repo/issues/9" },
  createdAt: "2026-12-15T10:00:00.000Z",
  successCriteria: [{ id: "SC1", category: "testing", description: "works" }],
  phases: [
    { number: 1, title: "One", status: "pending", content: "do it", addressesCriteria: ["SC1"] },
  ],
  coverageMatrix: { SC1: [1] },
});

function tikiWithPlan(plan, raw) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tiki-plan-validate-"));
  const tikiPath = path.join(dir, ".tiki");
  fs.mkdirSync(path.join(tikiPath, "plans"), { recursive: true });
  const file = path.join(tikiPath, "plans", "issue-9.json");
  fs.writeFileSync(file, raw ?? JSON.stringify(plan, null, 2));
  return { tikiPath, file };
}

const run = (...args) => spawnSync(process.execPath, [PLAN_MJS, ...args], { encoding: "utf-8" });

test("the embedded PLAN_SCHEMA is the same as packages/shared/schemas/plan.schema.json", () => {
  assert.deepEqual(PLAN_SCHEMA, JSON.parse(fs.readFileSync(SCHEMA_FILE, "utf-8")));
});

test("validatePlan accepts a schema-valid plan", () => {
  assert.deepEqual(validatePlan(validPlan()), []);
});

test("validatePlan reports the errors the schema defines", () => {
  const p = validPlan();
  delete p.createdAt;
  p.phases[0].status = "in_progress";
  p.phases[0].number = 0;
  p.successCriteria[0].id = "C1";
  p.issue.url = "not a url";
  p.bogus = true;
  const errors = validatePlan(p);
  const expectHit = (re) => assert.ok(errors.some((e) => re.test(e)), `${re} in ${JSON.stringify(errors)}`);
  expectHit(/missing required property 'createdAt'/);
  expectHit(/\/phases\/0\/status: must be one of/);
  expectHit(/\/phases\/0\/number: must be >= 1/);
  expectHit(/\/successCriteria\/0\/id: must match/);
  expectHit(/\/issue\/url: must be a uri/);
  expectHit(/unknown property 'bogus'/);
  assert.deepEqual(validatePlan({ ...validPlan(), phases: [] }), ["/phases: must have at least 1 item(s)"]);
});

test("newPlanErrors ignores errors the plan already had", () => {
  const legacy = { ...validPlan(), objective: "legacy field" };
  const after = { ...legacy, audited: true };
  assert.equal(validatePlan(after).length, 1);
  assert.deepEqual(newPlanErrors(legacy, after), []);
  assert.equal(newPlanErrors(legacy, { ...after, createdAt: "yesterday" }).length, 1);
});

test("plan.mjs phase refuses a write that breaks the schema and leaves the file alone", () => {
  const { tikiPath, file } = tikiWithPlan(validPlan());
  const before = fs.readFileSync(file, "utf-8");
  const r = run("phase", "9", "--number", "1", "--status", "completed", "--completed-at", "yesterday", "--tiki-path", tikiPath);
  assert.equal(r.status, 1, r.stdout);
  assert.match(r.stderr, /refusing to write/);
  assert.match(r.stderr, /completedAt: must be a date-time/);
  assert.equal(fs.readFileSync(file, "utf-8"), before);
});

test("plan.mjs phase writes a valid change", () => {
  const { tikiPath, file } = tikiWithPlan(validPlan());
  const r = run("phase", "9", "--number", "1", "--status", "completed", "--completed-at", "2026-12-15T11:00:00.000Z", "--tiki-path", tikiPath);
  assert.equal(r.status, 0, r.stderr);
  const p = JSON.parse(fs.readFileSync(file, "utf-8"));
  assert.equal(p.phases[0].status, "completed");
  assert.deepEqual(validatePlan(p), []);
  assert.deepEqual(fs.readdirSync(path.dirname(file)).filter((f) => f.endsWith(".tmp")), []);
});

test("plan.mjs still updates a legacy plan whose old errors it did not cause", () => {
  const legacy = { ...validPlan(), objective: "pre-schema field" };
  const { tikiPath, file } = tikiWithPlan(legacy);
  const r = run("audited", "9", "--tiki-path", tikiPath);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(JSON.parse(fs.readFileSync(file, "utf-8")).audited, true);
});

test("plan.mjs validate reports errors and exits 1, exits 0 on a valid plan", () => {
  const good = tikiWithPlan(validPlan());
  const ok = run("validate", "9", "--tiki-path", good.tikiPath);
  assert.equal(ok.status, 0, ok.stderr);
  assert.equal(JSON.parse(ok.stdout).valid, true);

  const bad = tikiWithPlan({ ...validPlan(), phases: [] });
  const ko = run("validate", "9", "--tiki-path", bad.tikiPath);
  assert.equal(ko.status, 1);
  assert.deepEqual(JSON.parse(ko.stdout).errors, ["/phases: must have at least 1 item(s)"]);
});

test("plan.mjs refuses to touch a plan that is not valid JSON", () => {
  const { tikiPath, file } = tikiWithPlan(null, '{ "schemaVersion": 1 "issue": {} }');
  const r = run("audited", "9", "--tiki-path", tikiPath);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /not valid JSON/);
  assert.equal(fs.readFileSync(file, "utf-8"), '{ "schemaVersion": 1 "issue": {} }');
});

test("every plan under .tiki/plans parses as JSON (issue-212 was not)", () => {
  const root = path.join(__dirname, "..", "..", "..", ".tiki", "plans");
  if (!fs.existsSync(root)) return;
  const bad = [];
  for (const dir of [root, path.join(root, "archive")]) {
    if (!fs.existsSync(dir)) continue;
    for (const f of fs.readdirSync(dir)) {
      if (!f.endsWith(".json")) continue;
      try {
        JSON.parse(fs.readFileSync(path.join(dir, f), "utf-8"));
      } catch (e) {
        bad.push(`${f}: ${e.message}`);
      }
    }
  }
  assert.deepEqual(bad, []);
});
