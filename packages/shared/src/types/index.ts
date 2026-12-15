/**
 * Tiki Shared Types
 * Re-exports all types from the shared package
 */

// State types
export type {
  WorkStatus,
  PhaseStatus,
  PipelineStep,
  PipelineStepRecord,
  Timestamp,
  IssueInfo,
  PhaseProgress,
  ParallelExecution,
  WorkError,
  IssueWork,
  ReleaseInfo,
  ReleaseWork,
  Work,
  CompletedIssueRecord,
  CompletedReleaseRecord,
  WorkHistory,
  WorkId,
  ActiveWork,
  TikiState,
} from './state.js';

export {
  issueWorkId,
  releaseWorkId,
  parseWorkId,
  isIssueWork,
  isReleaseWork,
  createEmptyState,
  createIssueWork,
  createReleaseWork,
} from './state.js';

// Plan types
export type {
  CriteriaCategory,
  CriterionId,
  SuccessCriterion,
  CriterionKind,
  CriterionCheck,
  CriterionEvidence,
  CriterionAbandonment,
  PlanRequirement,
  UnlockRecord,
  PhaseError,
  Phase,
  PlanIssue,
  CoverageMatrix,
  TikiPlan,
} from './plan.js';

export {
  criterionId,
  createEmptyPlan,
  createPhase,
  createCriterion,
  getIncompletePhases,
  getNextPhase,
  isPlanComplete,
  getUnverifiedCriteria,
  buildCoverageMatrix,
  getPlanPath,
  criterionKind,
  evidenceProves,
  deriveCriteriaVerification,
  criteriaProgress,
} from './plan.js';

// Config types
export type {
  AutoHealCategory,
  TestsConfig,
  AutoHealConfig,
  ParallelConfig,
  TddMode,
  VerificationConfig,
  WorkflowConfig,
  ChangelogConfig,
  TikiConfig,
} from './config.js';

export { CONFIG_DEFAULTS } from './config.js';

// Transition table & helpers
export * from './transitions.js';
