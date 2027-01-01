import { describe, it, expect } from "vitest";
import {
  deriveCriteriaChecklist,
  criteriaChecklistProgress,
  evidenceSummary,
  evidenceProves,
  type ChecklistPlanLike,
} from "../criteriaVerification";

function mkPlan(overrides: Partial<ChecklistPlanLike> = {}): ChecklistPlanLike {
  return {
    successCriteria: [],
    phases: [],
    coverageMatrix: {},
    ...overrides,
  };
}

describe("deriveCriteriaChecklist", () => {
  it("returns [] for a null plan", () => {
    expect(deriveCriteriaChecklist(null)).toEqual([]);
  });

  it("marks a criterion verified when all covering phases are completed", () => {
    const plan = mkPlan({
      successCriteria: [{ id: "SC1", description: "works" }],
      phases: [
        { number: 1, status: "completed" },
        { number: 2, status: "completed" },
      ],
      coverageMatrix: { SC1: [1, 2] },
    });
    const rows = deriveCriteriaChecklist(plan);
    expect(rows).toHaveLength(1);
    expect(rows[0].verified).toBe(true);
    expect(rows[0].coveringPhases).toEqual([1, 2]);
  });

  it("leaves a criterion unverified on partial completion", () => {
    const plan = mkPlan({
      successCriteria: [{ id: "SC1", description: "works" }],
      phases: [
        { number: 1, status: "completed" },
        { number: 2, status: "executing" },
      ],
      coverageMatrix: { SC1: [1, 2] },
    });
    expect(deriveCriteriaChecklist(plan)[0].verified).toBe(false);
  });

  it("leaves a criterion unverified when absent from the coverage matrix", () => {
    const plan = mkPlan({
      successCriteria: [{ id: "SC1", description: "uncovered" }],
      phases: [{ number: 1, status: "completed" }],
      coverageMatrix: {},
    });
    const rows = deriveCriteriaChecklist(plan);
    expect(rows[0].verified).toBe(false);
    expect(rows[0].coveringPhases).toEqual([]);
  });

  it("leaves a criterion unverified when its coverage entry is empty", () => {
    const plan = mkPlan({
      successCriteria: [{ id: "SC1", description: "empty coverage" }],
      phases: [{ number: 1, status: "completed" }],
      coverageMatrix: { SC1: [] },
    });
    expect(deriveCriteriaChecklist(plan)[0].verified).toBe(false);
  });

  it("does not count skipped phases as completed", () => {
    const plan = mkPlan({
      successCriteria: [{ id: "SC1", description: "x" }],
      phases: [{ number: 1, status: "skipped" }],
      coverageMatrix: { SC1: [1] },
    });
    expect(deriveCriteriaChecklist(plan)[0].verified).toBe(false);
  });

  it("does not verify when a covering phase number is missing from phases", () => {
    const plan = mkPlan({
      successCriteria: [{ id: "SC1", description: "x" }],
      phases: [{ number: 1, status: "completed" }],
      coverageMatrix: { SC1: [1, 2] },
    });
    expect(deriveCriteriaChecklist(plan)[0].verified).toBe(false);
  });
});

describe("criteriaChecklistProgress", () => {
  it("counts verified vs total", () => {
    const plan = mkPlan({
      successCriteria: [
        { id: "SC1", description: "a" },
        { id: "SC2", description: "b" },
        { id: "SC3", description: "c" },
      ],
      phases: [
        { number: 1, status: "completed" },
        { number: 2, status: "completed" },
        { number: 3, status: "pending" },
      ],
      coverageMatrix: { SC1: [1], SC2: [2], SC3: [3] },
    });
    expect(criteriaChecklistProgress(plan)).toEqual({ verified: 2, total: 3 });
  });

  it("returns 0/0 for null", () => {
    expect(criteriaChecklistProgress(null)).toEqual({ verified: 0, total: 0 });
  });
});

// ---------------------------------------------------------------------------
// #314: executable criteria. Evidence, not phase completion, decides kind'd
// criteria; legacy criteria keep the phase rule above.
// ---------------------------------------------------------------------------

describe("deriveCriteriaChecklist with evidence (#314)", () => {
  const CHECK = { command: "pnpm vitest run widget", expect: "passed" };
  const NOW = Date.parse("2026-12-15T12:00:00Z");
  const plan = mkPlan({
    successCriteria: [
      // auto, passing evidence newer than red
      {
        id: "SC1", description: "a", kind: "auto", check: CHECK,
        redEvidence: { method: "check", passed: false, ts: "2026-12-15T10:00:00Z", tail: "1 failed" },
        evidence: { method: "check", passed: true, ts: "2026-12-15T11:55:00Z", exitCode: 0, tail: "1 passed" },
      },
      // auto, covering phase completed, but the check failed
      {
        id: "SC2", description: "b", kind: "auto", check: CHECK,
        evidence: { method: "check", passed: false, ts: "2026-12-15T11:00:00Z", exitCode: 1, tail: "boom" },
      },
      // manual, confirmed, phase still pending
      { id: "SC3", description: "c", kind: "manual", evidence: { method: "manual", passed: true, ts: "2026-12-14T12:00:00Z", by: "eric" } },
      // legacy: phase rule, unchanged
      { id: "SC4", description: "d" },
      // auto, never run
      { id: "SC5", description: "e", kind: "auto", check: CHECK },
      // auto, passing evidence OLDER than red (stale)
      {
        id: "SC6", description: "f", kind: "auto", check: CHECK,
        redEvidence: { method: "check", passed: false, ts: "2026-12-15T11:00:00Z" },
        evidence: { method: "check", passed: true, ts: "2026-12-15T10:00:00Z" },
      },
      // manual, not confirmed
      { id: "SC7", description: "g", kind: "manual" },
    ],
    phases: [
      { number: 1, status: "completed" },
      { number: 2, status: "pending" },
    ],
    coverageMatrix: { SC1: [2], SC2: [1], SC3: [2], SC4: [1], SC5: [1], SC6: [1], SC7: [1] },
  });
  const rows = deriveCriteriaChecklist(plan);
  const byId = Object.fromEntries(rows.map((r) => [r.id, r]));

  it("verifies only from evidence for kind'd criteria; legacy keeps the phase rule", () => {
    expect(rows.filter((r) => r.verified).map((r) => r.id)).toEqual(["SC1", "SC3", "SC4"]);
    expect(byId.SC1.source).toBe("evidence");
    expect(byId.SC4.source).toBe("phases");
    expect(byId.SC4.kind).toBe("legacy");
    expect(criteriaChecklistProgress(plan)).toEqual({ verified: 3, total: 7 });
  });

  it("summarizes each row's evidence for the chip", () => {
    expect(evidenceSummary(byId.SC1, NOW)).toBe("passed 5m ago");
    expect(evidenceSummary(byId.SC2, NOW)).toBe("failed 1h ago (exit 1)");
    expect(evidenceSummary(byId.SC3, NOW)).toBe("confirmed by eric 1d ago");
    expect(evidenceSummary(byId.SC4, NOW)).toBeNull();
    expect(evidenceSummary(byId.SC5, NOW)).toBe("check not run");
    expect(evidenceSummary(byId.SC6, NOW)).toBe("passed 2h ago, but stale");
    expect(evidenceSummary(byId.SC7, NOW)).toBe("needs manual check");
  });

  it("a legacy criterion with a manual mark is verified by it even when its phases are pending", () => {
    const rows2 = deriveCriteriaChecklist(
      mkPlan({
        successCriteria: [{ id: "SC1", description: "x", evidence: { method: "manual", passed: true, ts: "2026-12-14T00:00:00Z", by: "u" } }],
        phases: [{ number: 1, status: "pending" }],
        coverageMatrix: { SC1: [1] },
      }),
    );
    expect(rows2[0].verified).toBe(true);
    expect(rows2[0].source).toBe("evidence");
  });

  it("evidenceProves mirrors the shared rule", () => {
    expect(evidenceProves({ id: "SC1", description: "", kind: "auto", check: CHECK, evidence: { method: "manual", passed: true, ts: "2026-12-14T00:00:00Z" } })).toBe(false);
    expect(evidenceProves({ id: "SC1", description: "", kind: "auto", check: CHECK, evidence: { method: "check", passed: true, ts: "2026-12-14T00:00:00Z", command: "other" } })).toBe(false);
    expect(evidenceProves({ id: "SC1", description: "", kind: "auto", check: CHECK, evidence: { method: "check", passed: true, ts: "2026-12-14T00:00:00Z", command: CHECK.command } })).toBe(true);
  });
});

describe("abandoned criteria (plan.mjs abandon)", () => {
  const passing = { method: "check", passed: true, ts: "2026-12-15T10:00:00.000Z", command: "node --test x.mjs" };
  const plan = mkPlan({
    successCriteria: [
      {
        id: "SC1",
        description: "Works on Windows",
        kind: "auto",
        check: { command: "node --test x.mjs", expect: "/# fail 0/" },
        evidence: passing,
        abandoned: { reason: "no Windows runner yet", by: "eric", at: "2026-12-15T11:00:00.000Z" },
      },
      { id: "SC2", description: "Docs", kind: "manual", abandoned: { reason: "   " } },
    ],
    phases: [{ number: 1, status: "completed" }],
    coverageMatrix: { SC1: [1], SC2: [1] },
  });

  it("is never verified, even with passing evidence", () => {
    const [sc1] = deriveCriteriaChecklist(plan);
    expect(sc1.verified).toBe(false);
    expect(sc1.abandoned?.reason).toBe("no Windows runner yet");
    expect(criteriaChecklistProgress(plan)).toEqual({ verified: 0, total: 2 });
  });

  it("shows the reason and who decided it", () => {
    const [sc1] = deriveCriteriaChecklist(plan);
    expect(evidenceSummary(sc1)).toBe("abandoned by eric: no Windows runner yet");
  });

  it("ignores a blank reason (same rule as isAbandoned in state.mjs)", () => {
    const [, sc2] = deriveCriteriaChecklist(plan);
    expect(sc2.abandoned).toBeNull();
  });
});

describe("evidence wording", () => {
  const now = Date.parse("2026-12-15T12:00:00Z");
  const row = (criterion: object) =>
    deriveCriteriaChecklist(mkPlan({ successCriteria: [{ id: "SC1", description: "x", ...criterion }] }))[0];
  const ev = { method: "check", passed: false, ts: "2026-12-15T11:59:30Z" };

  it.each([
    ["a fresh failure with an exit code", { kind: "auto", evidence: { ...ev, exitCode: 2 } }, "failed just now (exit 2)"],
    ["exit 0 with the wrong output", { kind: "auto", evidence: { ...ev, exitCode: 0 } }, "failed just now (output did not match)"],
    ["no exit code recorded", { kind: "auto", evidence: ev }, "failed just now (output did not match)"],
    ["a timeout", { kind: "auto", evidence: { ...ev, timedOut: true } }, "failed just now (timed out)"],
    ["only a red run", { kind: "auto", redEvidence: ev }, "failing (red), not re-run"],
    ["an unsigned confirmation", { kind: "manual", evidence: { ...ev, method: "manual", passed: true } }, "confirmed just now"],
    ["an unsigned abandonment", { kind: "auto", abandoned: { reason: "no runner" } }, "abandoned: no runner"],
    ["an unreadable date", { kind: "auto", evidence: { ...ev, ts: "soon", timedOut: true } }, "failed soon (timed out)"],
  ])("%s", (_name, criterion, text) => {
    expect(evidenceSummary(row(criterion), now)).toBe(text);
  });
});
