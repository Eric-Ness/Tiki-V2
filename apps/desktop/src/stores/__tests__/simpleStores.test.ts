import { beforeEach, describe, expect, it } from 'vitest';
import { requestRepoVisibility, useCreateRepoDialogStore } from '../createRepoDialogStore';
import { filterIssuesBySearch, useIssuesStore, type GitHubIssue } from '../issuesStore';
import { useLayoutStore } from '../layoutStore';
import { filterPrsBySearch, usePullRequestsStore, type GitHubPullRequest } from '../pullRequestsStore';
import { useReleasesStore } from '../releasesStore';
import { DEFAULT_GITHUB_SETTINGS, DEFAULT_TERMINAL_SETTINGS, useSettingsStore } from '../settingsStore';
import { useSelectionStore } from '../selectionStore';
import { useTikiReleasesStore, type TikiRelease } from '../tikiReleasesStore';
import { useTikiSyncStatusStore } from '../tikiSyncStatusStore';

const issue = (number: number, title: string, extra: Partial<GitHubIssue> = {}): GitHubIssue => ({
  number, title, state: 'OPEN', labels: [], url: '', createdAt: '', updatedAt: '', ...extra,
});
const pr = (number: number, title: string, extra: Partial<GitHubPullRequest> = {}): GitHubPullRequest => ({
  number, title, state: 'OPEN', headRefName: 'topic', baseRefName: 'main', url: '', isDraft: false,
  reviewDecision: null, author: null, labels: [], body: null, statusCheckRollup: [], ...extra,
});

describe('search', () => {
  const issues = [
    issue(1, 'Terminal crash'),
    issue(2, 'Other', { body: 'the TERMINAL flickers' }),
    issue(3, 'Third', { labels: [{ id: 'l', name: 'terminal-ui', color: '000' }] }),
    issue(4, 'Unrelated'),
  ];
  it('matches issues by title, body or label, ignoring case', () => {
    expect(filterIssuesBySearch(issues, 'Terminal').map((i) => i.number)).toEqual([1, 2, 3]);
    expect(filterIssuesBySearch(issues, '   ')).toBe(issues);
  });

  const prs = [
    pr(1, 'Fix sync'),
    pr(2, 'B', { body: 'sync again' }),
    pr(3, 'C', { headRefName: 'feat/SYNC' }),
    pr(4, 'D', { author: { login: 'syncbot' } }),
    pr(5, 'E', { labels: [{ id: 1, name: 'sync', color: '0', description: null }] }),
    pr(6, 'F'),
  ];
  it('matches pull requests by title, body, branch, author or label', () => {
    expect(filterPrsBySearch(prs, 'sync').map((p) => p.number)).toEqual([1, 2, 3, 4, 5]);
    expect(filterPrsBySearch(prs, '')).toBe(prs);
  });
});

describe('GitHub list stores', () => {
  it.each([
    ['issues', useIssuesStore],
    ['pull requests', usePullRequestsStore],
    ['releases', useReleasesStore],
  ] as const)('%s: errors clear and each refetch request is distinct', (_name, store) => {
    const before = store.getState().refetchCounter;
    store.getState().setError('offline');
    expect(store.getState().error).toBe('offline');
    store.getState().clearError();
    expect(store.getState().error).toBeNull();
    store.getState().triggerRefetch();
    store.getState().triggerRefetch();
    expect(store.getState().refetchCounter).toBe(before + 2);
  });
});

describe('tikiReleasesStore', () => {
  const rel = (version: string): TikiRelease => ({ version, status: 'active', issues: [], createdAt: 'then' });
  it('updates and deletes by version', () => {
    const s = () => useTikiReleasesStore.getState();
    s().setReleases([rel('v1')]);
    s().addRelease(rel('v2'));
    s().updateRelease('v1', { status: 'shipped' });
    expect(s().releases[0].status).toBe('shipped');
    expect(s().releases[0].updatedAt).toBeTruthy();
    expect(s().releases[1]).toEqual(rel('v2'));
    s().deleteRelease('v1');
    expect(s().releases.map((r) => r.version)).toEqual(['v2']);
  });

  it('tracks loading, errors and the time of the last read', () => {
    const s = () => useTikiReleasesStore.getState();
    s().setLoading(true);
    s().setError('no .tiki');
    s().setLastFetched('2026-01-01');
    expect(s()).toMatchObject({ isLoading: true, error: 'no .tiki', lastFetched: '2026-01-01' });
    s().setLoading(false);
    s().clearError();
    expect(s()).toMatchObject({ isLoading: false, error: null });
  });
});

describe('layoutStore', () => {
  it('collapses panels independently and resets', () => {
    const s = () => useLayoutStore.getState();
    s().setCollapsed('sidebar', true);
    s().setActiveView('kanban');
    s().setPanelSizes({ sidebar: 10, main: 80, detail: 10 });
    expect(s().collapsedPanels).toEqual({ sidebar: true, detail: false });
    s().resetLayout();
    expect(s()).toMatchObject({
      activeView: 'terminal',
      collapsedPanels: { sidebar: false, detail: false },
      panelSizes: { sidebar: 15, main: 65, detail: 20 },
    });
  });
});

describe('settingsStore', () => {
  const s = () => useSettingsStore.getState();
  beforeEach(() => s().resetAll());

  it('an update merges into its section; a section reset leaves the others', () => {
    s().updateTerminal({ fontSize: 20 });
    s().updateGitHub({ focusRefresh: false });
    expect(s().terminal).toEqual({ ...DEFAULT_TERMINAL_SETTINGS, fontSize: 20 });
    s().resetTerminal();
    expect(s().terminal).toEqual(DEFAULT_TERMINAL_SETTINGS);
    expect(s().github.focusRefresh).toBe(false);
    s().resetGitHub();
    expect(s().github).toEqual(DEFAULT_GITHUB_SETTINGS);
  });

  it('resetAll restores every section', () => {
    const before = structuredClone(JSON.parse(JSON.stringify(s())));
    s().updateAppearance({ theme: 'light' });
    s().updateWorkflow({ defaultModel: 'opus' });
    s().updateNotifications({ enabled: false });
    s().resetAll();
    expect(JSON.parse(JSON.stringify(s()))).toEqual(before);
  });
});

describe('requestRepoVisibility', () => {
  it('resolves with the choice and closes the dialog', async () => {
    const answer = requestRepoVisibility('demo');
    expect(useCreateRepoDialogStore.getState()).toMatchObject({ open: true, projectName: 'demo' });
    useCreateRepoDialogStore.getState().choose('private');
    await expect(answer).resolves.toBe('private');
    expect(useCreateRepoDialogStore.getState()).toMatchObject({ open: false, resolver: null });
    useCreateRepoDialogStore.getState().choose('public'); // a late second click
    expect(useCreateRepoDialogStore.getState()).toMatchObject({ open: false, resolver: null });
    await expect(answer).resolves.toBe('private');
  });

  it('a second request cancels the first instead of leaving it hanging', async () => {
    const first = requestRepoVisibility('a');
    const second = requestRepoVisibility('b');
    await expect(first).resolves.toBeNull();
    useCreateRepoDialogStore.getState().choose(null);
    await expect(second).resolves.toBeNull();
  });
});

describe('tikiSyncStatusStore', () => {
  it('keeps invalid entries and warnings, and shares one empty list once they clear', () => {
    const s = () => useTikiSyncStatusStore.getState();
    s().reset();
    const empty = s().warnings;
    s().setInvalidWork([{ key: 'issue:1', error: 'bad' }], ['odd field']);
    expect(s()).toMatchObject({ invalidWork: [{ key: 'issue:1' }], warnings: ['odd field'] });
    s().setInvalidWork([], []);
    expect(s().warnings).toBe(empty);
  });
});

describe('selectionStore without a project', () => {
  it('keeps the selection under "default"', () => {
    useSelectionStore.getState().toggle(4);
    expect(useSelectionStore.getState().selectedByProject.default).toEqual(new Set([4]));
  });
});
