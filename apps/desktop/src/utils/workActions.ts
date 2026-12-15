/**
 * Which sidebar quick actions (Pause / Reset / Remove) a work entry allows (#311).
 *
 * Pause moves an entry to `paused` and Reset moves it to `pending`. Both are
 * checked against the canonical transition table in @tiki/shared, the same
 * table the backend (`update_work_status` -> `is_legal_transition`) enforces,
 * so the UI never offers a move the backend would refuse. Remove is always
 * allowed for issues; releases can't be paused or reset from the sidebar.
 */

import { canTransition } from '@tiki/shared';
import type { WorkStatus } from '@tiki/shared';

export type WorkAction = 'pause' | 'reset' | 'remove';

const ACTION_TARGET: Record<Exclude<WorkAction, 'remove'>, WorkStatus> = {
  pause: 'paused',
  reset: 'pending',
};

/**
 * Why `action` is not available for an entry, or null when it is.
 * A move to the status the entry already has is pointless, so it is blocked
 * too (the table itself treats same-status as legal).
 */
export function workActionBlockReason(
  workType: 'issue' | 'release',
  status: WorkStatus,
  action: WorkAction
): string | null {
  if (action === 'remove') return null;
  if (workType === 'release') return 'Releases can only be removed';
  const target = ACTION_TARGET[action];
  if (status === target) return `Already ${target}`;
  if (!canTransition(status, target)) return `Can't move from ${status} to ${target}`;
  return null;
}

export function canApplyWorkAction(
  workType: 'issue' | 'release',
  status: WorkStatus,
  action: WorkAction
): boolean {
  return workActionBlockReason(workType, status, action) === null;
}

/**
 * Same check, given the work entry itself. Components call this so the
 * status read stays in utils/ (the #310 one-derivation guard).
 */
export function workActionBlockReasonFor(
  work: { type: 'issue' | 'release'; status: WorkStatus },
  action: WorkAction
): string | null {
  return workActionBlockReason(work.type, work.status, action);
}
