// Keeps the frontend in step with .tiki/ (#234, extracted from App.tsx; made
// self-recovering in #309).
//
// Three triggers re-read .tiki:
// 1. the Rust watcher's `tiki-file-changed` events (fast path);
// 2. a 15 s fingerprint poll (mtime/size + state.json content hash) that
//    reloads only what changed, so edits made while the watcher is down are
//    still picked up;
// 3. window focus / document visibility, which re-read state + releases.
// Every read goes through `runGuardedLoad`, so out-of-order responses and
// responses for a previous project are dropped, and a failed read marks the
// data stale and toasts instead of only logging.
//
// On a state change it emits transition toasts, drives debounced GitHub
// re-fetches, advances the bulk-YOLO cascade, and syncs tikiStateStore.

import { useEffect, type Dispatch, type SetStateAction, type RefObject } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import {
  useIssuesStore,
  usePullRequestsStore,
  useReleasesStore,
  useTikiReleasesStore,
  useResearchStore,
  useTikiStateStore,
  useTikiSyncStatusStore,
  type ResearchDocMeta,
  type TikiRelease,
} from "../stores";
import { scheduleRefresh } from "../utils/scheduleRefresh";
import { detectGithubRefreshTriggers } from "../utils/githubRefreshTriggers";
import {
  bumpAllPlanNonces,
  detectStateChanges,
  runGuardedLoad,
  syncTikiStateStore,
  type TikiState,
} from "../utils/tikiStateSync";
import { startTikiResync, type TikiFingerprint } from "../utils/tikiResync";
import { tikiPathFor } from "../utils/tikiPath";

interface FileEvent {
  type: "stateChanged" | "planChanged" | "releaseChanged" | "researchChanged" | "rescan";
  issueNumber?: number;
  version?: string;
  filename?: string;
}

interface UseTikiFileSyncParams {
  /**
   * Active project PATH (or null/undefined for the default cwd-based path).
   *
   * Deliberately a primitive string, NOT the whole project object: the project
   * object is reallocated on every framework-version stamp (projectsStore
   * setProjectFrameworkVersion does `projects.map(p => ({...p}))`), which would
   * make this effect's dep change on each stamp and tear down + re-subscribe the
   * async `tiki-file-changed` listener — any state write landing in that gap is
   * lost. Keying on the path string keeps the subscription stable across stamps,
   * so it re-subscribes only on a real project switch (#249 / epic #244).
   */
  activeProjectPath: string | null | undefined;
  /** App's previous-state ref, updated after each reload for change detection. */
  prevStateRef: RefObject<TikiState | null>;
  /** App's state setter — the reloaded state is pushed here for rendering. */
  setState: Dispatch<SetStateAction<TikiState | null>>;
  /** Bump the detail-panel refresh nonce (re-fetches the open issue's GH state). */
  bumpDetailRefresh: () => void;
  /** Called with (prev, next) on every state change — drives the bulk-YOLO cascade. */
  onStateChange: (prev: TikiState, next: TikiState) => void;
}

export function useTikiFileSync({
  activeProjectPath,
  prevStateRef,
  setState,
  bumpDetailRefresh,
  onStateChange,
}: UseTikiFileSyncParams): void {
  useEffect(() => {
    const projectTikiPath = tikiPathFor(activeProjectPath);
    // Nothing to sync without a project: every .tiki IPC call needs a path (#313).
    if (!projectTikiPath) return;

    const applyState = (currentState: TikiState | null) => {
      const prev = prevStateRef.current;
      detectStateChanges(prev, currentState);
      // Re-fetch the open detail issue's GitHub state on every state change
      // so a close-elsewhere (e.g. release-child ship) updates the badge
      // without reselection (#220, pairs with deriveDisplayStatus).
      bumpDetailRefresh();
      // Detect activeWork → history transitions to drive sidebar GitHub
      // re-fetches (issue close, release ship). Debounced per-surface.
      if (prev && currentState) {
        const triggers = detectGithubRefreshTriggers(prev, currentState);
        if (triggers.issuesRefresh) {
          scheduleRefresh('issues', () => useIssuesStore.getState().triggerRefetch());
        }
        if (triggers.prsRefresh) {
          scheduleRefresh('prs', () => usePullRequestsStore.getState().triggerRefetch());
        }
        if (triggers.releasesRefresh) {
          scheduleRefresh('releases', () => useReleasesStore.getState().triggerRefetch());
        }
        // Bulk-YOLO cascade: advance the queue / pause on failure.
        onStateChange(prev, currentState);
      }
      prevStateRef.current = currentState;
      setState(currentState);
      syncTikiStateStore(currentState);
    };

    const reloadState = () =>
      runGuardedLoad(
        "state",
        activeProjectPath,
        () => invoke<TikiState | null>("get_state", { tikiPath: projectTikiPath }),
        applyState,
      );

    // #258: must mirror the sidebar mount loader (ReleasesSection.tsx) by
    // passing includeArchived:true. This is a full setReleases() replace, so
    // omitting the flag would drop every shipped release from the store on
    // any reload (a release file is created live then moved to archive/ during
    // a ship) — leaving stale 'active' badges or vanishing completed releases.
    const reloadReleases = () =>
      runGuardedLoad(
        "releases",
        activeProjectPath,
        () =>
          invoke<TikiRelease[]>("load_tiki_releases", {
            tikiPath: projectTikiPath,
            includeArchived: true,
          }),
        (loaded) => useTikiReleasesStore.getState().setReleases(loaded),
      );

    const reloadResearch = () =>
      runGuardedLoad(
        "research",
        activeProjectPath,
        () => invoke<ResearchDocMeta[]>("list_research_docs", { tikiPath: projectTikiPath }),
        (docs) => useResearchStore.getState().setDocs(docs),
      );

    const unlisten = listen<FileEvent>("tiki-file-changed", async (event) => {
      switch (event.payload.type) {
        case "stateChanged":
          await reloadState();
          break;
        case "releaseChanged":
          await reloadReleases();
          break;
        case "researchChanged":
          await reloadResearch();
          break;
        case "planChanged": {
          // #256: bump a per-issue nonce so the dependency graph re-derives
          // plan-based phase progress (and #257's criteria panel) live.
          const planIssue = event.payload.issueNumber;
          if (typeof planIssue === "number") {
            useTikiStateStore.getState().bumpPlanNonce(planIssue);
          }
          break;
        }
        case "rescan":
          // The watcher restarted, hit an error, or .tiki was replaced:
          // per-file events may have been lost, so re-read everything.
          await Promise.all([reloadState(), reloadReleases(), reloadResearch()]);
          bumpAllPlanNonces();
          break;
      }
    });

    const resync = startTikiResync(
      {
        fetchFingerprint: () =>
          invoke<TikiFingerprint>("get_tiki_fingerprint", { tikiPath: projectTikiPath }),
        reload: async (diff) => {
          const jobs: Promise<unknown>[] = [];
          if (diff.state) jobs.push(reloadState());
          if (diff.releases) jobs.push(reloadReleases());
          if (diff.research) jobs.push(reloadResearch());
          await Promise.all(jobs);
          if (diff.plans) bumpAllPlanNonces();
        },
        isStale: () => {
          const { failures } = useTikiSyncStatusStore.getState();
          return {
            state: "state" in failures,
            releases: "releases" in failures,
            research: "research" in failures,
          };
        },
      },
      {
        setInterval: (fn, ms) => window.setInterval(fn, ms),
        clearInterval: (handle) => window.clearInterval(handle as number),
        focusTarget: window,
        visibilityTarget: document,
      },
    );

    return () => {
      resync.stop();
      unlisten.then((fn) => fn());
    };
  }, [activeProjectPath, prevStateRef, setState, bumpDetailRefresh, onStateChange]);
}
