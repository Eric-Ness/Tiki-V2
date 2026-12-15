import { useEffect, useMemo } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { create } from 'zustand';
import { useIssuesStore, useProjectsStore, useTikiStateStore, type GitHubIssue } from '../stores';
import { issueNumberOfWork, missingActiveWorkIssueNumbers } from '../utils/workDisplay';
import { tikiPathFor } from '../utils/tikiPath';

/**
 * The two inputs the sidebar and the board need beyond state.json (#310):
 *
 *   - GitHub data for activeWork issues missing from the fetched list (it is
 *     open-only and capped), fetched by number so an issue closed on GitHub
 *     while in flight still gets a card and the right badge.
 *   - Plan phases for every activeWork issue, so EXECUTE "N/M" comes from the
 *     plan file (#246) and reloads on the per-issue plan nonce.
 *
 * Both live in one small store so several mounted surfaces share one fetch.
 * Store fields are replaced, never mutated, and selectors return them as-is
 * (stable references; no fresh-ref fallbacks, #210/#212).
 */

export interface PlanPhaseRecord {
  number: number;
  title: string;
  status: string;
  startedAt?: string | null;
  completedAt?: string | null;
}

interface ActiveWorkSourcesState {
  projectPath: string | null;
  issues: Record<number, GitHubIssue>;
  plans: Record<number, PlanPhaseRecord[]>;
  setIssue: (projectPath: string | null, issue: GitHubIssue) => void;
  setPlan: (projectPath: string | null, issueNumber: number, phases: PlanPhaseRecord[] | null) => void;
  reset: (projectPath: string | null) => void;
}

export const useActiveWorkSourcesStore = create<ActiveWorkSourcesState>()((set, get) => ({
  projectPath: null,
  issues: {},
  plans: {},
  setIssue: (projectPath, issue) => {
    if (get().projectPath !== projectPath) return; // stale response from another project
    set((s) => ({ issues: { ...s.issues, [issue.number]: issue } }));
  },
  setPlan: (projectPath, issueNumber, phases) => {
    if (get().projectPath !== projectPath) return;
    set((s) => {
      const plans = { ...s.plans };
      if (phases && phases.length > 0) plans[issueNumber] = phases;
      else delete plans[issueNumber];
      return { plans };
    });
  },
  reset: (projectPath) => {
    if (get().projectPath === projectPath) return;
    requested.clear();
    set({ projectPath, issues: {}, plans: {} });
  },
}));

/** Request keys already sent, so several mounted callers fetch once. */
const requested = new Set<string>();

/**
 * Keep the store filled for the active project. Call from each surface that
 * reads it (the sidebar and the board); requests are deduplicated.
 */
export function useActiveWorkSources(): void {
  const projectPath = useProjectsStore((s) => s.getActiveProject()?.path ?? null);
  const activeWork = useTikiStateStore((s) => s.activeWork);
  const planNonces = useTikiStateStore((s) => s.planNonces);
  const fetchedIssues = useIssuesStore((s) => s.issues);
  const lastFetched = useIssuesStore((s) => s.lastFetched);

  // Primitive keys so the effects re-run only when the inputs really change.
  const missingKey = useMemo(
    () => missingActiveWorkIssueNumbers(fetchedIssues, activeWork).join(','),
    [fetchedIssues, activeWork],
  );
  const planKey = useMemo(() => {
    const parts: string[] = [];
    for (const [key, work] of Object.entries(activeWork)) {
      const num = issueNumberOfWork(key, work);
      if (num !== null) parts.push(`${num}:${planNonces[num] ?? 0}`);
    }
    return parts.sort().join(',');
  }, [activeWork, planNonces]);

  useEffect(() => {
    useActiveWorkSourcesStore.getState().reset(projectPath);
  }, [projectPath]);

  // GitHub backfill: refetched whenever the issue list itself refreshes.
  useEffect(() => {
    if (!projectPath || !missingKey) return;
    for (const num of missingKey.split(',').map(Number)) {
      const reqKey = `gh|${projectPath}|${num}|${lastFetched ?? ''}`;
      if (requested.has(reqKey)) continue;
      requested.add(reqKey);
      invoke<GitHubIssue>('fetch_github_issue_by_number', { number: num, projectPath })
        .then((issue) => useActiveWorkSourcesStore.getState().setIssue(projectPath, issue))
        .catch((err) => console.error(`Failed to fetch issue #${num}:`, err));
    }
  }, [projectPath, missingKey, lastFetched]);

  // Plan phases: reloaded per issue when its plan nonce moves.
  useEffect(() => {
    if (!planKey) return;
    const tikiPath = tikiPathFor(projectPath);
    for (const part of planKey.split(',')) {
      const num = Number(part.split(':')[0]);
      const reqKey = `plan|${projectPath ?? ''}|${part}`;
      if (requested.has(reqKey)) continue;
      requested.add(reqKey);
      invoke<{ phases?: PlanPhaseRecord[] } | null>('get_plan', { issueNumber: num, tikiPath })
        .then((plan) =>
          useActiveWorkSourcesStore
            .getState()
            .setPlan(projectPath, num, Array.isArray(plan?.phases) ? plan.phases : null),
        )
        .catch(() => useActiveWorkSourcesStore.getState().setPlan(projectPath, num, null));
    }
  }, [projectPath, planKey]);
}
