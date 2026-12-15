/**
 * Build the PlanEditor's draft from a plan read by `get_plan`.
 *
 * The editor saves its draft back with `save_plan`, which writes the JSON as
 * is. So the draft must carry EVERY field of the plan file, not just the ones
 * the editor edits: a hand-picked object silently dropped `audited`,
 * `lockedFiles`, `unlocks`, `notes`, `requirements`, ... on every desktop save
 * (an unaudited plan to the reconciler, and the test lock switched off). The
 * known fields are normalized; everything else is spread through.
 */

export interface RawPlanPhase {
  number: number;
  title: string;
  status: string;
  startedAt?: string | null;
  completedAt?: string | null;
  summary?: string | null;
  content?: string | null;
  verification?: string[] | null;
  files?: string[] | null;
  addressesCriteria?: string[] | null;
  dependencies?: number[] | null;
}

export interface RawPlanCriterion {
  id: string;
  description: string;
  category?: string;
}

/** Generic over the caller's criterion/phase types, so their other fields flow through typed. */
export interface RawPlan<C extends RawPlanCriterion = RawPlanCriterion, P extends RawPlanPhase = RawPlanPhase> {
  phases: P[];
  schemaVersion?: number;
  issue?: { number: number; title?: string; url?: string };
  createdAt?: string;
  successCriteria?: C[];
  coverageMatrix?: Record<string, number[]>;
  [extra: string]: unknown;
}

export interface EditorDraftPlan<C extends RawPlanCriterion = RawPlanCriterion, P extends RawPlanPhase = RawPlanPhase> {
  schemaVersion: number;
  issue: { number: number; title?: string; url?: string };
  createdAt: string;
  successCriteria: Array<C & { category: string }>;
  phases: Array<
    P & {
      content: string;
      verification: string[];
      files: string[];
      addressesCriteria: string[];
      dependencies: number[];
    }
  >;
  coverageMatrix: Record<string, number[]>;
  [extra: string]: unknown;
}

export function toEditorPlan<C extends RawPlanCriterion, P extends RawPlanPhase>(
  plan: RawPlan<C, P>,
  fallbackIssue: { number: number; title?: string },
  now: () => string = () => new Date().toISOString(),
): EditorDraftPlan<C, P> {
  return {
    ...plan,
    schemaVersion: plan.schemaVersion ?? 1,
    issue: plan.issue ?? { number: fallbackIssue.number, title: fallbackIssue.title },
    createdAt: plan.createdAt ?? now(),
    successCriteria: (plan.successCriteria ?? []).map((sc) => ({
      ...sc,
      category: sc.category ?? "",
    })),
    phases: plan.phases.map((p) => ({
      ...p,
      content: p.content ?? p.summary ?? "",
      verification: p.verification ?? [],
      files: p.files ?? [],
      addressesCriteria: p.addressesCriteria ?? [],
      dependencies: p.dependencies ?? [],
    })),
    coverageMatrix: plan.coverageMatrix ?? {},
  };
}
