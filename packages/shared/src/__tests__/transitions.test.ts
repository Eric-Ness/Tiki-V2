import { describe, it, expect } from 'vitest';
import type { WorkStatus } from '../types/state.js';
import {
  VALID_TRANSITIONS,
  REOPEN_FROM,
  STEP_STATUSES,
  canTransition,
  assertTransition,
  requiresReopen,
  stepAllowsStatus,
} from '../types/transitions.js';

const ALL_STATUSES: WorkStatus[] = [
  'pending',
  'reviewing',
  'planning',
  'executing',
  'paused',
  'shipping',
  'completed',
  'failed',
];

describe('canTransition — every legal pair from VALID_TRANSITIONS returns true', () => {
  const legalPairs: Array<[WorkStatus, WorkStatus]> = [];
  for (const from of Object.keys(VALID_TRANSITIONS) as WorkStatus[]) {
    for (const to of VALID_TRANSITIONS[from]) {
      legalPairs.push([from, to]);
    }
  }

  // Reopen edges (out of `completed`) need the explicit flag (#305).
  it.each(legalPairs)('canTransition(%s, %s, { reopen: true }) === true', (from, to) => {
    expect(canTransition(from, to, { reopen: true })).toBe(true);
  });
});

describe('canTransition — every same-status pair returns true (idempotent)', () => {
  it.each(ALL_STATUSES.map((s) => [s] as const))(
    'canTransition(%s, %s) === true',
    (status) => {
      expect(canTransition(status, status)).toBe(true);
    },
  );
});

describe('canTransition — representative illegal pairs return false', () => {
  const illegalPairs: Array<[WorkStatus, WorkStatus]> = [
    ['completed', 'executing'], // terminal escape
    ['completed', 'pending'], // reopen without the explicit flag
    ['shipping', 'pending'], // illegal reset
    ['shipping', 'reviewing'], // illegal reset
    ['pending', 'shipping'], // skips the pipeline
  ];

  it.each(illegalPairs)('canTransition(%s, %s) === false', (from, to) => {
    expect(canTransition(from, to)).toBe(false);
  });
});

describe('assertTransition — throws on illegal pair with both statuses in message', () => {
  it('throws on completed → pending without reopen (terminal unless reopened)', () => {
    expect(() => assertTransition('completed', 'pending')).toThrow(/completed/);
    expect(() => assertTransition('completed', 'pending')).toThrow(/pending/);
  });

  it('throws on completed → executing (terminal escape)', () => {
    expect(() => assertTransition('completed', 'executing')).toThrow(/completed/);
    expect(() => assertTransition('completed', 'executing')).toThrow(/executing/);
  });

  it('throws on shipping → pending (illegal reset)', () => {
    expect(() => assertTransition('shipping', 'pending')).toThrow(/shipping/);
    expect(() => assertTransition('shipping', 'pending')).toThrow(/pending/);
  });
});

describe('assertTransition — does NOT throw on legal pair or same-status', () => {
  it('does not throw on pending → reviewing (legal forward)', () => {
    expect(() => assertTransition('pending', 'reviewing')).not.toThrow();
  });

  it('does not throw on executing → executing (same-status)', () => {
    expect(() => assertTransition('executing', 'executing')).not.toThrow();
  });

  it('does not throw on executing → completed (the newly added pair)', () => {
    expect(() => assertTransition('executing', 'completed')).not.toThrow();
  });

  it('does not throw on failed → executing (retry path)', () => {
    expect(() => assertTransition('failed', 'executing')).not.toThrow();
  });
});

describe('#305 table extensions', () => {
  it.each([
    ['shipping', 'paused'],
    ['failed', 'shipping'],
    ['failed', 'completed'],
    ['executing', 'planning'],
    ['executing', 'reviewing'],
    ['executing', 'pending'],
    ['planning', 'reviewing'],
  ] as Array<[WorkStatus, WorkStatus]>)('%s → %s is legal without reopen', (from, to) => {
    expect(canTransition(from, to)).toBe(true);
    expect(requiresReopen(from, to)).toBe(false);
  });

  it('completed → pending is the only reopen edge and needs the flag', () => {
    expect([...REOPEN_FROM]).toEqual(['completed']);
    expect([...VALID_TRANSITIONS.completed]).toEqual(['pending']);
    expect(requiresReopen('completed', 'pending')).toBe(true);
    expect(canTransition('completed', 'pending')).toBe(false);
    expect(canTransition('completed', 'pending', { reopen: true })).toBe(true);
    expect(canTransition('completed', 'executing', { reopen: true })).toBe(false);
  });
});

describe('#305 step/status validation', () => {
  it('every step accepts paused and failed', () => {
    for (const step of Object.keys(STEP_STATUSES) as Array<keyof typeof STEP_STATUSES>) {
      expect(stepAllowsStatus(step, 'paused')).toBe(true);
      expect(stepAllowsStatus(step, 'failed')).toBe(true);
    }
  });

  it('AUDIT is recorded with planning, never executing (the old audit-PASS contradiction)', () => {
    expect(stepAllowsStatus('AUDIT', 'planning')).toBe(true);
    expect(stepAllowsStatus('AUDIT', 'executing')).toBe(false);
  });

  it('SHIP accepts shipping and completed; GET accepts only pending', () => {
    expect(stepAllowsStatus('SHIP', 'shipping')).toBe(true);
    expect(stepAllowsStatus('SHIP', 'completed')).toBe(true);
    expect(stepAllowsStatus('GET', 'executing')).toBe(false);
  });
});
