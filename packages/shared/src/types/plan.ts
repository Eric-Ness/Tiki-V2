/**
 * Tiki Plan Types
 * Matches: schemas/plan.schema.json
 */

import type { Timestamp, PhaseStatus } from './state.js';

/** Category of success criterion */
export type CriteriaCategory =
  | 'functional'
  | 'testing'
  | 'performance'
  | 'security'
  | 'documentation'
  | 'other';

/** Success criterion ID pattern: SC1, SC2, etc. */
export type CriterionId = `SC${number}`;

/**
 * How a criterion is proven (#314). auto: by running its check. manual: by a
 * human mark (`plan.mjs verify-manual`). A criterion without `kind` predates
 * #314 and is treated as manual.
 */
export type CriterionKind =
  | 'auto'
  | 'manual';

/** Executable check for an auto criterion */
export interface CriterionCheck {
  /** Shell command, run from the repository root (plan-authored) */
  command: string;
  /** A /regex/flags literal, or else a plain substring, matched against stdout+stderr */
  expect: string;
  /** Per-check timeout (default workflow.verification.checkTimeoutSeconds, 120) */
  timeoutSeconds?: number;
}

/** Stored proof for a criterion: a check run or a manual mark */
export interface CriterionEvidence {
  method: 'check' | 'manual';
  /** check: exit 0 and expect matched; manual: confirmed */
  passed: boolean;
  /** When the evidence was recorded */
  ts: Timestamp;
  /** The command that ran */
  command?: string;
  exitCode?: number;
  matched?: boolean;
  timedOut?: boolean;
  durationMs?: number;
  /** `sha256:<hex>` of the combined output */
  outputHash?: string;
  /** Last lines of the combined output */
  tail?: string;
  /** git HEAD when the check ran */
  commit?: string;
  /** manual: who confirmed it */
  by?: string;
  /** manual: what was checked */
  note?: string;
}

/** A single success criterion that must be met */
export interface SuccessCriterion {
  /** Unique identifier (e.g., 'SC1', 'SC2') */
  id: CriterionId;
  /** Category of this criterion */
  category?: CriteriaCategory;
  /** What needs to be true */
  description: string;
  /** Whether this criterion has been verified as met (set only from evidence, #314) */
  verified?: boolean;
  /** When this criterion was verified */
  verifiedAt?: Timestamp;
  /** auto | manual; absent = legacy (treated as manual) */
  kind?: CriterionKind;
  /** Executable check (required for auto criteria) */
  check?: CriterionCheck;
  /** Latest proof: a `verify-criteria --run` result or a manual mark */
  evidence?: CriterionEvidence;
  /** The check run by `plan.mjs red-check` before implementation */
  redEvidence?: CriterionEvidence;
  /** Set by `plan.mjs abandon`: cannot be met in this issue; a handoff, never verified */
  abandoned?: CriterionAbandonment;
}

/** One required outcome from the issue and how the plan covers it */
export interface PlanRequirement {
  /** R1, R2, ... */
  id: string;
  /** The requirement, paraphrased from the issue */
  text: string;
  /** Success criteria that prove it */
  criteria?: CriterionId[];
  /** Why this issue does not cover it (becomes a follow-up) */
  outOfScope?: string;
}

/** The user's decision that a criterion cannot be met in this issue */
export interface CriterionAbandonment {
  reason: string;
  by: string;
  at: Timestamp;
}

/** One explicit unlock of a locked test file (`plan.mjs unlock`) */
export interface UnlockRecord {
  file: string;
  reason: string;
  at: Timestamp;
}

/** Error details for a failed phase */
export interface PhaseError {
  message: string;
  timestamp: Timestamp;
}

/** A single execution phase */
export interface Phase {
  /** Phase number (1-indexed, matches execution order) */
  number: number;
  /** Short title describing the phase */
  title: string;
  /** Current status */
  status: PhaseStatus;
  /** Detailed instructions for this phase */
  content: string;
  /** How to verify this phase was completed correctly */
  verification?: string[];
  /** Success criteria IDs this phase addresses */
  addressesCriteria?: CriterionId[];
  /** Files expected to be created or modified */
  files?: string[];
  /** Phase numbers that must complete before this one (for future parallel execution) */
  dependencies?: number[];
  /** When execution of this phase started */
  startedAt?: Timestamp;
  /** When this phase completed */
  completedAt?: Timestamp;
  /** Summary of what was accomplished (filled after completion) */
  summary?: string;
  /** Error details if phase failed */
  error?: PhaseError;
  /** The "phase 0" convention: this phase only writes failing checks; its files get locked */
  testFirst?: boolean;
}

/** GitHub issue metadata for a plan */
export interface PlanIssue {
  /** GitHub issue number */
  number: number;
  /** Issue title */
  title: string;
  /** Full GitHub issue URL */
  url?: string;
  /** Issue labels */
  labels?: string[];
  /** Associated milestone name */
  milestone?: string;
}

/** Maps success criteria IDs to the phases that address them */
export interface CoverageMatrix {
  [criterionId: CriterionId]: number[];
}

/**
 * Plan for executing a GitHub issue
 * Stored in: .tiki/plans/issue-{number}.json
 */
export interface TikiPlan {
  /** Schema version for migrations */
  schemaVersion: 1;
  /** GitHub issue metadata */
  issue: PlanIssue;
  /** When this plan was created */
  createdAt: Timestamp;
  /** When this plan was last modified */
  updatedAt?: Timestamp;
  /** What needs to be true for this issue to be considered complete */
  successCriteria?: SuccessCriterion[];
  /** Ordered list of execution phases */
  phases: Phase[];
  /** Maps success criteria IDs to the phases that address them */
  coverageMatrix?: CoverageMatrix;
  /**
   * True once AUDIT passed for this plan. The on-disk artifact the state
   * reconciler uses to distinguish AUDIT from PLAN (audit emits no other
   * durable signal). Written by /tiki:audit on PASS.
   */
  audited?: boolean;
  /** When AUDIT last passed for this plan */
  auditedAt?: Timestamp;
  /** Research documents referenced during planning */
  research?: string[];
  /** Additional planning notes or context */
  notes?: string;
  /** Test files locked against Edit/Write while the issue is at EXECUTE (#314) */
  lockedFiles?: string[];
  /** Every required outcome in the issue, mapped to criteria or out of scope (REVIEW) */
  requirements?: PlanRequirement[];
  /** Audit trail of unlocked test files */
  unlocks?: UnlockRecord[];
  /** Warnings from the last red-check run */
  tddWarnings?: string[];
}

// =============================================================================
// Helper Functions
// =============================================================================

/** Create a success criterion ID */
export function criterionId(num: number): CriterionId {
  return `SC${num}` as CriterionId;
}

/** Create an empty plan for an issue */
export function createEmptyPlan(issueNumber: number, title: string): TikiPlan {
  const now = new Date().toISOString();
  return {
    schemaVersion: 1,
    issue: {
      number: issueNumber,
      title,
    },
    createdAt: now,
    phases: [],
  };
}

/** Create a new phase */
export function createPhase(
  number: number,
  title: string,
  content: string
): Phase {
  return {
    number,
    title,
    status: 'pending',
    content,
  };
}

/** Create a new success criterion */
export function createCriterion(
  num: number,
  description: string,
  category?: CriteriaCategory
): SuccessCriterion {
  return {
    id: criterionId(num),
    description,
    category,
  };
}

/** Get all incomplete phases */
export function getIncompletePhases(plan: TikiPlan): Phase[] {
  return plan.phases.filter(
    (p) => p.status !== 'completed' && p.status !== 'skipped'
  );
}

/** Get the next pending phase */
export function getNextPhase(plan: TikiPlan): Phase | undefined {
  return plan.phases.find((p) => p.status === 'pending');
}

/** Check if all phases are complete */
export function isPlanComplete(plan: TikiPlan): boolean {
  return plan.phases.every(
    (p) => p.status === 'completed' || p.status === 'skipped'
  );
}

/** Get unverified success criteria */
export function getUnverifiedCriteria(plan: TikiPlan): SuccessCriterion[] {
  return (plan.successCriteria ?? []).filter((c) => !c.verified);
}

/** Build a coverage matrix from phases */
export function buildCoverageMatrix(phases: Phase[]): CoverageMatrix {
  const matrix: CoverageMatrix = {};
  for (const phase of phases) {
    for (const criterionId of phase.addressesCriteria ?? []) {
      if (!matrix[criterionId]) {
        matrix[criterionId] = [];
      }
      matrix[criterionId].push(phase.number);
    }
  }
  return matrix;
}

/** Get plan file path for an issue */
export function getPlanPath(issueNumber: number): string {
  return `.tiki/plans/issue-${issueNumber}.json`;
}

/** 'auto' | 'manual' | 'legacy' (no kind: a pre-#314 criterion, treated as manual). */
export function criterionKind(criterion: SuccessCriterion): CriterionKind | 'legacy' {
  if (criterion.kind === 'auto' || criterion.kind === 'manual') return criterion.kind;
  return 'legacy';
}

/**
 * Does this criterion's stored evidence prove it? (#314) Auto: a passing
 * `check` run of the current command that is newer than any red evidence.
 * Manual and legacy: an explicit manual mark. Mirrors `evidenceProves` in
 * packages/framework/scripts/state.mjs.
 */
export function evidenceProves(criterion: SuccessCriterion): boolean {
  const ev = criterion.evidence;
  if (!ev || ev.passed !== true) return false;
  if (criterionKind(criterion) === 'auto') {
    if (ev.method !== 'check') return false;
    if (criterion.check && typeof ev.command === 'string' && ev.command !== criterion.check.command) {
      return false;
    }
    const red = criterion.redEvidence;
    if (red && !(Date.parse(ev.ts) > Date.parse(red.ts))) return false;
    return true;
  }
  return ev.method === 'manual';
}

/**
 * Derive the verification state of each success criterion from STORED
 * EVIDENCE (#314). This is the rule `plan.mjs verify-criteria` applies.
 *
 * Pure: does not mutate the input plan. A criterion is `verified: true` (with
 * `verifiedAt` = the evidence timestamp) iff `evidenceProves` holds; phase
 * completion no longer verifies anything. Every other criterion gets
 * `verified: false` and no `verifiedAt`.
 */
export function deriveCriteriaVerification(plan: TikiPlan): SuccessCriterion[] {
  const criteria = plan.successCriteria ?? [];
  return criteria.map((criterion) => {
    if (evidenceProves(criterion) && criterion.evidence) {
      return { ...criterion, verified: true, verifiedAt: criterion.evidence.ts };
    }
    const { verified: _verified, verifiedAt: _verifiedAt, ...rest } = criterion;
    return { ...rest, verified: false };
  });
}

/** Count how many success criteria are verified (by stored evidence). */
export function criteriaProgress(plan: TikiPlan): {
  verified: number;
  total: number;
} {
  const derived = deriveCriteriaVerification(plan);
  return {
    verified: derived.filter((c) => c.verified).length,
    total: derived.length,
  };
}
