import { describe, it, expect } from 'vitest';
import {
  boardColumnOf,
  buildBoardColumns,
  deriveExecuteProgress,
  deriveIssueListBadge,
  deriveWorkCardView,
  getResumeAction,
  missingActiveWorkIssueNumbers,
  unionActiveWorkIssues,
  type ActiveWorkLike,
  type BoardHistory,
} from '../workDisplay';
import type { GitHubIssue } from '../../stores';

function gh(number: number, state: 'OPEN' | 'CLOSED', title = `Issue ${number}`): GitHubIssue {
  return {
    number,
    title,
    state,
    body: '',
    labels: [],
    url: `https://github.com/o/r/issues/${number}`,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  };
}

const EMPTY_HISTORY: BoardHistory = { recentIssues: [], recentReleases: [] };

describe('unionActiveWorkIssues / missingActiveWorkIssueNumbers (#310)', () => {
  const activeWork: ActiveWorkLike = {
    'issue:1': { type: 'issue', status: 'executing', issue: { number: 1, title: 'One' } },
    'issue:2': { type: 'issue', status: 'planning', issue: { number: 2, title: 'Two' } },
    'release:v1': { type: 'release', status: 'executing' },
  };

  it('lists activeWork issues the fetched list lacks', () => {
    expect(missingActiveWorkIssueNumbers([gh(1, 'OPEN')], activeWork)).toEqual([2]);
    expect(missingActiveWorkIssueNumbers([], null)).toEqual([]);
  });

  it('adds backfilled issues, else a placeholder whose GitHub state is unknown', () => {
    const union = unionActiveWorkIssues([gh(1, 'OPEN')], activeWork, null);
    expect(union.map((i) => i.number)).toEqual([1, 2]);
    expect(union[1]).toMatchObject({ number: 2, title: 'Two', state: 'UNKNOWN' });

    const withBackfill = unionActiveWorkIssues([gh(1, 'OPEN')], activeWork, { 2: gh(2, 'CLOSED') });
    expect(withBackfill[1].state).toBe('CLOSED');
  });
});

describe('buildBoardColumns (#310)', () => {
  it('an issue executing locally but closed on GitHub keeps its card in Execute, with the anomaly', () => {
    const activeWork: ActiveWorkLike = {
      'issue:42': { type: 'issue', status: 'executing', pipelineStep: 'EXECUTE', issue: { number: 42 } },
    };
    // Open-only fetch: #42 is not in it. The by-number backfill says CLOSED.
    const board = buildBoardColumns({
      issues: [gh(7, 'OPEN')],
      activeWork,
      history: EMPTY_HISTORY,
      backfill: { 42: gh(42, 'CLOSED') },
    });
    expect(boardColumnOf(board, 42)).toBe('execute');
    const card = board.execute.find((c) => c.issue.number === 42)!;
    expect(card.display.badge).toBe('Closed');
    expect(card.display.anomalyKind).toBe('github-closed-in-flight');
    expect(boardColumnOf(board, 7)).toBe('open');
  });

  it('before the backfill lands, the placeholder card still renders (no badge guess, no anomaly)', () => {
    const board = buildBoardColumns({
      issues: [],
      activeWork: { 'issue:42': { type: 'issue', status: 'executing', issue: { number: 42, title: 'T' } } },
      history: EMPTY_HISTORY,
    });
    expect(boardColumnOf(board, 42)).toBe('execute');
    expect(board.execute[0].display.anomaly).toBeUndefined();
  });

  it('a completed-status entry missing from history still renders a Completed card', () => {
    const board = buildBoardColumns({
      issues: [],
      activeWork: { 'issue:9': { type: 'issue', status: 'completed', issue: { number: 9, title: 'Done' } } },
      history: EMPTY_HISTORY,
      backfill: { 9: gh(9, 'CLOSED', 'Done') },
    });
    expect(boardColumnOf(board, 9)).toBe('completed');
    expect(board.completed[0].display.label).toBe('Completed');
  });

  it('a completed entry whose GitHub issue is still open renders in Completed with the anomaly', () => {
    const board = buildBoardColumns({
      issues: [gh(9, 'OPEN')],
      activeWork: { 'issue:9': { type: 'issue', status: 'completed', issue: { number: 9 } } },
      history: EMPTY_HISTORY,
    });
    expect(boardColumnOf(board, 9)).toBe('completed');
    expect(board.completed[0].display.anomalyKind).toBe('github-open-while-done');
  });

  it('history-only issues show in Completed once; untracked closed issues stay off the board', () => {
    const board = buildBoardColumns({
      issues: [gh(5, 'CLOSED'), gh(6, 'CLOSED')],
      activeWork: {},
      history: { recentIssues: [{ number: 5, title: 'Five', completedAt: '2026-01-02T00:00:00.000Z' }], recentReleases: [] },
    });
    expect(board.completed.map((c) => c.issue.number)).toEqual([5]);
    expect(boardColumnOf(board, 6)).toBeNull();
  });

  it('keeps #304: a shipped issue worked on again is in its in-flight column, not Completed', () => {
    const board = buildBoardColumns({
      issues: [gh(42, 'OPEN')],
      activeWork: { 'issue:42': { type: 'issue', status: 'reviewing', issue: { number: 42 } } },
      history: { recentIssues: [{ number: 42, completedAt: '2026-01-02T00:00:00.000Z' }], recentReleases: [] },
    });
    expect(boardColumnOf(board, 42)).toBe('review');
    expect(board.completed).toEqual([]);
  });

  it('each card appears exactly once and filters apply per column kind', () => {
    const board = buildBoardColumns({
      issues: [gh(1, 'OPEN', 'alpha'), gh(2, 'OPEN', 'beta')],
      activeWork: { 'issue:2': { type: 'issue', status: 'planning', issue: { number: 2 } } },
      history: { recentIssues: [{ number: 3, title: 'gamma', completedAt: '2026-01-02T00:00:00.000Z' }], recentReleases: [] },
      include: (i) => i.title !== 'alpha',
      includeCompleted: (i) => i.title !== 'gamma',
    });
    const all = Object.values(board).flat().map((c) => c.issue.number);
    expect(all).toEqual([2]);
  });
});

describe('deriveExecuteProgress (#246)', () => {
  it('plan file wins over a stale activeWork.phase pointer', () => {
    const p = deriveExecuteProgress(
      [{ status: 'completed' }, { status: 'completed' }, { status: 'executing' }, { status: 'pending' }],
      { current: 1, total: 4, status: 'executing' },
    );
    expect(p).toEqual({
      done: 2,
      total: 4,
      segments: ['completed', 'completed', 'running', 'pending'],
      source: 'plan',
    });
  });

  it('skipped counts as done; failed does not', () => {
    const p = deriveExecuteProgress([{ status: 'skipped' }, { status: 'failed' }], null);
    expect(p).toMatchObject({ done: 1, total: 2, segments: ['completed', 'failed'] });
  });

  it('falls back to the state pointer only without a plan; null with neither', () => {
    expect(deriveExecuteProgress(null, { current: 2, total: 3, status: 'executing' })).toEqual({
      done: 1,
      total: 3,
      segments: ['completed', 'running', 'pending'],
      source: 'state',
    });
    expect(deriveExecuteProgress([], null)).toBeNull();
    expect(deriveExecuteProgress(null, { current: 0, total: 0 })).toBeNull();
  });
});

describe('deriveWorkCardView (Active Work sidebar, #310)', () => {
  it('derives through the selector with GitHub + history, not raw status', () => {
    const view = deriveWorkCardView({
      workId: 'issue:42',
      work: { type: 'issue', status: 'executing', pipelineStep: 'EXECUTE', issue: { number: 42 } },
      githubIssueState: 'CLOSED',
      history: null,
    });
    expect(view.display.anomalyKind).toBe('github-closed-in-flight');
    expect(view.display.badge).toBe('Closed');
    expect(view.fix).toMatchObject({ kind: 'open-issue' });
    expect(view.statusClass).toBe('executing');
    expect(view.statusText).toBe('Executing');
  });

  it('uses the step label while in flight (AUDIT inside planning) and the display label otherwise', () => {
    expect(
      deriveWorkCardView({
        workId: 'issue:1',
        work: { type: 'issue', status: 'planning', pipelineStep: 'AUDIT', issue: { number: 1 } },
        githubIssueState: 'OPEN',
      }).statusText,
    ).toBe('Auditing');
    const paused = deriveWorkCardView({
      workId: 'issue:1',
      work: { type: 'issue', status: 'paused', pipelineStep: 'EXECUTE', issue: { number: 1 } },
      githubIssueState: 'OPEN',
    });
    expect(paused.statusText).toBe('Paused');
    expect(paused.statusClass).toBe('paused');
  });

  it('EXECUTE N/M comes from the plan file', () => {
    const view = deriveWorkCardView({
      workId: 'issue:1',
      work: {
        type: 'issue',
        status: 'executing',
        issue: { number: 1 },
        phase: { current: 2, total: 4, status: 'executing' },
      },
      planPhases: [{ status: 'completed' }, { status: 'executing' }, { status: 'pending' }, { status: 'pending' }],
    });
    expect(view.progress).toMatchObject({ done: 1, total: 4, source: 'plan' });
    expect(view.isActivelyRunning).toBe(true);
    expect(view.resumeAction).toEqual({ label: 'Resume', command: '/tiki:execute 1' });
  });

  it('releases derive from status alone and get no issue actions', () => {
    const view = deriveWorkCardView({ workId: 'release:v1', work: { type: 'release', status: 'executing' } });
    expect(view.statusText).toBe('Executing');
    expect(view.progress).toBeNull();
    expect(view.resumeAction).toBeNull();
    expect(view.fix).toBeNull();
  });
});

describe('getResumeAction (moved from WorkProgressCard)', () => {
  it('routes by status and step', () => {
    expect(getResumeAction('pending', undefined, 3)).toEqual({ label: 'Start', command: '/tiki:get 3' });
    expect(getResumeAction('planning', 'AUDIT', 3)?.command).toBe('/tiki:audit 3');
    expect(getResumeAction('failed', 'SHIP', 3)?.label).toBe('Retry Ship');
    expect(getResumeAction('completed', 'SHIP', 3)).toBeNull();
  });
});

describe('deriveIssueListBadge (issue list, #310)', () => {
  it('tracked issue: derived label, anomaly and plan N/M', () => {
    const b = deriveIssueListBadge({
      issue: { number: 4, state: 'CLOSED' },
      work: { type: 'issue', status: 'executing', issue: { number: 4 } },
      planPhases: [{ status: 'completed' }, { status: 'pending' }],
    });
    expect(b.trackedLabel).toBe('Executing');
    expect(b.display.anomalyKind).toBe('github-closed-in-flight');
    expect(b.progress).toMatchObject({ done: 1, total: 2 });
  });

  it('untracked issue: no tracked label, no progress', () => {
    const b = deriveIssueListBadge({ issue: { number: 4, state: 'OPEN' } });
    expect(b.trackedLabel).toBeUndefined();
    expect(b.progress).toBeNull();
    expect(b.display.column).toBe('open');
  });
});

describe('incomplete activeWork entries', () => {
  it('takes the number from the key when the issue object is missing, and skips a key without one', () => {
    const activeWork: ActiveWorkLike = {
      'issue:12': { type: 'issue', status: 'executing' },
      'issue:3': { type: 'issue', status: 'planning' },
      'issue:abc': { type: 'issue', status: 'planning' },
    };
    expect(missingActiveWorkIssueNumbers([], activeWork)).toEqual([3, 12]);
    const cards = unionActiveWorkIssues([], activeWork);
    expect(cards.map((c) => c.title)).toEqual(['Issue #12', 'Issue #3']);
  });

  it('without activeWork the union is just the fetched issues', () => {
    expect(unionActiveWorkIssues([gh(1, 'OPEN')], null).map((i) => i.number)).toEqual([1]);
  });

  it('a phase pointer without a position or status counts nothing as done', () => {
    expect(deriveExecuteProgress(null, { total: 2 })).toMatchObject({ done: 0, segments: ['pending', 'pending'] });
    expect(deriveExecuteProgress(null, { current: 1, total: 2 })?.segments).toEqual(['pending', 'pending']);
  });

  it.each([
    ['failed', 'failed'],
    ['completed', 'completed'],
    ['skipped', 'completed'],
    ['pending', 'pending'],
  ])('the current phase, %s in state.json, shows as %s', (status, segment) => {
    expect(deriveExecuteProgress(null, { current: 1, total: 1, status })?.segments).toEqual([segment]);
  });

  it.each([
    ['GET', '/tiki:get 3'],
    ['PLAN', '/tiki:plan 3'],
    ['AUDIT', '/tiki:audit 3'],
    ['EXECUTE', '/tiki:execute 3'],
  ])('a failure at %s retries with %s', (step, command) => {
    expect(getResumeAction('failed', step, 3)).toEqual({ label: 'Retry', command });
  });
});
