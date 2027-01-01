import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';

/**
 * Hooks that are all effect. There is no DOM in this test environment and
 * server rendering skips effects, so useEffect queues them and runHook runs
 * them after the render, keeping their cleanups.
 */
const m = vi.hoisted(() => ({
  effects: [] as Array<() => void | (() => void)>,
  cleanups: [] as Array<() => void>,
  invoke: vi.fn(),
  emit: null as null | ((payload: object) => Promise<void>),
  unlisten: vi.fn(),
}));
vi.mock('react', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react')>()),
  useEffect: (effect: () => void | (() => void)) => void m.effects.push(effect),
}));
vi.mock('@tauri-apps/api/core', () => ({ invoke: m.invoke }));
vi.mock('@tauri-apps/api/event', () => ({
  listen: vi.fn(async (_name: string, handler: (e: { payload: object }) => Promise<void>) => {
    m.emit = (payload) => handler({ payload });
    return m.unlisten;
  }),
}));

import type { WorkContext } from '../../components/work';
import {
  useIssuesStore, useProjectsStore, usePullRequestsStore, useReleasesStore, useResearchStore, useSettingsStore,
  useTikiReleasesStore, useTikiStateStore, useTikiSyncStatusStore, useToastStore,
} from '../../stores';
import { resetTikiRequestTracking, type TikiState } from '../../utils/tikiStateSync';
import { useActiveWorkSources, useActiveWorkSourcesStore } from '../useActiveWorkSources';
import { useGithubFreshness } from '../useGithubFreshness';
import { useStaleWorkDetection } from '../useStaleWorkDetection';
import { useTikiFileSync } from '../useTikiFileSync';

/** Runs a hook once, effects included. */
function runHook(hook: () => unknown) {
  function Probe() {
    hook();
    return null;
  }
  renderToStaticMarkup(<Probe />);
  for (const effect of m.effects.splice(0)) {
    const cleanup = effect();
    if (cleanup) m.cleanups.push(cleanup);
  }
}
const unmount = () => m.cleanups.splice(0).forEach((fn) => fn());

const issue = (number: number, extra: object = {}) =>
  ({
    type: 'issue', issue: { number, title: 't' }, status: 'executing', pipelineStep: 'EXECUTE',
    createdAt: '2026-01-01T00:00:00Z', lastActivity: '2026-01-01T00:00:00Z', ...extra,
  }) as unknown as WorkContext;
const stateWith = (...numbers: number[]): TikiState => ({
  schemaVersion: 1,
  activeWork: Object.fromEntries(numbers.map((n) => [`issue:${n}`, issue(n)])),
});
const refetches = () =>
  [useIssuesStore, usePullRequestsStore, useReleasesStore].map((s) => s.getState().refetchCounter);
const toasts = () => useToastStore.getState().toasts.map((t) => t.message);

let win: EventTarget;
let doc: EventTarget & { visibilityState: string };
beforeEach(() => {
  vi.useFakeTimers({ now: new Date('2026-01-02T06:00:00Z') });
  win = Object.assign(new EventTarget(), {
    setInterval: (fn: () => void, ms: number) => setInterval(fn, ms),
    clearInterval: (id: ReturnType<typeof setInterval>) => clearInterval(id),
  });
  doc = Object.assign(new EventTarget(), { visibilityState: 'visible' });
  vi.stubGlobal('window', win);
  vi.stubGlobal('document', doc);
  vi.spyOn(console, 'error').mockImplementation(() => {});
  m.invoke.mockReset().mockResolvedValue(null);
  m.unlisten.mockReset();
  m.emit = null;
  resetTikiRequestTracking();
  useToastStore.getState().clearAll();
  useTikiSyncStatusStore.getState().reset();
  useTikiStateStore.setState({ activeWork: {}, planNonces: {}, recentIssues: [], recentReleases: [] });
  useIssuesStore.setState({ refetchCounter: 0 });
  usePullRequestsStore.setState({ refetchCounter: 0 });
  useReleasesStore.setState({ refetchCounter: 0 });
});
afterEach(() => {
  unmount();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('useTikiFileSync', () => {
  const mount = (path: string | null = 'C:/p', prev: TikiState | null = null) => {
    const args = {
      activeProjectPath: path,
      prevStateRef: { current: prev },
      setState: vi.fn(),
      bumpDetailRefresh: vi.fn(),
      onStateChange: vi.fn(),
    };
    runHook(() => useTikiFileSync(args));
    return args;
  };
  const respond = (answers: Record<string, unknown>) =>
    m.invoke.mockImplementation(async (cmd: string) => {
      const a = answers[cmd];
      if (a instanceof Error) throw a;
      return a ?? null;
    });

  it('does nothing without a project', () => {
    mount(null);
    expect(m.emit).toBeNull();
    expect(m.invoke).not.toHaveBeenCalled();
  });

  it('a state event updates the board, the caller and the previous-state ref', async () => {
    const prev = stateWith(1);
    const next = stateWith(1, 2);
    respond({ get_state: next });
    const args = mount('C:/p', prev);
    await m.emit!({ type: 'stateChanged' });
    expect(Object.keys(useTikiStateStore.getState().activeWork)).toEqual(['issue:1', 'issue:2']);
    expect(args.setState).toHaveBeenCalledWith(next);
    expect(args.onStateChange).toHaveBeenCalledWith(prev, next);
    expect(args.prevStateRef.current).toBe(next);
    expect(args.bumpDetailRefresh).toHaveBeenCalledOnce();
  });

  it('a shipped issue toasts and refetches issues and pull requests once', async () => {
    respond({
      get_state: { schemaVersion: 1, activeWork: {}, history: { recentIssues: [{ number: 1, completedAt: 'now' }] } },
    });
    mount('C:/p', stateWith(1));
    await m.emit!({ type: 'stateChanged' });
    expect(toasts()).toEqual(['Issue #1 shipped']);
    vi.advanceTimersByTime(500);
    expect(refetches()).toEqual([1, 1, 0]);
  });

  it('a shipped release refetches the GitHub releases too', async () => {
    respond({
      get_state: { schemaVersion: 1, activeWork: {}, history: { recentReleases: [{ version: 'v1', completedAt: 'now' }] } },
    });
    const release = { type: 'release', release: { version: 'v1' }, status: 'shipping', createdAt: '' } as unknown as WorkContext;
    mount('C:/p', { schemaVersion: 1, activeWork: { 'release:v1': release } });
    await m.emit!({ type: 'stateChanged' });
    vi.advanceTimersByTime(500);
    expect(refetches()).toEqual([1, 1, 1]);
  });

  it('the poll reloads only what moved on disk', async () => {
    const fp = { exists: true, state: 'a', plans: 'a', releases: 'a', research: 'a' };
    const reads = () => m.invoke.mock.calls.map((c) => c[0]).filter((c) => c !== 'get_tiki_fingerprint');
    respond({ get_tiki_fingerprint: fp });
    mount();
    await vi.advanceTimersByTimeAsync(0);
    for (const [part, command] of [['state', 'get_state'], ['releases', 'load_tiki_releases'], ['research', 'list_research_docs']] as const) {
      m.invoke.mockClear();
      respond({ get_tiki_fingerprint: { ...fp, [part]: 'b' } });
      await vi.advanceTimersByTimeAsync(15_000);
      expect(reads()).toEqual([command]);
      respond({ get_tiki_fingerprint: fp });
      await vi.advanceTimersByTimeAsync(15_000);
    }
  });

  it('a plan event without an issue number changes nothing', async () => {
    mount();
    await vi.advanceTimersByTimeAsync(0);
    const before = useTikiStateStore.getState().planNonces;
    await m.emit!({ type: 'planChanged' });
    expect(useTikiStateStore.getState().planNonces).toBe(before);
  });

  it('a failed read keeps the last board and marks it stale', async () => {
    respond({ get_state: stateWith(1) });
    const args = mount();
    await m.emit!({ type: 'stateChanged' });
    respond({ get_state: new Error('locked') });
    await m.emit!({ type: 'stateChanged' });
    expect(Object.keys(useTikiStateStore.getState().activeWork)).toEqual(['issue:1']);
    expect(useTikiSyncStatusStore.getState().failures).toHaveProperty('state');
    expect(args.setState).toHaveBeenCalledOnce();
  });

  it('reloads releases with the archived ones (#258) and research docs', async () => {
    const releases = [{ version: 'v1', status: 'shipped', issues: [], createdAt: '' }];
    respond({ load_tiki_releases: releases, list_research_docs: [{ filename: 'a.md' }] });
    mount();
    await m.emit!({ type: 'releaseChanged' });
    await m.emit!({ type: 'researchChanged' });
    expect(m.invoke.mock.calls.find((c) => c[0] === 'load_tiki_releases')![1]).toMatchObject({ includeArchived: true });
    expect(useTikiReleasesStore.getState().releases).toEqual(releases);
    expect(useResearchStore.getState().docs).toEqual([{ filename: 'a.md' }]);
  });

  it('a plan event bumps only that issue; a rescan re-reads everything', async () => {
    respond({ get_state: stateWith(1), load_tiki_releases: [], list_research_docs: [] });
    mount();
    await vi.advanceTimersByTimeAsync(0); // the resync takes its first baseline
    useTikiStateStore.setState({ planNonces: {} });
    m.invoke.mockClear();
    await m.emit!({ type: 'planChanged', issueNumber: 5 });
    expect(useTikiStateStore.getState().planNonces).toEqual({ 5: 1 });
    expect(m.invoke).not.toHaveBeenCalled();
    await m.emit!({ type: 'rescan' });
    expect(m.invoke.mock.calls.map((c) => c[0])).toEqual(
      expect.arrayContaining(['get_state', 'load_tiki_releases', 'list_research_docs']),
    );
    expect(useTikiStateStore.getState().planNonces).toEqual({ 1: 1, 5: 2 });
  });

  it('stops listening on unmount', async () => {
    mount();
    unmount();
    await vi.advanceTimersByTimeAsync(0);
    expect(m.unlisten).toHaveBeenCalledOnce();
    m.invoke.mockClear();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(m.invoke).not.toHaveBeenCalled();
  });
});

describe('useGithubFreshness', () => {
  const settings = (github: object) =>
    Object.assign(useSettingsStore.getInitialState(), {
      github: { ...useSettingsStore.getInitialState().github, focusRefresh: true, pollIntervalSeconds: 0, ...github },
    });

  it('focus and tab-visible refresh every list once per burst', () => {
    settings({});
    const bump = vi.fn();
    runHook(() => useGithubFreshness(bump));
    win.dispatchEvent(new Event('focus'));
    doc.dispatchEvent(new Event('visibilitychange'));
    vi.advanceTimersByTime(500);
    expect(refetches()).toEqual([1, 1, 1]);
    expect(bump).toHaveBeenCalled();
  });

  it('stays quiet while hidden, when switched off, and after unmount', () => {
    settings({});
    runHook(() => useGithubFreshness(() => {}));
    doc.visibilityState = 'hidden';
    win.dispatchEvent(new Event('focus'));
    unmount();
    doc.visibilityState = 'visible';
    win.dispatchEvent(new Event('focus'));
    settings({ focusRefresh: false });
    runHook(() => useGithubFreshness(() => {}));
    win.dispatchEvent(new Event('focus'));
    vi.advanceTimersByTime(500);
    expect(refetches()).toEqual([0, 0, 0]);
  });

  it('polls no faster than once a minute', async () => {
    settings({ pollIntervalSeconds: 5 });
    runHook(() => useGithubFreshness(() => {}));
    await vi.advanceTimersByTimeAsync(59_000);
    expect(m.invoke).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(m.invoke).toHaveBeenCalledWith('fetch_rate_limit_status', { projectPath: null });
  });

  it('a poll is skipped when the API budget is nearly spent, but not when the budget is unknown', async () => {
    settings({ pollIntervalSeconds: 60 });
    m.invoke.mockResolvedValueOnce({ core: { limit: 5000, remaining: 10 } }).mockRejectedValueOnce(new Error('offline'));
    runHook(() => useGithubFreshness(() => {}));
    await vi.advanceTimersByTimeAsync(61_000);
    expect(refetches()).toEqual([0, 0, 0]);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(refetches()).toEqual([1, 1, 1]);
  });

  it('settings saved before focus refresh existed count as on', () => {
    settings({ focusRefresh: undefined });
    runHook(() => useGithubFreshness(() => {}));
    win.dispatchEvent(new Event('focus'));
    vi.advanceTimersByTime(500);
    expect(refetches()).toEqual([1, 1, 1]);
  });
});

describe('useStaleWorkDetection', () => {
  it('warns once per stale issue, not on every check', () => {
    runHook(() => useStaleWorkDetection({ 'issue:1': issue(1) }, 24));
    expect(toasts()).toEqual(['Issue #1 has been executing for 30h with no activity']);
    useToastStore.getState().clearAll();
    vi.advanceTimersByTime(900_000);
    expect(toasts()).toEqual([]);
  });
});

describe('useActiveWorkSources', () => {
  it('fetches missing issues and plans once, and drops answers from another project', async () => {
    const seed = { projects: [{ id: 'p', name: 'P', path: 'C:/p', addedAt: '' }], activeProjectId: 'p' };
    useProjectsStore.setState(seed);
    Object.assign(useProjectsStore.getInitialState(), seed);
    Object.assign(useTikiStateStore.getInitialState(), { activeWork: { 'issue:9': issue(9) } });
    const phases = [{ number: 1, title: 'a', status: 'pending' }];
    m.invoke.mockImplementation(async (cmd: string) => (cmd === 'get_plan' ? { phases } : { number: 9, title: 'Closed', state: 'CLOSED' }));
    runHook(useActiveWorkSources);
    runHook(useActiveWorkSources);
    await vi.advanceTimersByTimeAsync(0);
    expect(m.invoke.mock.calls.map((c) => c[0]).sort()).toEqual(['fetch_github_issue_by_number', 'get_plan']);
    const s = useActiveWorkSourcesStore.getState();
    expect(s.issues[9].state).toBe('CLOSED');
    expect(s.plans[9]).toEqual(phases);
    s.setPlan('C:/other', 9, null);
    s.setIssue('C:/other', { ...s.issues[9], number: 10 });
    expect(useActiveWorkSourcesStore.getState().plans[9]).toEqual(phases);
    expect(useActiveWorkSourcesStore.getState().issues[10]).toBeUndefined();
    s.setPlan('C:/p', 9, []);
    expect(useActiveWorkSourcesStore.getState().plans[9]).toBeUndefined();
  });
});

describe('useActiveWorkSources without data', () => {
  const seed = (activeProjectId: string | null, activeWork: object) => {
    Object.assign(useProjectsStore.getInitialState(), { projects: [{ id: 'q', name: 'Q', path: 'C:/q', addedAt: '' }], activeProjectId });
    useProjectsStore.setState(useProjectsStore.getInitialState());
    Object.assign(useTikiStateStore.getInitialState(), { activeWork });
  };

  it('a plan that cannot be read leaves the issue without phases', async () => {
    seed('q', { 'issue:5': issue(5) });
    m.invoke.mockRejectedValue(new Error('no file'));
    runHook(useActiveWorkSources);
    useActiveWorkSourcesStore.getState().setPlan('C:/q', 5, [{ number: 1, title: 'a', status: 'pending' }] as never);
    await vi.advanceTimersByTimeAsync(0);
    expect(useActiveWorkSourcesStore.getState().plans[5]).toBeUndefined();
  });

  it('a release alone asks for no plan', () => {
    seed('q', { 'release:v1': { type: 'release', release: { version: 'v1' }, status: 'executing' } });
    runHook(useActiveWorkSources);
    expect(m.invoke).not.toHaveBeenCalled();
  });

  it('without a project nothing is read from disk', () => {
    seed(null, { 'issue:6': issue(6) });
    runHook(useActiveWorkSources);
    expect(m.invoke.mock.calls.filter((c) => c[1]?.tikiPath)).toEqual([]);
  });
});
