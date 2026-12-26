// Tiki state shape + sync helpers shared between App.tsx's loadState and the
// useTikiFileSync hook (#234). Previously these lived inline in App.tsx.

import {
  useResearchStore,
  useTikiReleasesStore,
  useTikiStateStore,
  useTikiSyncStatusStore,
  useToastStore,
  type CompletedRelease,
  type InvalidWorkEntry,
  type SyncChannel,
} from "../stores";
import type { WorkContext } from "../components/work";

// Desktop view of state.json. The anti-drift win lives in `activeWork`: it holds
// the shared-derived WorkContext view models (#237 — IssueContext/ReleaseContext
// derive from @tiki/shared's IssueWork/ReleaseWork via Pick/Omit). The history
// records stay an inline object literal on purpose: detectGithubRefreshTriggers
// consumes `history.recentIssues` via an implicit index signature, which an
// inline literal satisfies but a NAMED shared interface (CompletedIssueRecord)
// does not — and `tsc -b` (project-reference build) enforces that where
// `tsc --noEmit` does not. Keeping history inline avoids that mismatch.
export interface TikiState {
  schemaVersion: number;
  activeWork: Record<string, WorkContext>;
  history?: {
    lastCompletedIssue?: { number: number; title?: string; completedAt: string };
    lastCompletedRelease?: { version: string; completedAt: string };
    recentIssues?: Array<{ number: number; title?: string; completedAt: string }>;
    recentReleases?: Array<{ version: string; issues?: number[]; completedAt: string; tag?: string }>;
  };
  /** Entries `get_state` could not parse (#309); rendered as error cards. */
  invalidWork?: InvalidWorkEntry[];
  /** Non-fatal parse notes, e.g. an unrecognized pipelineStep that was dropped. */
  warnings?: string[];
}

// Stable empty-fallback constants. Prevent fresh-object allocations in hook
// arguments that would otherwise trigger infinite re-render loops via useEffect
// dep instability (same bug class as #210 — see #212).
export const EMPTY_RECENT_ISSUES: Array<{ number: number; title?: string; completedAt: string }> = [];
export const EMPTY_RECENT_RELEASES: CompletedRelease[] = [];

// Normalize raw history.recentReleases (where `issues` may be absent) into the
// store's CompletedRelease shape (`issues: number[]`). Returns the stable
// EMPTY_RECENT_RELEASES const when there is nothing, so consumers never see a
// fresh empty-array ref (same fresh-ref bug class as #210/#212).
export function normalizeRecentReleases(
  raw: Array<{ version: string; issues?: number[]; completedAt: string; tag?: string }> | undefined,
): CompletedRelease[] {
  if (!raw || raw.length === 0) return EMPTY_RECENT_RELEASES;
  return raw.map((r) => ({
    version: r.version,
    issues: r.issues ?? [],
    completedAt: r.completedAt,
    ...(r.tag !== undefined ? { tag: r.tag } : {}),
  }));
}

// Stable empty activeWork for a project with no (or no readable) state.json.
export const EMPTY_ACTIVE_WORK: Record<string, WorkContext> = {};

// Push parsed state.json into tikiStateStore (the single source for Kanban /
// sidebar / detail). A null state (no state.json, or a project without .tiki)
// CLEARS the board (#309): previously activeWork was only set when present, so
// switching to such a project kept showing the previous project's entries.
export function syncTikiStateStore(currentState: TikiState | null): void {
  useTikiStateStore.getState().setActiveWork(currentState?.activeWork ?? EMPTY_ACTIVE_WORK);
  useTikiStateStore.getState().setRecentIssues(currentState?.history?.recentIssues ?? EMPTY_RECENT_ISSUES);
  useTikiStateStore.getState().setRecentReleases(normalizeRecentReleases(currentState?.history?.recentReleases));
  useTikiSyncStatusStore
    .getState()
    .setInvalidWork(currentState?.invalidWork ?? [], currentState?.warnings ?? []);
}

// ---------------------------------------------------------------------------
// Request sequencing and project switching (#309)
//
// Several things re-read .tiki: the initial load, watcher events, the focus /
// visibility re-read and the 15 s poll. Their responses can arrive out of
// order, and a slow read for the PREVIOUS project can land after a switch.
// Every read takes a token; only the latest token for its channel, for the
// current project, may apply its result.
// ---------------------------------------------------------------------------

export interface TikiRequestToken {
  channel: SyncChannel;
  seq: number;
  project: string;
}

const latestSeq: Record<SyncChannel, number> = { state: 0, releases: 0, research: 0 };
let currentProject: string | null = null;

function projectKey(projectPath: string | null | undefined): string {
  return projectPath ?? "";
}

/** Start a read. Any older in-flight read on the same channel becomes stale. */
export function beginTikiRequest(channel: SyncChannel, projectPath: string | null | undefined): TikiRequestToken {
  latestSeq[channel] += 1;
  return { channel, seq: latestSeq[channel], project: projectKey(projectPath) };
}

/** True when `token` is still the newest read on its channel for the current project. */
export function isLatestTikiRequest(token: TikiRequestToken): boolean {
  return (
    token.seq === latestSeq[token.channel] &&
    (currentProject === null || token.project === currentProject)
  );
}

/**
 * Record the active project. When it differs from the previous one, clear
 * every .tiki-derived store and invalidate in-flight reads, so the new project
 * never shows the old one's board, releases or research. Returns true when a
 * switch happened. A repeat call with the same path is a no-op (the project
 * object is reallocated on every framework-version stamp; that must not wipe
 * the board).
 */
export function switchTikiProject(projectPath: string | null | undefined): boolean {
  const key = projectKey(projectPath);
  if (currentProject === key) return false;
  const first = currentProject === null;
  currentProject = key;
  for (const channel of Object.keys(latestSeq) as SyncChannel[]) {
    latestSeq[channel] += 1;
  }
  if (!first) {
    syncTikiStateStore(null);
    useTikiReleasesStore.getState().setReleases([]);
    useResearchStore.getState().setDocs([]);
  }
  useTikiSyncStatusStore.getState().reset();
  return true;
}

/** Test hook: forget the current project and sequence numbers. */
export function resetTikiRequestTracking(): void {
  currentProject = null;
  latestSeq.state = 0;
  latestSeq.releases = 0;
  latestSeq.research = 0;
}

const CHANNEL_LABEL: Record<SyncChannel, string> = {
  state: ".tiki/state.json",
  releases: ".tiki/releases",
  research: ".tiki/research",
};

/**
 * A reload failed: mark the data stale and toast, once per failure streak
 * (the 15 s poll retries, and it must not toast every time).
 */
export function reportReloadFailure(channel: SyncChannel, error: unknown): void {
  const message = String(error);
  console.error(`Failed to reload ${CHANNEL_LABEL[channel]}:`, error);
  const status = useTikiSyncStatusStore.getState();
  const alreadyFailing = channel in status.failures;
  status.setFailure(channel, message);
  if (!alreadyFailing) {
    useToastStore
      .getState()
      .addToast(`Couldn't reload ${CHANNEL_LABEL[channel]}; showing the last data read. Retrying. ${message}`, "warning", 8000);
  }
}

/** A reload succeeded: clear the stale marker for its channel. */
export function markReloadOk(channel: SyncChannel): void {
  useTikiSyncStatusStore.getState().clearFailure(channel);
}

export type GuardedLoadResult = "applied" | "discarded" | "failed";

/**
 * Run one guarded read: `load`, then `apply` its result only if no newer read
 * (or project switch) happened meanwhile. Failures mark the channel stale and
 * toast; `onError` lets the caller add its own handling (the recovery dialog).
 */
export async function runGuardedLoad<T>(
  channel: SyncChannel,
  projectPath: string | null | undefined,
  load: () => Promise<T>,
  apply: (value: T) => void,
  onError?: (error: unknown) => void,
): Promise<GuardedLoadResult> {
  const token = beginTikiRequest(channel, projectPath);
  let value: T;
  try {
    value = await load();
  } catch (e) {
    if (!isLatestTikiRequest(token)) return "discarded";
    reportReloadFailure(channel, e);
    onError?.(e);
    return "failed";
  }
  if (!isLatestTikiRequest(token)) return "discarded";
  apply(value);
  markReloadOk(channel);
  return "applied";
}

/**
 * After a rescan, re-derive plan-based UI for every issue we know about
 * (activeWork plus any issue that already has a plan nonce).
 */
export function bumpAllPlanNonces(): void {
  const store = useTikiStateStore.getState();
  const issues = new Set<number>();
  for (const work of Object.values(store.activeWork)) {
    if (work.type === "issue") issues.add(work.issue.number);
  }
  for (const key of Object.keys(store.planNonces)) {
    issues.add(Number(key));
  }
  for (const n of issues) store.bumpPlanNonce(n);
}

// Compare the previous and next state and emit toasts for the user-visible
// transitions (status changes, phase completion, audit pass, ship).
export function detectStateChanges(
  oldState: TikiState | null,
  newState: TikiState | null,
): void {
  if (!oldState || !newState) return;
  const addToast = useToastStore.getState().addToast;
  const oldWork = oldState.activeWork;
  const newWork = newState.activeWork;

  for (const [workId, newItem] of Object.entries(newWork)) {
    const oldItem = oldWork[workId];
    if (!oldItem) continue;

    // Detect status changes
    if (oldItem.status !== newItem.status) {
      if (newItem.status === 'completed' && newItem.type === 'issue') {
        addToast(`Issue #${newItem.issue.number} completed`, 'success', 5000);
      } else if (newItem.status === 'failed' && newItem.type === 'issue') {
        addToast(`Issue #${newItem.issue.number} failed`, 'error', 8000);
      } else if (newItem.status === 'shipping' && newItem.type === 'issue') {
        addToast(`Shipping issue #${newItem.issue.number}...`, 'info', 3000);
      }
    }

    // Detect phase completion for issues
    if (newItem.type === 'issue' && oldItem.type === 'issue') {
      const oldPhase = oldItem.phase;
      const newPhase = newItem.phase;
      if (oldPhase && newPhase && oldPhase.current !== newPhase.current && newPhase.current > oldPhase.current) {
        // `current` is written when a phase STARTS, so the finished one is the old pointer.
        addToast(`Phase ${oldPhase.current}/${newPhase.total} completed`, 'success', 4000);
      }
    }

    // Detect pipeline step transitions
    if (oldItem.pipelineStep !== newItem.pipelineStep) {
      if (oldItem.pipelineStep === 'AUDIT' && newItem.pipelineStep === 'EXECUTE') {
        addToast('Audit passed', 'success', 3000);
      }
    }
  }

  // Detect work that shipped: gone from activeWork AND newly recorded in history.
  // Gone without a new record means it was removed by hand, not shipped.
  const completedAt = (state: TikiState, n: number) =>
    state.history?.recentIssues?.find((r) => r.number === n)?.completedAt;
  for (const [workId, oldItem] of Object.entries(oldWork)) {
    if (newWork[workId] || oldItem.type !== 'issue') continue;
    const shippedAt = completedAt(newState, oldItem.issue.number);
    if (shippedAt && shippedAt !== completedAt(oldState, oldItem.issue.number)) {
      addToast(`Issue #${oldItem.issue.number} shipped`, 'success', 5000);
    }
  }
}
