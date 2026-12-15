import { useMemo } from "react";
import type { EditorPlan } from "./PlanEditor";
import {
  deriveCriteriaChecklist,
  evidenceSummary,
  type CriterionVerification,
} from "../../utils/criteriaVerification";
import "./SuccessCriteriaChecklist.css";

interface SuccessCriteriaChecklistProps {
  plan: EditorPlan | null;
}

/**
 * Live success-criteria checklist. Since #314 an `auto` criterion ticks off
 * only when its stored check evidence passes, and a `manual` one when someone
 * confirmed it; each row shows that evidence (passed/failed, when, and the
 * output tail on hover or expand). Legacy criteria (no `kind`) keep the old
 * rule: they tick off as the phases that cover them complete. Re-renders on
 * the plan watcher refresh: the parent re-reads the plan and passes a new
 * `plan` prop.
 */
export function SuccessCriteriaChecklist({ plan }: SuccessCriteriaChecklistProps) {
  const rows = useMemo<CriterionVerification[]>(
    () =>
      deriveCriteriaChecklist(
        plan
          ? {
              successCriteria: plan.successCriteria.map((sc) => ({
                id: sc.id,
                description: sc.description,
                kind: sc.kind,
                check: sc.check,
                evidence: sc.evidence,
                redEvidence: sc.redEvidence,
                abandoned: sc.abandoned,
              })),
              phases: plan.phases.map((p) => ({
                number: p.number,
                status: p.status,
              })),
              coverageMatrix: plan.coverageMatrix,
            }
          : null,
      ),
    [plan],
  );

  return <CriteriaChecklistView rows={rows} />;
}

/**
 * Presentational success-criteria checklist. Renders already-derived rows so
 * callers that cannot cheaply build a full {@link EditorPlan} (e.g. the
 * dependency-graph panel) can render the identical markup straight from
 * `deriveCriteriaChecklist` output.
 */
export function CriteriaChecklistView({
  rows,
}: {
  rows: CriterionVerification[];
}) {
  if (rows.length === 0) {
    return null;
  }

  const verifiedCount = rows.filter((r) => r.verified).length;

  return (
    <details className="criteria-checklist" open>
      <summary className="criteria-checklist__header">
        <span>Success criteria</span>
        <span className="criteria-checklist__count">
          {verifiedCount}/{rows.length} verified
        </span>
      </summary>
      <ul className="criteria-checklist__list">
        {rows.map((row) => (
          <li
            key={row.id}
            className={`criteria-checklist__item ${
              row.verified
                ? "criteria-checklist__item--verified"
                : "criteria-checklist__item--pending"
            }`}
          >
            <span
              className="criteria-checklist__check"
              aria-hidden="true"
              role="presentation"
            >
              {row.verified ? "☑" : "☐"}
            </span>
            <span className="criteria-checklist__id">{row.id}</span>
            <span className="criteria-checklist__desc">{row.description}</span>
            <EvidenceChip row={row} />
            {row.coveringPhases.length > 0 && (
              <span
                className="criteria-checklist__phases"
                title={`Covered by phase${
                  row.coveringPhases.length > 1 ? "s" : ""
                } ${row.coveringPhases.join(", ")}`}
              >
                {row.coveringPhases.length > 1 ? "Phases" : "Phase"}{" "}
                {row.coveringPhases.join(", ")}
              </span>
            )}
          </li>
        ))}
      </ul>
    </details>
  );
}

/**
 * The evidence for one row: a status chip whose tooltip holds the command and
 * output tail, plus an expandable copy of the tail. Renders nothing for a
 * legacy criterion without a manual mark (the old checklist row, unchanged).
 */
export function EvidenceChip({ row, now }: { row: CriterionVerification; now?: number }) {
  const summary = evidenceSummary(row, now);
  if (summary === null) return null;
  const ev = row.evidence;
  const state = row.abandoned
    ? "abandoned"
    : row.verified
    ? "passed"
    : ev && ev.passed === false
    ? "failed"
    : "pending";
  const tail = ev?.tail ?? (row.verified ? undefined : row.redEvidence?.tail);
  const titleParts = [
    row.command ? `$ ${row.command}` : null,
    ev?.ts ? `at ${ev.ts}` : null,
    ev?.note ?? null,
    tail ?? null,
  ].filter((p): p is string => typeof p === "string" && p !== "");
  return (
    <>
      <span
        className={`criteria-checklist__evidence-chip criteria-checklist__evidence-chip--${state}`}
        title={titleParts.join("\n")}
        data-testid={`evidence-${row.id}`}
      >
        {summary}
      </span>
      {tail && (
        <details className="criteria-checklist__evidence-tail">
          <summary>output</summary>
          <pre>{tail}</pre>
        </details>
      )}
    </>
  );
}
