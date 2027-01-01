import { describe, it, expect, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";

vi.mock("../detail/SuccessCriteriaChecklist.css", () => ({}));

import { SuccessCriteriaChecklist, EvidenceChip } from "../detail/SuccessCriteriaChecklist";
import type { EditorPlan } from "../detail/PlanEditor";
import { deriveCriteriaChecklist } from "../../utils/criteriaVerification";

/**
 * #314: the criteria checklist shows each criterion's evidence, and a legacy
 * plan (no `kind`, no evidence) renders exactly as before (no chips).
 */

function mkPlan(overrides: Partial<EditorPlan> = {}): EditorPlan {
  return {
    schemaVersion: 1,
    issue: { number: 1, title: "X" },
    createdAt: "2026-12-01T00:00:00Z",
    successCriteria: [],
    phases: [
      { number: 1, title: "P1", status: "completed", content: "", verification: [], files: [], addressesCriteria: [], dependencies: [] },
      { number: 2, title: "P2", status: "pending", content: "", verification: [], files: [], addressesCriteria: [], dependencies: [] },
    ],
    coverageMatrix: {},
    ...overrides,
  };
}

describe("SuccessCriteriaChecklist evidence (#314)", () => {
  it("renders a chip with the command, status and output tail for an auto criterion", () => {
    const html = renderToStaticMarkup(
      <SuccessCriteriaChecklist
        plan={mkPlan({
          successCriteria: [
            {
              id: "SC1",
              description: "widget tests pass",
              category: "testing",
              kind: "auto",
              check: { command: "pnpm vitest run widget", expect: "passed" },
              evidence: { method: "check", passed: false, ts: "2026-12-01T00:00:00Z", exitCode: 1, tail: "Tests 1 failed" },
            },
            {
              id: "SC2",
              description: "looks right",
              category: "other",
              kind: "manual",
              evidence: { method: "manual", passed: true, ts: "2026-12-01T00:00:00Z", by: "eric", note: "sidebar" },
            },
          ],
          coverageMatrix: { SC1: [1], SC2: [2] },
        })}
      />,
    );
    expect(html).toContain('data-testid="evidence-SC1"');
    expect(html).toContain("criteria-checklist__evidence-chip--failed");
    expect(html).toMatch(/failed .* \(exit 1\)/);
    expect(html).toContain("$ pnpm vitest run widget");
    expect(html).toContain("<pre>Tests 1 failed</pre>");
    // SC1's phase is completed, but its check failed: not verified.
    expect(html).toContain("1/2 verified");
    expect(html).toContain('data-testid="evidence-SC2"');
    expect(html).toContain("criteria-checklist__evidence-chip--passed");
    expect(html).toMatch(/confirmed by eric/);
  });

  it("a legacy plan renders no evidence chips and keeps the phase rule", () => {
    const html = renderToStaticMarkup(
      <SuccessCriteriaChecklist
        plan={mkPlan({
          successCriteria: [
            { id: "SC1", description: "a", category: "functional" },
            { id: "SC2", description: "b", category: "functional" },
          ],
          coverageMatrix: { SC1: [1], SC2: [2] },
        })}
      />,
    );
    expect(html).not.toContain("criteria-checklist__evidence");
    expect(html).toContain("1/2 verified");
    expect(html).toContain("Phase 1");
  });

  it("names every covering phase, marks an abandoned criterion, and shows nothing without criteria", () => {
    const html = renderToStaticMarkup(
      <SuccessCriteriaChecklist
        plan={mkPlan({
          successCriteria: [{ id: "SC1", description: "a", category: "x", abandoned: { reason: "not worth it", by: "eric" } }],
          coverageMatrix: { SC1: [1, 2] },
        })}
      />,
    );
    expect(html).toContain("Phases 1, 2");
    expect(html).toContain("criteria-checklist__evidence-chip--abandoned");
    expect(renderToStaticMarkup(<SuccessCriteriaChecklist plan={null} />)).toBe("");
  });

  it("EvidenceChip shows 'check not run' for an auto criterion without evidence", () => {
    const [row] = deriveCriteriaChecklist({
      successCriteria: [{ id: "SC1", description: "a", kind: "auto", check: { command: "true", expect: "x" } }],
      phases: [{ number: 1, status: "completed" }],
      coverageMatrix: { SC1: [1] },
    });
    const html = renderToStaticMarkup(<EvidenceChip row={row} />);
    expect(html).toContain("check not run");
    expect(html).toContain("criteria-checklist__evidence-chip--pending");
    expect(row.verified).toBe(false);
  });
});
