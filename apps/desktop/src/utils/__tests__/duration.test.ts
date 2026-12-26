import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { calculatePhaseDuration, calculateTotalDuration, formatDuration, getElapsedSince } from '../duration';
import { scheduleRefresh } from '../scheduleRefresh';
import { computeStaleFlags } from '../../hooks/useStaleWorkDetection';
import type { WorkContext } from '../../components/work';

const T0 = '2026-01-01T00:00:00.000Z';
const T1 = '2026-01-01T00:01:30.000Z';

beforeEach(() => void vi.useFakeTimers({ now: new Date(T1) }));
afterEach(() => vi.useRealTimers());

describe('durations', () => {
  it('formats seconds, minutes and hours, rounding up across a boundary', () => {
    expect([-5, 0, 42_000, 59_600, 222_000, 4_320_000].map(formatDuration)).toEqual([
      '0s', '0s', '42s', '1m 0s', '3m 42s', '1h 12m',
    ]);
  });

  it('needs both valid timestamps and never goes negative', () => {
    expect(calculatePhaseDuration(T0, T1)).toBe(90_000);
    expect(calculatePhaseDuration(T1, T0)).toBe(0);
    expect(calculatePhaseDuration(T0, null)).toBeNull();
    expect(calculatePhaseDuration('garbage', T1)).toBeNull();
  });

  it('totals only the phases with timing', () => {
    expect(calculateTotalDuration([{ startedAt: T0, completedAt: T1 }, { startedAt: T0 }, {}])).toBe(90_000);
  });

  it('measures elapsed time from now', () => {
    expect(getElapsedSince(T0)).toBe(90_000);
    expect(getElapsedSince('garbage')).toBe(0);
  });
});

describe('scheduleRefresh', () => {
  it('collapses a burst into the last call, separately per surface', () => {
    const fired: string[] = [];
    scheduleRefresh('issues', () => fired.push('issues-1'));
    vi.advanceTimersByTime(400);
    scheduleRefresh('issues', () => fired.push('issues-2'));
    scheduleRefresh('prs', () => fired.push('prs'));
    vi.advanceTimersByTime(499);
    expect(fired).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(fired).toEqual(['issues-2', 'prs']);
    scheduleRefresh('issues', () => fired.push('issues-3'));
    vi.advanceTimersByTime(500);
    expect(fired).toEqual(['issues-2', 'prs', 'issues-3']);
  });
});

describe('computeStaleFlags', () => {
  const hoursAgo = (h: number) => new Date(Date.now() - h * 3_600_000).toISOString();
  const work = (status: string, times: object, type = 'issue') => ({ type, status, ...times }) as unknown as WorkContext;

  it('flags active issues past the threshold, using createdAt without activity', () => {
    expect(
      computeStaleFlags(
        {
          old: work('executing', { lastActivity: hoursAgo(25), createdAt: hoursAgo(90) }),
          fresh: work('executing', { lastActivity: hoursAgo(23), createdAt: hoursAgo(90) }),
          untouched: work('pending', { createdAt: hoursAgo(30) }),
          paused: work('paused', { lastActivity: hoursAgo(99) }),
          release: work('executing', { lastActivity: hoursAgo(99) }, 'release'),
        },
        24,
      ),
    ).toEqual({ old: true, fresh: false, untouched: true });
  });
});
