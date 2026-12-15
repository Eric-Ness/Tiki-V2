import { describe, expect, it } from 'vitest';
import { canTransition } from '@tiki/shared';
import type { WorkStatus } from '@tiki/shared';
import { canApplyWorkAction, workActionBlockReason } from '../workActions';

const STATUSES: WorkStatus[] = [
  'pending',
  'reviewing',
  'planning',
  'executing',
  'paused',
  'shipping',
  'completed',
  'failed',
];

describe('sidebar quick actions follow the transition table (#311)', () => {
  it('SC3: Pause is refused for a completed issue', () => {
    expect(canApplyWorkAction('issue', 'completed', 'pause')).toBe(false);
    expect(workActionBlockReason('issue', 'completed', 'pause')).toBe(
      "Can't move from completed to paused"
    );
  });

  it('Reset is refused while shipping, allowed from executing/paused/failed', () => {
    // executing -> pending is legal since #305 (user decision: a stale
    // executing item can be reset directly, no Pause first).
    expect(canApplyWorkAction('issue', 'executing', 'reset')).toBe(true);
    expect(canApplyWorkAction('issue', 'shipping', 'reset')).toBe(false);
    expect(canApplyWorkAction('issue', 'completed', 'reset')).toBe(false);
    expect(canApplyWorkAction('issue', 'paused', 'reset')).toBe(true);
    expect(canApplyWorkAction('issue', 'failed', 'reset')).toBe(true);
  });

  it.each(STATUSES)('%s: Pause/Reset availability matches canTransition', (status) => {
    expect(canApplyWorkAction('issue', status, 'pause')).toBe(
      status !== 'paused' && canTransition(status, 'paused')
    );
    expect(canApplyWorkAction('issue', status, 'reset')).toBe(
      status !== 'pending' && canTransition(status, 'pending')
    );
  });

  it('Remove is always offered for issues', () => {
    for (const s of STATUSES) expect(canApplyWorkAction('issue', s, 'remove')).toBe(true);
  });

  it('releases cannot be paused or reset', () => {
    expect(canApplyWorkAction('release', 'executing', 'pause')).toBe(false);
    expect(canApplyWorkAction('release', 'paused', 'reset')).toBe(false);
  });
});
