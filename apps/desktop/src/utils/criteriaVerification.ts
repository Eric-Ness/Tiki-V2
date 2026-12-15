/**
 * Live success-criteria verification for the checklist UI.
 *
 * Since #314 a criterion is proven by stored EVIDENCE, not by its phases
 * finishing. This is a local mirror of `evidenceProves` in `@tiki/shared`
 * (packages/shared/src/types/plan.ts) and `state.mjs`: the desktop app keeps
 * local type mirrors rather than importing `@tiki/shared` at runtime.
 *
 * Per row:
 *  - kind "auto": verified iff its latest check run passed, ran the current
 *    command, and is newer than its red (pre-implementation) run.
 *  - kind "manual": verified iff someone confirmed it (`plan.mjs verify-manual`).
 *  - legacy (no kind, pre-#314 plans): a manual mark if there is one, else the
 *    old rule, unchanged: verified iff it has at least one covering phase in
 *    the coverage matrix AND every covering phase has status === "completed".
 */

export interface ChecklistPhase {
  number: number;
  status: string;
}

/** Stored proof for a criterion (plan.schema.json $defs.criterionEvidence). */
export interface ChecklistEvidence {
  method?: string;
  passed: boolean;
  ts: string;
  command?: string;
  exitCode?: number;
  matched?: boolean;
  timedOut?: boolean;
  tail?: string;
  by?: string;
  note?: string;
}

export interface ChecklistCriterion {
  id: string;
  description: string;
  kind?: string | null;
  check?: { command: string; expect?: string } | null;
  evidence?: ChecklistEvidence | null;
  redEvidence?: ChecklistEvidence | null;
  /** Set by `plan.mjs abandon`: a handoff, never verified. */
  abandoned?: ChecklistAbandonment | null;
}

export interface ChecklistAbandonment {
  reason: string;
  by?: string;
  at?: string;
}

export interface ChecklistPlanLike {
  successCriteria: ChecklistCriterion[];
  phases: ChecklistPhase[];
  coverageMatrix: Record<string, number[]>;
}

export type CriterionKindLabel = "auto" | "manual" | "legacy";

export interface CriterionVerification {
  id: string;
  description: string;
  /** Phase numbers that cover this criterion (from the coverage matrix). */
  coveringPhases: number[];
  /** True iff the criterion is proven (see the module comment). */
  verified: boolean;
  /** "auto" | "manual" | "legacy" (no kind). */
  kind: CriterionKindLabel;
  /** Where `verified` came from: stored evidence, or (legacy only) phase completion. */
  source: "evidence" | "phases";
  /** Latest evidence (check run or manual mark), if any. */
  evidence: ChecklistEvidence | null;
  /** The red (pre-implementation) check run, if any. */
  redEvidence: ChecklistEvidence | null;
  /** The auto criterion's check command, if any. */
  command: string | null;
  /** The user's decision that this criterion cannot be met in this issue. */
  abandoned: ChecklistAbandonment | null;
}

export function criterionKindLabel(kind: string | null | undefined): CriterionKindLabel {
  return kind === "auto" || kind === "manual" ? kind : "legacy";
}

/** Mirror of `evidenceProves` (@tiki/shared, state.mjs). */
export function evidenceProves(criterion: ChecklistCriterion): boolean {
  const ev = criterion.evidence;
  if (!ev || ev.passed !== true) return false;
  if (criterionKindLabel(criterion.kind) === "auto") {
    if (ev.method !== "check") return false;
    if (criterion.check && typeof ev.command === "string" && ev.command !== criterion.check.command) {
      return false;
    }
    const red = criterion.redEvidence;
    if (red && !(Date.parse(ev.ts) > Date.parse(red.ts))) return false;
    return true;
  }
  return ev.method === "manual";
}

/**
 * Pure: derive the verification state of each success criterion. Does not
 * mutate the input plan.
 */
export function deriveCriteriaChecklist(
  plan: ChecklistPlanLike | null,
): CriterionVerification[] {
  if (!plan) return [];

  const statusByNumber = new Map<number, string>();
  for (const phase of plan.phases) {
    statusByNumber.set(phase.number, phase.status);
  }

  return plan.successCriteria.map((criterion) => {
    const coveringPhases = plan.coverageMatrix[criterion.id] ?? [];
    const kind = criterionKindLabel(criterion.kind);
    const evidence = criterion.evidence ?? null;
    const useEvidence = kind !== "legacy" || evidence !== null;
    const abandoned =
      criterion.abandoned && typeof criterion.abandoned.reason === "string" && criterion.abandoned.reason.trim() !== ""
        ? criterion.abandoned
        : null;
    const verified = abandoned
      ? false
      : useEvidence
      ? evidenceProves(criterion)
      : coveringPhases.length > 0 &&
        coveringPhases.every((phaseNumber) => statusByNumber.get(phaseNumber) === "completed");

    return {
      id: criterion.id,
      description: criterion.description,
      coveringPhases,
      verified,
      kind,
      source: useEvidence ? "evidence" : "phases",
      evidence,
      redEvidence: criterion.redEvidence ?? null,
      command: criterion.check?.command ?? null,
      abandoned,
    };
  });
}

/** Count verified vs total success criteria. */
export function criteriaChecklistProgress(plan: ChecklistPlanLike | null): {
  verified: number;
  total: number;
} {
  const rows = deriveCriteriaChecklist(plan);
  return {
    verified: rows.filter((r) => r.verified).length,
    total: rows.length,
  };
}

/** "just now" / "5m ago" / "3h ago" / "2d ago", or the date beyond 30 days. */
export function formatEvidenceAge(ts: string, now: number = Date.now()): string {
  const t = Date.parse(ts);
  if (Number.isNaN(t)) return ts;
  const s = Math.max(0, Math.round((now - t) / 1000));
  if (s < 60) return "just now";
  const m = Math.round(s / 60);
  if (m < 60) return `${m}m ago`;
  const h = Math.round(m / 60);
  if (h < 24) return `${h}h ago`;
  const d = Math.round(h / 24);
  if (d <= 30) return `${d}d ago`;
  return ts.slice(0, 10);
}

/**
 * One short status line for a row's evidence chip, or null when the row has
 * nothing to show beyond the old checklist (a legacy criterion with no mark).
 */
export function evidenceSummary(row: CriterionVerification, now: number = Date.now()): string | null {
  if (row.abandoned) {
    return `abandoned${row.abandoned.by ? ` by ${row.abandoned.by}` : ""}: ${row.abandoned.reason}`;
  }
  const ev = row.evidence;
  if (row.kind === "auto") {
    if (!ev) return row.redEvidence ? "failing (red), not re-run" : "check not run";
    const when = formatEvidenceAge(ev.ts, now);
    if (ev.passed && !row.verified) return `passed ${when}, but stale`;
    if (ev.passed) return `passed ${when}`;
    if (ev.timedOut) return `failed ${when} (timed out)`;
    const why = ev.exitCode !== undefined && ev.exitCode !== 0 ? `exit ${ev.exitCode}` : "output did not match";
    return `failed ${when} (${why})`;
  }
  if (ev && ev.method === "manual" && ev.passed) {
    return `confirmed${ev.by ? ` by ${ev.by}` : ""} ${formatEvidenceAge(ev.ts, now)}`;
  }
  return row.kind === "manual" ? "needs manual check" : null;
}

/** A plan success criterion as the IPC delivers it (any #314 field may be absent). */
export type PlanCriterionLike = ChecklistCriterion & { category?: string };
