/**
 * Single source of truth for how a work item's status is displayed across every
 * UI surface — Kanban column, Active Work sidebar, detail GitHub badge, pipeline
 * timeline, issues list. Issue #222 / epic #218.
 *
 * The recurring status desync (#218, ~12 recurrences) has one master cause:
 * ~4 surfaces each derive "status" independently from ~5 in-flight sources, on
 * different cadences, with nothing forcing them to agree. This selector replaces
 * that with ONE pure function implementing the canonical first-match precedence
 * table from #218. Every surface MUST consume it — shipping divergent per-surface
 * precedence rules IS the bug.
 *
 * Design (mirrors `githubRefreshTriggers.ts`):
 *   - Pure function. No React, no Zustand imports, no side effects.
 *   - Minimal *structural* input interfaces (duck types) so tests pass plain
 *     objects with no mocking.
 *   - Returns a fresh object each call. Callers consume it inside `useMemo`
 *     keyed on its inputs. NEVER pass this as a `useSyncExternalStore` selector
 *     (that is the #210/#212 fresh-ref crash class — guarded by freshRefGuard).
 */

export type DisplayColumn =
  | 'open'
  | 'review'
  | 'plan'
  | 'execute'
  | 'shipping'
  | 'completed';

/**
 * How the pipeline timeline should render the steps:
 *   active   – green before currentStep, active AT currentStep, NOT all-green
 *   complete – all steps green
 *   failed   – green before currentStep, red AT currentStep
 *   paused   – like active but dimmed at currentStep
 *   reset    – all pending (reopened after completion)
 *   partial  – all green except the final SHIP step (closed-not-merged)
 *   none     – not tracked by Tiki; render nothing meaningful
 */
export type PipelineState =
  | 'active'
  | 'complete'
  | 'failed'
  | 'paused'
  | 'reset'
  | 'partial'
  | 'none';

export type DisplayBadge = 'Open' | 'Closed';

/**
 * Machine-readable class of an anomaly, so a surface can offer the matching Fix
 * action without parsing the human-readable `anomaly` text (#310).
 *   github-open-while-done   – Tiki says shipping/completed, GitHub still open
 *   github-closed-in-flight  – Tiki says in flight, GitHub already closed
 *   reopened                 – shipped, then reopened on GitHub
 *   stale                    – in flight but tracking stopped advancing (#246)
 */
export type AnomalyKind =
  | 'github-open-while-done'
  | 'github-closed-in-flight'
  | 'reopened'
  | 'stale';

export interface DisplayStatus {
  column: DisplayColumn;
  label: string;
  pipelineState: PipelineState;
  badge: DisplayBadge;
  /**
   * Set ONLY when GitHub and Tiki disagree in a way a human should notice
   * (e.g. Tiki says "shipping"/"completed" but GitHub is still open). Surfaced
   * explicitly, never silently resolved — that visibility is the point of #218.
   */
  anomaly?: string;
  /** Set exactly when `anomaly` is set. */
  anomalyKind?: AnomalyKind;
}

export type GithubStateValue = 'open' | 'closed';

export interface GithubStateLike {
  state: GithubStateValue;
  /**
   * For the closed-not-merged distinction on PR-backed work. Absent ⇒ treated as
   * a normal (merged/expected) close.
   */
  merged?: boolean;
}

export interface WorkLike {
  status: string; // WorkStatus
  pipelineStep?: string; // PipelineStep
  parentRelease?: string;
}

export interface HistoryLike {
  recentIssues?: ReadonlyArray<{ number: number }> | null;
  recentReleases?: ReadonlyArray<{ issues?: number[] }> | null;
}

export interface DeriveDisplayStatusInput {
  /** Issue number — used to test history membership. */
  number: number;
  /** The activeWork entry for this item, or null/undefined if not in activeWork. */
  work?: WorkLike | null;
  /** GitHub state for this item, or null/undefined if GitHub data is unavailable. */
  githubState?: GithubStateLike | null;
  /** history.recentIssues + history.recentReleases. */
  history?: HistoryLike | null;
  /**
   * True when the item is in-flight but its tracked state has not advanced for a
   * while (computed by the caller — this function stays pure and clockless). Used
   * to surface a stale-tracking anomaly so a silently-frozen pipeline is visible
   * rather than appearing stuck (#246 / epic #244). Only applied to active
   * in-flight rows; never overrides a higher-priority anomaly.
   */
  stale?: boolean;
}

const STATUS_TO_COLUMN: Record<string, DisplayColumn> = {
  pending: 'review',
  reviewing: 'review',
  planning: 'plan',
  executing: 'execute',
  shipping: 'shipping',
  completed: 'completed',
};

const STATUS_LABEL: Record<string, string> = {
  pending: 'Pending',
  reviewing: 'Reviewing',
  planning: 'Planning',
  executing: 'Executing',
  shipping: 'Shipping',
  completed: 'Completed',
  paused: 'Paused',
  failed: 'Failed',
};

/** In-flight statuses that make a GitHub close an anomaly (Row 1b, #310). */
const CLOSED_IN_FLIGHT_STATUSES: ReadonlySet<string> = new Set([
  'pending',
  'reviewing',
  'planning',
  'executing',
  'paused',
  'failed',
]);

/**
 * The display row for a non-completed Tiki status, or null for an unknown
 * status. Shared by Rows 1b-4 so the closed-in-flight anomaly keeps exactly
 * the column/label/pipeline the item would have without it.
 */
function inFlightRow(tikiStatus: string, badge: DisplayBadge): DisplayStatus | null {
  if (tikiStatus === 'failed') {
    return { column: 'execute', label: 'Failed', pipelineState: 'failed', badge };
  }
  if (tikiStatus === 'paused') {
    return { column: 'execute', label: 'Paused', pipelineState: 'paused', badge };
  }
  const column = STATUS_TO_COLUMN[tikiStatus];
  if (!column || column === 'completed') return null;
  return { column, label: STATUS_LABEL[tikiStatus] ?? tikiStatus, pipelineState: 'active', badge };
}

function isInHistory(num: number, history: HistoryLike | null | undefined): boolean {
  if (!history) return false;
  if (history.recentIssues) {
    for (const i of history.recentIssues) {
      if (i.number === num) return true;
    }
  }
  if (history.recentReleases) {
    for (const r of history.recentReleases) {
      const issues = r.issues;
      if (issues && issues.indexOf(num) !== -1) return true;
    }
  }
  return false;
}

/**
 * Resolve the one true display status for a work item. First match wins, in the
 * exact order of the #218 precedence table.
 */
export function deriveDisplayStatus(input: DeriveDisplayStatusInput): DisplayStatus {
  const { number, work, githubState, history, stale } = input;
  const gh = githubState?.state; // 'open' | 'closed' | undefined
  const ghBadge: DisplayBadge = gh === 'closed' ? 'Closed' : 'Open';
  const tikiStatus = work?.status;
  const inHistory = isInHistory(number, history);

  // ---- Rows requiring an activeWork entry --------------------------------
  if (work && tikiStatus) {
    // Row 1 — Tiki reports done/shipping but GitHub is still open. Anomaly:
    // keep the Tiki column, show the real GitHub badge, do NOT green the
    // pipeline. (This is exactly the #216 screenshot the epic was filed over.)
    if ((tikiStatus === 'completed' || tikiStatus === 'shipping') && gh === 'open') {
      return {
        column: STATUS_TO_COLUMN[tikiStatus] ?? 'execute',
        label: STATUS_LABEL[tikiStatus] ?? tikiStatus,
        pipelineState: 'active', // capped at currentStep — NOT all-green
        badge: 'Open',
        anomaly: `GitHub still open while Tiki reports "${tikiStatus}"`,
        anomalyKind: 'github-open-while-done',
      };
    }

    // Row 1b — Tiki reports the item in flight but GitHub already closed it
    // (#310). The board used to drop these (the fetched list is open-only)
    // while the sidebar still said "Executing". Keep the Tiki column so the
    // card stays where the work is, show the real Closed badge, and flag it.
    // `shipping` is excluded: /tiki:ship closes the issue before it tears the
    // entry down, so closed-while-shipping is the normal last moment of a ship.
    if (gh === 'closed' && CLOSED_IN_FLIGHT_STATUSES.has(tikiStatus)) {
      const base = inFlightRow(tikiStatus, 'Closed');
      if (base) {
        return {
          ...base,
          anomaly: `Closed on GitHub while Tiki reports "${tikiStatus}"`,
          anomalyKind: 'github-closed-in-flight',
        };
      }
    }

    // Row 2 — failed.
    if (tikiStatus === 'failed') {
      return { column: 'execute', label: 'Failed', pipelineState: 'failed', badge: ghBadge };
    }

    // Row 3 — paused.
    if (tikiStatus === 'paused') {
      return { column: 'execute', label: 'Paused', pipelineState: 'paused', badge: ghBadge };
    }

    // Completed in Tiki and GitHub agrees (closed, or no GitHub data) → Completed.
    if (tikiStatus === 'completed') {
      return { column: 'completed', label: 'Completed', pipelineState: 'complete', badge: ghBadge };
    }

    // Row 4 — any other in-flight status (pending/reviewing/planning/executing/shipping).
    const row = inFlightRow(tikiStatus, ghBadge);
    if (row) {
      // Surface a stalled pipeline (in-flight but not advancing) so a silent
      // freeze is visible. The reconciler (#245) prevents most freezes; this
      // is the safety net for a genuinely stuck run (#246).
      return stale
        ? { ...row, anomaly: 'Pipeline stalled — no tracked progress recently', anomalyKind: 'stale' }
        : row;
    }
    // Unknown Tiki status — fall through to the history/GitHub rows.
  }

  // ---- History rows ------------------------------------------------------
  if (inHistory) {
    // Row 6 — reopened: in history but GitHub is open again.
    if (gh === 'open') {
      return {
        column: 'review',
        label: 'Reopened',
        pipelineState: 'reset', // NOT all-green
        badge: 'Open',
        anomaly: 'Reopened on GitHub after completion',
        anomalyKind: 'reopened',
      };
    }
    // Row 7 — closed-not-merged (PR-backed): completed but no SHIP green.
    if (gh === 'closed' && githubState?.merged === false) {
      return { column: 'completed', label: 'Closed', pipelineState: 'partial', badge: 'Closed' };
    }
    // Row 5 — in history AND closed (or GitHub unknown) → Completed, all-green.
    return { column: 'completed', label: 'Completed', pipelineState: 'complete', badge: 'Closed' };
  }

  // ---- Row 8 — not tracked by Tiki at all → pure GitHub state ------------
  if (gh === 'closed') {
    return { column: 'completed', label: 'Closed', pipelineState: 'none', badge: 'Closed' };
  }
  return { column: 'open', label: 'Open', pipelineState: 'none', badge: 'Open' };
}

/**
 * GitHub issue `state` as the IPC returns it ("OPEN" / "CLOSED", any case) →
 * the selector's GitHub input. Anything else (a placeholder card whose GitHub
 * data has not loaded) is unknown → null, never guessed as open.
 */
export function githubStateOf(state: string | null | undefined): GithubStateLike | null {
  const s = (state ?? '').toLowerCase();
  if (s === 'open') return { state: 'open' };
  if (s === 'closed') return { state: 'closed' };
  return null;
}

/**
 * Narrow any activeWork entry (issue or release view model) to the selector's
 * WorkLike input. The one place a surface's work object is read for status, so
 * components never touch `work.status` themselves (#310 guard test).
 */
export function toWorkLike(
  work: { status?: string; pipelineStep?: string; parentRelease?: string } | null | undefined,
): WorkLike | null {
  if (!work || typeof work.status !== 'string') return null;
  return { status: work.status, pipelineStep: work.pipelineStep, parentRelease: work.parentRelease };
}

/** What an anomaly's Fix button does. */
export type AnomalyFix =
  | { kind: 'command'; label: string; command: string; title: string }
  | { kind: 'open-issue'; label: string; title: string };

/**
 * The Fix action for a display anomaly (#310), or null when there is none.
 *   github-closed-in-flight – open the issue: a human decides whether to
 *     reopen it (work continues) or drop the Tiki entry (work abandoned).
 *   github-open-while-done  – re-run /tiki:ship, which closes the issue.
 *   reopened                – start the issue again with /tiki:get.
 *   stale                   – no fix here; the sidebar's Resume covers it.
 */
export function anomalyFix(display: DisplayStatus, issueNumber: number): AnomalyFix | null {
  switch (display.anomalyKind) {
    case 'github-closed-in-flight':
      return {
        kind: 'open-issue',
        label: 'Fix',
        title: `#${issueNumber} is closed on GitHub but still in flight in Tiki. Open it to reopen, or remove the Tiki entry.`,
      };
    case 'github-open-while-done':
      return {
        kind: 'command',
        label: 'Fix',
        command: `/tiki:ship ${issueNumber}`,
        title: `Finish shipping #${issueNumber} (closes it on GitHub)`,
      };
    case 'reopened':
      return {
        kind: 'command',
        label: 'Fix',
        command: `/tiki:get ${issueNumber}`,
        title: `Start #${issueNumber} again`,
      };
    default:
      return null;
  }
}
