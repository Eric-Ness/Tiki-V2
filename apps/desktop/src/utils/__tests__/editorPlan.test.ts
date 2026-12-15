import { describe, it, expect } from "vitest";
import { toEditorPlan, type RawPlan, type RawPlanCriterion, type RawPlanPhase } from "../editorPlan";

type Criterion = RawPlanCriterion & { [extra: string]: unknown };
type Phase = RawPlanPhase & { [extra: string]: unknown };

describe("toEditorPlan: a PlanEditor save keeps every plan field", () => {
  const raw: RawPlan<Criterion, Phase> = {
    schemaVersion: 1,
    issue: { number: 9, title: "t" },
    createdAt: "2026-01-01T00:00:00.000Z",
    audited: true,
    auditedAt: "2026-01-02T00:00:00.000Z",
    lockedFiles: ["tests/a.test.ts"],
    unlocks: [{ file: "tests/b.test.ts", reason: "wrong fixture", at: "2026-01-03T00:00:00.000Z" }],
    notes: "retrospective plan",
    requirements: [{ id: "R1", text: "Users can log in", criteria: ["SC1"] }],
    tddWarnings: ["SC2: check already passes"],
    successCriteria: [
      { id: "SC1", description: "login", kind: "auto", check: { command: "x", expect: "/y/" }, abandoned: { reason: "r", by: "e", at: "z" } },
    ],
    phases: [{ number: 1, title: "p", status: "pending", futureField: 1 }],
    coverageMatrix: { SC1: [1] },
  };

  it("keeps audited, lockedFiles, unlocks, notes, requirements and unknown fields", () => {
    const draft = toEditorPlan(raw, { number: 9 });
    for (const key of ["audited", "auditedAt", "lockedFiles", "unlocks", "notes", "requirements", "tddWarnings"]) {
      expect(draft[key], key).toEqual(raw[key]);
    }
    expect(draft.successCriteria[0].abandoned).toEqual({ reason: "r", by: "e", at: "z" });
    expect(draft.phases[0].futureField).toBe(1);
  });

  it("normalizes the fields the editor edits", () => {
    const draft = toEditorPlan({ phases: [{ number: 1, title: "p", status: "pending", summary: "s" }] }, { number: 4, title: "T" }, () => "NOW");
    expect(draft.issue).toEqual({ number: 4, title: "T" });
    expect(draft.createdAt).toBe("NOW");
    expect(draft.schemaVersion).toBe(1);
    expect(draft.phases[0]).toMatchObject({ content: "s", verification: [], files: [], addressesCriteria: [], dependencies: [] });
    expect(draft.coverageMatrix).toEqual({});
  });
});
