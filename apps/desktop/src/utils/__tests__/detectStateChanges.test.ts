import { beforeEach, describe, expect, it, vi } from 'vitest';

const addToast = vi.hoisted(() => vi.fn());
vi.mock('../../stores', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores')>()),
  useToastStore: { getState: () => ({ addToast }) },
}));

import type { WorkContext } from '../../components/work';
import { detectStateChanges, normalizeRecentReleases, EMPTY_RECENT_RELEASES, type TikiState } from '../tikiStateSync';

const issue = (number: number, extra: object = {}) =>
  ({
    type: 'issue', issue: { number, title: 't' }, status: 'executing', pipelineStep: 'EXECUTE',
    createdAt: '', lastActivity: '', ...extra,
  }) as unknown as WorkContext;
const state = (work: WorkContext[], recentIssues: Array<{ number: number; completedAt: string }> = []): TikiState => ({
  schemaVersion: 1,
  activeWork: Object.fromEntries(work.map((w) => [`issue:${(w as { issue: { number: number } }).issue.number}`, w])),
  history: { recentIssues },
});
const toasts = () => addToast.mock.calls.map((c) => c[0]);
const phase = (current: number, status = 'executing') => ({ phase: { current, total: 5, status } });

beforeEach(() => addToast.mockClear());

describe('detectStateChanges', () => {
  it('is silent on first load, on an unchanged state and for newly added work', () => {
    detectStateChanges(null, state([issue(1)]));
    detectStateChanges(state([issue(1)]), null);
    detectStateChanges(state([issue(1)]), state([issue(1), issue(2)]));
    expect(toasts()).toEqual([]);
  });

  it.each([
    ['completed', 'Issue #1 completed', 'success'],
    ['failed', 'Issue #1 failed', 'error'],
    ['shipping', 'Shipping issue #1...', 'info'],
  ])('announces a move to %s', (status, message, type) => {
    detectStateChanges(state([issue(1)]), state([issue(1, { status })]));
    expect(addToast.mock.calls.map((c) => c.slice(0, 2))).toEqual([[message, type]]);
  });

  it('announces a passed audit', () => {
    detectStateChanges(state([issue(1, { pipelineStep: 'AUDIT' })]), state([issue(1)]));
    expect(toasts()).toEqual(['Audit passed']);
  });

  // phase.current is written when a phase STARTS, so 1 -> 2 means phase 1 is done.
  it('names the phase that finished, not the one that just started', () => {
    detectStateChanges(state([issue(1, phase(1))]), state([issue(1, phase(2))]));
    expect(toasts()).toEqual(['Phase 1/5 completed']);
  });

  it('says nothing when the phase number goes back (a re-plan)', () => {
    detectStateChanges(state([issue(1, phase(3))]), state([issue(1, phase(1))]));
    expect(toasts()).toEqual([]);
  });

  it('announces "shipped" when the issue left activeWork for history', () => {
    detectStateChanges(state([issue(1)]), state([], [{ number: 1, completedAt: 'now' }]));
    expect(toasts()).toEqual(['Issue #1 shipped']);
  });

  it('does not claim an issue shipped when it was removed by hand', () => {
    detectStateChanges(state([issue(1)]), state([]));
    expect(toasts()).toEqual([]);
  });

  it('an old history record does not make a removed re-worked issue "shipped"', () => {
    const old = [{ number: 1, completedAt: 'last month' }];
    detectStateChanges(state([issue(1)], old), state([], old));
    expect(toasts()).toEqual([]);
    detectStateChanges(state([issue(1)], old), state([], [{ number: 1, completedAt: 'now' }]));
    expect(toasts()).toEqual(['Issue #1 shipped']);
  });
});

describe('normalizeRecentReleases', () => {
  it('fills in missing issues and returns one stable empty list', () => {
    expect(normalizeRecentReleases([{ version: 'v1', completedAt: 'x' }, { version: 'v2', completedAt: 'y', issues: [1], tag: 'v2' }])).toEqual([
      { version: 'v1', completedAt: 'x', issues: [] },
      { version: 'v2', completedAt: 'y', issues: [1], tag: 'v2' },
    ]);
    expect(normalizeRecentReleases(undefined)).toBe(EMPTY_RECENT_RELEASES);
    expect(normalizeRecentReleases([])).toBe(EMPTY_RECENT_RELEASES);
  });
});

describe('detectStateChanges: other moves', () => {
  it('says nothing about a pause, a step without a message or a release', () => {
    detectStateChanges(state([issue(1)]), state([issue(1, { status: 'paused' })]));
    detectStateChanges(state([issue(1, { pipelineStep: 'PLAN' })]), state([issue(1, { pipelineStep: 'AUDIT' })]));
    const release = (status: string) =>
      ({ ...state([]), activeWork: { 'release:v1': { type: 'release', release: { version: 'v1' }, status } as unknown as WorkContext } });
    detectStateChanges(release('executing'), release('completed'));
    expect(toasts()).toEqual([]);
  });
});
