/// <reference types="node" />
import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

import {
  boardColumnOf,
  buildBoardColumns,
  deriveIssueListBadge,
  deriveWorkCardView,
  issueNumberOfWork,
  missingActiveWorkIssueNumbers,
  type ActiveWorkEntryLike,
} from '../workDisplay';
import type { CompletedIssue, CompletedRelease, GitHubIssue } from '../../stores';

/**
 * Sidebar / kanban agreement over every golden tiki-workspaces fixture (#310).
 *
 * For each fixture this builds what the desktop would show from the same
 * inputs: the Active Work sidebar card (deriveWorkCardView), the issue-list
 * row (deriveIssueListBadge) and the board (buildBoardColumns). GitHub is
 * simulated the way the app sees it: the fetched list is open-only, so every
 * issue the fixture declares closed reaches the board only through the
 * by-number backfill. Every tracked issue must then land on the board exactly
 * once, in the column the sidebar derives, with the same display, and that
 * display must equal the fixture's expected.display (the golden truth the
 * other harness layers pin).
 */

const here = path.dirname(fileURLToPath(import.meta.url));
const FIXTURES = path.resolve(here, '..', '..', '..', '..', '..', 'packages', 'shared', 'fixtures', 'tiki-workspaces');

interface FixtureState {
  activeWork?: Record<string, ActiveWorkEntryLike>;
  history?: { recentIssues?: CompletedIssue[]; recentReleases?: CompletedRelease[] };
}

interface ExpectedIssue {
  githubState: { state: 'open' | 'closed' };
  display: Record<string, unknown>;
  planLocation: 'active' | 'archive' | null;
  phaseProgress: { current: number; total: number } | null;
}

function readJson<T>(file: string): T {
  return JSON.parse(readFileSync(file, 'utf-8')) as T;
}

function ghIssue(number: number, state: 'open' | 'closed'): GitHubIssue {
  return {
    number,
    title: `Issue #${number}`,
    state: state === 'closed' ? 'CLOSED' : 'OPEN',
    body: '',
    labels: [],
    url: `https://github.com/o/r/issues/${number}`,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  };
}

function planPhases(tiki: string, issue: number): { status: string }[] | null {
  for (const file of [
    path.join(tiki, 'plans', `issue-${issue}.json`),
    path.join(tiki, 'plans', 'archive', `issue-${issue}.json`),
  ]) {
    if (existsSync(file)) return readJson<{ phases: { status: string }[] }>(file).phases;
  }
  return null;
}

const FIXTURE_NAMES = readdirSync(FIXTURES).sort();

it('covers every fixture, including closed-in-flight', () => {
  expect(FIXTURE_NAMES.length).toBeGreaterThanOrEqual(11);
  expect(FIXTURE_NAMES).toContain('closed-in-flight');
});

describe.each(FIXTURE_NAMES)('sidebar/kanban agreement: %s', (name: string) => {
  const dir = path.join(FIXTURES, name);
  const tiki = path.join(dir, 'tiki');
  const expected = readJson<{ issues: Record<string, ExpectedIssue> }>(path.join(dir, 'expected.json'));
  const state = readJson<FixtureState>(path.join(tiki, 'state.json'));
  const activeWork = state.activeWork ?? {};
  const history = {
    recentIssues: state.history?.recentIssues ?? [],
    recentReleases: state.history?.recentReleases ?? [],
  };

  // Open-only fetch; closed issues arrive through the by-number backfill.
  const all = Object.entries(expected.issues).map(([num, e]) => ghIssue(Number(num), e.githubState.state));
  const fetched = all.filter((i) => i.state === 'OPEN');
  const missing = missingActiveWorkIssueNumbers(fetched, activeWork);
  const backfill: Record<number, GitHubIssue> = {};
  for (const n of missing) {
    const found = all.find((i) => i.number === n);
    if (found) backfill[n] = found;
  }

  const board = buildBoardColumns({ issues: fetched, activeWork, history, backfill });
  const plans: Record<number, { status: string }[] | null> = {};
  for (const num of Object.keys(expected.issues)) plans[Number(num)] = planPhases(tiki, Number(num));

  const tracked = Object.entries(activeWork)
    .map(([key, work]) => ({ key, work, num: issueNumberOfWork(key, work) }))
    .filter((t): t is { key: string; work: ActiveWorkEntryLike; num: number } => t.num !== null);

  it.each(tracked.map((t) => [t.key, t] as const))('%s: sidebar card and board card agree', (_key, t) => {
    const ghState = (fetched.find((i) => i.number === t.num) ?? backfill[t.num])?.state ?? null;
    const sidebar = deriveWorkCardView({
      workId: t.key,
      work: t.work,
      githubIssueState: ghState,
      history,
      planPhases: plans[t.num] ?? null,
    });

    // On the board exactly once, in the sidebar's column, with the same display.
    const hits = Object.values(board).flat().filter((c) => c.issue.number === t.num);
    expect(hits).toHaveLength(1);
    expect(boardColumnOf(board, t.num)).toBe(sidebar.display.column);
    expect(hits[0].display).toEqual(sidebar.display);

    // The issue list agrees too.
    const listed = deriveIssueListBadge({
      issue: { number: t.num, state: ghState ?? '' },
      work: t.work,
      history,
      planPhases: plans[t.num] ?? null,
    });
    expect(listed.display).toEqual(sidebar.display);

    // And all of them equal the golden expectation.
    const exp = expected.issues[String(t.num)];
    if (exp) expect(sidebar.display).toEqual(exp.display);
  });

  it('sidebar EXECUTE N/M is the plan-derived count the fixture pins (#246)', () => {
    for (const t of tracked) {
      const exp = expected.issues[String(t.num)];
      if (!exp || exp.phaseProgress === null) continue;
      const view = deriveWorkCardView({ workId: t.key, work: t.work, planPhases: plans[t.num] ?? null });
      expect(view.progress?.source).toBe('plan');
      expect({ current: view.progress?.done, total: view.progress?.total }).toEqual(exp.phaseProgress);
    }
  });

  it('every fixture issue that the golden display puts in a board column has a card there', () => {
    for (const [num, exp] of Object.entries(expected.issues)) {
      const n = Number(num);
      const isTracked = tracked.some((t) => t.num === n);
      const inHistory =
        history.recentIssues.some((i) => i.number === n) ||
        history.recentReleases.some((r) => (r.issues ?? []).includes(n));
      // Untracked, history-less closed issues are deliberately off the board.
      if (!isTracked && !inHistory && exp.display.column === 'completed') continue;
      expect(boardColumnOf(board, n), `#${n}`).toBe(exp.display.column);
    }
  });
});

describe('closed-in-flight fixture: the anomaly badge, not a vanished card', () => {
  const dir = path.join(FIXTURES, 'closed-in-flight');
  const state = readJson<FixtureState>(path.join(dir, 'tiki', 'state.json'));

  it('the open-only fetch lacks #42, yet the board shows it in Execute with the anomaly', () => {
    const activeWork = state.activeWork ?? {};
    expect(missingActiveWorkIssueNumbers([], activeWork)).toEqual([42]);
    const board = buildBoardColumns({
      issues: [],
      activeWork,
      history: { recentIssues: [], recentReleases: [] },
      backfill: { 42: ghIssue(42, 'closed') },
    });
    const card = board.execute.find((c) => c.issue.number === 42);
    expect(card).toBeDefined();
    expect(card!.display.badge).toBe('Closed');
    expect(card!.display.anomalyKind).toBe('github-closed-in-flight');
  });
});
