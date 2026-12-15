/**
 * View models for every surface that shows a work item's status (#310).
 *
 * #222 promised one derivation everywhere; only the kanban and the detail panel
 * kept it. The Active Work sidebar and the issue list read raw `work.status` /
 * `work.phase`, the board dropped in-flight issues that GitHub had closed (the
 * fetched list is open-only) and completed-status entries missing from
 * history. This module is the one place those surfaces get their status from:
 *
 *   - deriveIssueDisplay      – deriveDisplayStatus fed from a raw activeWork
 *                               entry + a GitHub issue state string.
 *   - buildBoardColumns       – the kanban's column placement, including the
 *                               union of unfetched activeWork issues and
 *                               completed-status entries.
 *   - deriveWorkCardView      – the Active Work sidebar card.
 *   - deriveExecuteProgress   – EXECUTE "N/M" from the plan file (#246), the
 *                               same durable count the dependency graph uses.
 *
 * Pure functions, structural inputs, no React or Zustand (same rules as
 * deriveDisplayStatus.ts). Callers memoize the results; never pass these as a
 * store selector (the #210/#212 fresh-ref class).
 */

import {
  anomalyFix,
  deriveDisplayStatus,
  githubStateOf,
  toWorkLike,
  type AnomalyFix,
  type DisplayColumn,
  type DisplayStatus,
  type HistoryLike,
} from './deriveDisplayStatus';
import { derivePhaseProgressFromPlan, type PhaseLike } from '../components/dependencies/phaseProgress';
import {
  buildCompletedCards,
  collectCompletedIssueNumbers,
  collectHistoryOnlyIssueNumbers,
  collectInFlightIssueNumbers,
} from '../components/kanban/completedColumn';
import type { CompletedIssue, CompletedRelease, GitHubIssue } from '../stores';

// ---------------------------------------------------------------------------
// Structural inputs
// ---------------------------------------------------------------------------

/** The activeWork entry fields this module reads (issue or release). */
export interface ActiveWorkEntryLike {
  type?: string;
  status?: string;
  pipelineStep?: string;
  parentRelease?: string;
  createdAt?: string;
  lastActivity?: string;
  issue?: { number?: number; title?: string; url?: string };
  phase?: { current?: number; total?: number; status?: string } | null;
}

export type ActiveWorkLike = Readonly<Record<string, ActiveWorkEntryLike>>;

export interface BoardHistory {
  recentIssues: CompletedIssue[];
  recentReleases: CompletedRelease[];
}

/** Issue number of an issue-type activeWork entry, or null. */
export function issueNumberOfWork(key: string, work: ActiveWorkEntryLike | null | undefined): number | null {
  if (!work || work.type !== 'issue') return null;
  const num = work.issue?.number ?? Number(key.replace('issue:', ''));
  return Number.isFinite(num) ? num : null;
}

// ---------------------------------------------------------------------------
// One issue
// ---------------------------------------------------------------------------

export interface IssueDisplayInput {
  number: number;
  /** Raw activeWork entry, if any. */
  work?: ActiveWorkEntryLike | null;
  /** GitHub issue `state` as the IPC returns it ("OPEN"/"CLOSED"); null = unknown. */
  githubIssueState?: string | null;
  history?: HistoryLike | null;
  stale?: boolean;
}

/** deriveDisplayStatus fed from raw surface data. */
export function deriveIssueDisplay(input: IssueDisplayInput): DisplayStatus {
  return deriveDisplayStatus({
    number: input.number,
    work: toWorkLike(input.work),
    githubState: githubStateOf(input.githubIssueState),
    history: input.history ?? null,
    stale: input.stale ?? false,
  });
}

// ---------------------------------------------------------------------------
// Kanban board
// ---------------------------------------------------------------------------

export interface BoardCard {
  issue: GitHubIssue;
  display: DisplayStatus;
}

export type BoardColumns = Record<DisplayColumn, BoardCard[]>;

/** Placeholder card for an activeWork issue whose GitHub data has not loaded. */
function placeholderIssue(num: number, work: ActiveWorkEntryLike): GitHubIssue {
  const when = work.lastActivity ?? work.createdAt ?? '';
  return {
    number: num,
    title: work.issue?.title || `Issue #${num}`,
    // Not "OPEN"/"CLOSED": githubStateOf maps it to unknown, so the badge is
    // never guessed.
    state: 'UNKNOWN',
    body: '',
    labels: [],
    url: work.issue?.url || `#${num}`,
    createdAt: work.createdAt ?? when,
    updatedAt: when,
  };
}

/**
 * The fetched GitHub list plus every activeWork issue it does not contain
 * (#310). The fetched list is open-only and capped, so an issue that is
 * executing locally but closed on GitHub (or just past the cap) used to vanish
 * from the board. Missing issues come from `backfill` (fetched by number) or,
 * until that lands, a placeholder built from the activeWork entry.
 */
export function unionActiveWorkIssues(
  issues: readonly GitHubIssue[],
  activeWork: ActiveWorkLike | null | undefined,
  backfill?: Readonly<Record<number, GitHubIssue>> | null,
): GitHubIssue[] {
  const seen = new Set(issues.map((i) => i.number));
  const out = [...issues];
  if (!activeWork) return out;
  for (const [key, work] of Object.entries(activeWork)) {
    const num = issueNumberOfWork(key, work);
    if (num === null || seen.has(num)) continue;
    seen.add(num);
    out.push(backfill?.[num] ?? placeholderIssue(num, work));
  }
  return out;
}

/** activeWork issue numbers missing from the fetched list (what to backfill). */
export function missingActiveWorkIssueNumbers(
  issues: readonly { number: number }[],
  activeWork: ActiveWorkLike | null | undefined,
): number[] {
  if (!activeWork) return [];
  const have = new Set(issues.map((i) => i.number));
  const out: number[] = [];
  for (const [key, work] of Object.entries(activeWork)) {
    const num = issueNumberOfWork(key, work);
    if (num !== null && !have.has(num)) out.push(num);
  }
  return out.sort((a, b) => a - b);
}

export interface BoardInput {
  /** The fetched GitHub issue list. */
  issues: readonly GitHubIssue[];
  activeWork: ActiveWorkLike | null | undefined;
  history: BoardHistory;
  /** activeWork issues fetched by number (see unionActiveWorkIssues). */
  backfill?: Readonly<Record<number, GitHubIssue>> | null;
  /** Cap on history cards in Completed (default 50). */
  completedCap?: number;
  /** Filter for in-flight / open cards (release filter + search). */
  include?: (issue: GitHubIssue) => boolean;
  /** Filter for Completed cards (search only). */
  includeCompleted?: (issue: GitHubIssue) => boolean;
}

/**
 * Place every card on the board through deriveDisplayStatus.
 *
 * - In-flight columns: the fetched list unioned with unfetched activeWork
 *   issues, each in the column the selector picks. History-only numbers are
 *   excluded (#219) unless an in-flight entry outranks history (#304).
 * - Completed: activeWork entries the selector puts in Completed but that are
 *   missing from history (#310; they used to vanish), then history cards
 *   (#219), minus anything in flight again (#304). Untracked closed issues
 *   stay off the board, as before.
 */
export function buildBoardColumns(input: BoardInput): BoardColumns {
  const { activeWork, history } = input;
  const include = input.include ?? (() => true);
  const includeCompleted = input.includeCompleted ?? (() => true);
  const historyLike: HistoryLike = history;

  const inFlight = collectInFlightIssueNumbers(activeWork);
  const hidden = collectHistoryOnlyIssueNumbers(
    collectCompletedIssueNumbers(history.recentIssues, history.recentReleases),
    inFlight,
  );

  const columns: BoardColumns = { open: [], review: [], plan: [], execute: [], shipping: [], completed: [] };
  const completedExtra: BoardCard[] = [];

  for (const issue of unionActiveWorkIssues(input.issues, activeWork, input.backfill)) {
    if (hidden.has(issue.number)) continue;
    const work = activeWork?.[`issue:${issue.number}`] ?? null;
    const display = deriveIssueDisplay({
      number: issue.number,
      work,
      githubIssueState: issue.state,
      history: historyLike,
    });
    if (display.column === 'completed') {
      // Only tracked items join Completed from here; untracked closed issues
      // never did (Completed is history-driven).
      if (toWorkLike(work) && includeCompleted(issue)) completedExtra.push({ issue, display });
      continue;
    }
    if (include(issue)) columns[display.column].push({ issue, display });
  }

  const historyCards = buildCompletedCards(history.recentIssues, history.recentReleases, input.completedCap ?? 50)
    .filter((c) => !inFlight.has(c.number))
    .filter(includeCompleted)
    .map((issue) => ({
      issue,
      display: deriveIssueDisplay({
        number: issue.number,
        work: activeWork?.[`issue:${issue.number}`] ?? null,
        githubIssueState: issue.state,
        history: historyLike,
      }),
    }));

  columns.completed = [...completedExtra, ...historyCards];
  return columns;
}

/** Column of a card on a built board, or null when it is not on the board. */
export function boardColumnOf(board: BoardColumns, issueNumber: number): DisplayColumn | null {
  for (const [col, cards] of Object.entries(board) as [DisplayColumn, BoardCard[]][]) {
    if (cards.some((c) => c.issue.number === issueNumber)) return col;
  }
  return null;
}

// ---------------------------------------------------------------------------
// EXECUTE progress (#246)
// ---------------------------------------------------------------------------

export type PhaseSegmentStatus = 'completed' | 'running' | 'pending' | 'failed';

export interface ExecuteProgress {
  /** Phases done (completed or skipped): the dependency graph's N. */
  done: number;
  total: number;
  /** One entry per phase, in order. */
  segments: PhaseSegmentStatus[];
  /** 'plan' = derived from the plan file; 'state' = activeWork.phase fallback. */
  source: 'plan' | 'state';
}

function planSegment(status: string): PhaseSegmentStatus {
  if (status === 'completed' || status === 'skipped') return 'completed';
  if (status === 'executing') return 'running';
  if (status === 'failed') return 'failed';
  return 'pending';
}

function stateSegment(phaseNumber: number, current: number, phaseStatus: string): PhaseSegmentStatus {
  if (phaseNumber < current) return 'completed';
  if (phaseNumber > current) return 'pending';
  if (phaseStatus === 'failed') return 'failed';
  if (phaseStatus === 'executing') return 'running';
  if (phaseStatus === 'completed' || phaseStatus === 'skipped') return 'completed';
  return 'pending';
}

/**
 * Phase progress for the sidebar. The plan file's per-phase statuses win over
 * `activeWork.phase` (#246): the plan is the work product EXECUTE writes, and
 * the state pointer is exactly the field a skipped transition leaves stale.
 * N is the durable completed count, the same number the dependency graph
 * shows (derivePhaseProgressFromPlan). Falls back to the state pointer only
 * when no plan exists; null when neither has phases.
 */
export function deriveExecuteProgress(
  planPhases: readonly PhaseLike[] | null | undefined,
  workPhase: { current?: number; total?: number; status?: string } | null | undefined,
): ExecuteProgress | null {
  const durable = derivePhaseProgressFromPlan(planPhases ? [...planPhases] : undefined);
  if (durable && planPhases) {
    return {
      done: durable.current,
      total: durable.total,
      segments: planPhases.map((p) => planSegment(p.status)),
      source: 'plan',
    };
  }
  const total = workPhase?.total ?? 0;
  if (!workPhase || !(total > 0)) return null;
  const current = workPhase.current ?? 0;
  const segments = Array.from({ length: total }, (_, i) => stateSegment(i + 1, current, workPhase.status ?? 'pending'));
  return {
    done: segments.filter((s) => s === 'completed').length,
    total,
    segments,
    source: 'state',
  };
}

// ---------------------------------------------------------------------------
// Active Work sidebar card
// ---------------------------------------------------------------------------

/** Present-tense labels for pipeline steps. */
const STEP_DISPLAY_LABELS: Record<string, string> = {
  GET: 'Fetching',
  REVIEW: 'Reviewing',
  PLAN: 'Planning',
  AUDIT: 'Auditing',
  EXECUTE: 'Executing',
  SHIP: 'Shipping',
};

/** Labels of rows where the step label is a more precise word for the same thing. */
const IN_FLIGHT_LABELS: ReadonlySet<string> = new Set(['Pending', 'Reviewing', 'Planning', 'Executing', 'Shipping']);

/** CSS status token (WorkProgressCard.css) for each display label. */
const LABEL_TO_CLASS: Record<string, string> = {
  Pending: 'pending',
  Reviewing: 'reviewing',
  Planning: 'planning',
  Executing: 'executing',
  Shipping: 'shipping',
  Completed: 'completed',
  Paused: 'paused',
  Failed: 'failed',
  Reopened: 'reviewing',
  Closed: 'completed',
  Open: 'pending',
};

export type ResumeAction = { label: string; command: string };

/**
 * Next-step command for an issue from its tracked state; null when nothing is
 * meaningful (completed). Routing, not display: it needs the raw status to
 * tell e.g. AUDIT from PLAN.
 */
export function getResumeAction(
  status: string | undefined,
  pipelineStep: string | undefined,
  issueNumber: number,
): ResumeAction | null {
  switch (status) {
    case 'pending':
      return { label: 'Start', command: `/tiki:get ${issueNumber}` };
    case 'reviewing':
    case 'planning':
      if (pipelineStep === 'AUDIT') return { label: 'Continue Audit', command: `/tiki:audit ${issueNumber}` };
      return { label: 'Continue Planning', command: `/tiki:plan ${issueNumber}` };
    case 'executing':
    case 'paused':
      return { label: 'Resume', command: `/tiki:execute ${issueNumber}` };
    case 'failed':
      if (pipelineStep === 'GET') return { label: 'Retry', command: `/tiki:get ${issueNumber}` };
      if (pipelineStep === 'PLAN') return { label: 'Retry', command: `/tiki:plan ${issueNumber}` };
      if (pipelineStep === 'AUDIT') return { label: 'Retry', command: `/tiki:audit ${issueNumber}` };
      if (pipelineStep === 'SHIP') return { label: 'Retry Ship', command: `/tiki:ship ${issueNumber}` };
      return { label: 'Retry', command: `/tiki:execute ${issueNumber}` };
    case 'shipping':
      return { label: 'Ship', command: `/tiki:ship ${issueNumber}` };
    default:
      return null;
  }
}

/** Raw status for command routing (never for display). */
export function workStatusForRouting(work: ActiveWorkEntryLike | null | undefined): string | undefined {
  return toWorkLike(work)?.status;
}

export interface WorkCardInput {
  workId: string;
  work: ActiveWorkEntryLike;
  /** GitHub state of the issue ("OPEN"/"CLOSED"), null when unknown or a release. */
  githubIssueState?: string | null;
  history?: HistoryLike | null;
  stale?: boolean;
  /** Plan phases for the issue, null/undefined when no plan is loaded. */
  planPhases?: readonly PhaseLike[] | null;
}

export interface WorkCardView {
  display: DisplayStatus;
  /** CSS status token for the card border and status chip. */
  statusClass: string;
  /** Text of the status chip. */
  statusText: string;
  progress: ExecuteProgress | null;
  fix: AnomalyFix | null;
  resumeAction: ResumeAction | null;
  /** A phase is running right now: resending the command would duplicate it. */
  isActivelyRunning: boolean;
}

/**
 * The Active Work sidebar card, derived through the same selector as the
 * kanban and the detail panel. Releases have no GitHub issue or history
 * membership, so they derive from their status alone.
 */
export function deriveWorkCardView(input: WorkCardInput): WorkCardView {
  const { work } = input;
  const issueNumber = issueNumberOfWork(input.workId, work);
  const isIssue = issueNumber !== null;
  const display = isIssue
    ? deriveIssueDisplay({
        number: issueNumber,
        work,
        githubIssueState: input.githubIssueState ?? null,
        history: input.history ?? null,
        stale: input.stale ?? false,
      })
    : deriveDisplayStatus({ number: -1, work: toWorkLike(work), githubState: null, history: null });

  const stepLabel = work.pipelineStep ? STEP_DISPLAY_LABELS[work.pipelineStep] : undefined;
  const statusText = IN_FLIGHT_LABELS.has(display.label) && stepLabel ? stepLabel : display.label;
  const status = workStatusForRouting(work);

  return {
    display,
    statusClass: LABEL_TO_CLASS[display.label] ?? 'pending',
    statusText,
    progress: isIssue ? deriveExecuteProgress(input.planPhases ?? null, work.phase ?? null) : null,
    fix: isIssue ? anomalyFix(display, issueNumber) : null,
    resumeAction: isIssue ? getResumeAction(status, work.pipelineStep, issueNumber) : null,
    isActivelyRunning: status === 'executing' && work.phase?.status === 'executing',
  };
}

// ---------------------------------------------------------------------------
// Issue list
// ---------------------------------------------------------------------------

export interface IssueListBadge {
  display: DisplayStatus;
  /** Label to show when the issue is tracked by Tiki; undefined when untracked. */
  trackedLabel?: string;
  progress: ExecuteProgress | null;
}

/** The sidebar issue list's per-issue status (same selector as the board). */
export function deriveIssueListBadge(input: {
  issue: { number: number; state: string };
  work?: ActiveWorkEntryLike | null;
  history?: HistoryLike | null;
  planPhases?: readonly PhaseLike[] | null;
}): IssueListBadge {
  const display = deriveIssueDisplay({
    number: input.issue.number,
    work: input.work ?? null,
    githubIssueState: input.issue.state,
    history: input.history ?? null,
  });
  const tracked = toWorkLike(input.work) !== null;
  return {
    display,
    trackedLabel: tracked ? display.label : undefined,
    progress: tracked ? deriveExecuteProgress(input.planPhases ?? null, input.work?.phase ?? null) : null,
  };
}
