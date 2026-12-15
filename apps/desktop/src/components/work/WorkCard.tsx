// The desktop consumes a TRIMMED/augmented shape of the canonical @tiki/shared
// work types (a smaller `issue`, an optional `lastActivity`, and a UI-only
// `auditPassed`). Rather than re-declaring them — which drifted before (#231) —
// these view models are DERIVED from shared via Pick/Omit, so a field rename or
// type change in shared becomes a compile error here (#237). Type-only imports
// → erased at build (no @tiki/shared at runtime).
import type {
  WorkStatus,
  PhaseStatus,
  PipelineStep,
  PipelineStepRecord,
  IssueWork,
  ReleaseWork,
  IssueInfo,
  PhaseProgress,
  ParallelExecution,
  ReleaseInfo,
} from "@tiki/shared";

// Re-export the canonical primitives/records so existing
// `import ... from "../work/WorkCard"` sites keep resolving.
export type { WorkStatus, PhaseStatus, PipelineStep, PipelineStepRecord, ReleaseInfo };

/** Phase progress — alias of the shared canonical shape. */
export type PhaseInfo = PhaseProgress;
/** Parallel-execution group tracking — alias of the shared canonical shape. */
export type ParallelExecutionInfo = ParallelExecution;

/**
 * Desktop view model: the shared IssueWork with a trimmed `issue` (the sidebar
 * only needs number/title/url), an optional `lastActivity`, and the UI-only
 * `auditPassed` flag. Everything else (status, pipelineStep, phase,
 * parallelExecution, parentRelease, …) tracks shared automatically.
 */
export type IssueContext = Omit<IssueWork, "issue" | "lastActivity"> & {
  issue: Pick<IssueInfo, "number" | "title" | "url">;
  lastActivity?: string;
  auditPassed?: boolean;
};

/** Desktop view model: the shared ReleaseWork with an optional `lastActivity`. */
export type ReleaseContext = Omit<ReleaseWork, "lastActivity"> & {
  lastActivity?: string;
};

export type WorkContext = IssueContext | ReleaseContext;
