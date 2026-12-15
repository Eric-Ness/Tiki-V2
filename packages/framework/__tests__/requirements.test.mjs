/**
 * Requirements inventory (from the unlazy skill: every required outcome of the
 * request gets a gate or an explicit handoff). REVIEW lists the issue's
 * requirements in plan.requirements; AUDIT (the shared auditCriteriaProblems
 * rule) refuses a requirement with no criterion and no outOfScope reason; the
 * SHIP gate lists out-of-scope requirements as handoffs.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { requirementsProblems, auditCriteriaProblems, shipGateProblems } from "../scripts/state.mjs";

const sc = (id) => ({ id, category: "testing", description: id, kind: "manual" });

test("a plan without an inventory only warns", () => {
  const r = requirementsProblems({ successCriteria: [sc("SC1")] });
  assert.deepEqual(r.errors, []);
  assert.match(r.warnings.join(), /no requirements inventory/);
  assert.deepEqual(requirementsProblems({ successCriteria: [] }), { errors: [], warnings: [] });
});

test("every requirement maps to existing criteria or says why it is out of scope", () => {
  const plan = {
    successCriteria: [sc("SC1"), sc("SC2"), sc("SC3")],
    requirements: [
      { id: "R1", text: "Users can log in", criteria: ["SC1"] },
      { id: "R2", text: "Sessions expire", criteria: ["SC2", "SC9"] },
      { id: "R3", text: "Audit log", criteria: [] },
      { id: "R4", text: "SSO", outOfScope: "separate epic #400" },
      { id: "R5", text: "Both", criteria: ["SC1"], outOfScope: "x" },
      { id: "R1", text: "dup", criteria: ["SC1"] },
    ],
  };
  const { errors, warnings } = requirementsProblems(plan);
  assert.ok(errors.some((e) => /R2: maps to SC9, which is not a success criterion/.test(e)));
  assert.ok(errors.some((e) => /R3: requirement "Audit log" has no success criterion and no outOfScope reason/.test(e)));
  assert.ok(errors.some((e) => /R5: has both criteria and outOfScope/.test(e)));
  assert.ok(errors.some((e) => /R1: duplicate requirement id/.test(e)));
  assert.ok(!errors.some((e) => e.startsWith("R4")), "out of scope with a reason is fine");
  assert.match(warnings.join(), /SC3: proves no listed requirement/);
});

test("AUDIT refuses an unmapped requirement through the shared rule", () => {
  const plan = { successCriteria: [sc("SC1")], requirements: [{ id: "R1", text: "Forgotten" }] };
  assert.match(auditCriteriaProblems(plan).errors.join(), /R1: requirement "Forgotten"/);
  const ok = { successCriteria: [sc("SC1")], requirements: [{ id: "R1", text: "Done", criteria: ["SC1"] }] };
  assert.deepEqual(auditCriteriaProblems(ok).errors, []);
});

test("SHIP lists out-of-scope requirements as handoffs, without blocking", () => {
  const plan = {
    successCriteria: [],
    requirements: [{ id: "R4", text: "SSO", outOfScope: "separate epic #400" }],
  };
  const g = shipGateProblems(plan);
  assert.deepEqual(g.problems, []);
  assert.deepEqual(g.handoffs, ["R4: out of scope: SSO (separate epic #400)"]);
});
