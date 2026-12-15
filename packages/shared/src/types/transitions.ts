/**
 * Canonical WorkStatus transition table for Tiki v2.
 *
 * This module is the single source of truth for legal state machine
 * transitions. The Rust implementation in
 * `apps/desktop/src-tauri/src/state_transition.rs` and the JS shim in
 * `packages/framework/scripts/state.mjs` mirror this table and must be
 * kept in sync with it.
 *
 * #305 extended the table so failure, pause and rework can be recorded:
 *   - shipping → paused       (SHIP test failure / blocking pre-ship hook)
 *   - failed → shipping|completed (an issue that failed at SHIP can still ship)
 *   - executing → planning|reviewing, planning → reviewing (re-plan / re-review)
 *   - executing → pending     (desktop Reset of in-flight work)
 *   - completed → pending     (reopen; only with an explicit reopen flag,
 *                              see REOPEN_FROM / requiresReopen)
 */

import type { PipelineStep, WorkStatus } from './state.js';

export const VALID_TRANSITIONS: Readonly<Record<WorkStatus, ReadonlySet<WorkStatus>>> = {
  pending: new Set<WorkStatus>(['reviewing', 'planning', 'executing', 'paused', 'failed']),
  reviewing: new Set<WorkStatus>(['planning', 'executing', 'paused', 'failed']),
  planning: new Set<WorkStatus>(['reviewing', 'executing', 'paused', 'failed']),
  executing: new Set<WorkStatus>(['pending', 'reviewing', 'planning', 'shipping', 'paused', 'failed', 'completed']),
  shipping: new Set<WorkStatus>(['completed', 'paused', 'failed']),
  paused: new Set<WorkStatus>(['pending', 'reviewing', 'planning', 'executing', 'shipping']),
  failed: new Set<WorkStatus>(['pending', 'reviewing', 'planning', 'executing', 'shipping', 'completed']),
  completed: new Set<WorkStatus>(['pending']),
};

/**
 * Statuses whose outgoing edges are a REOPEN: they are legal only when the
 * caller passes an explicit reopen flag (`state.mjs ... --reopen`,
 * `TransitionInput.reopen` in Rust). Without it `completed` behaves as
 * terminal, so a reconciler or a stray re-run can never resurrect shipped work.
 */
export const REOPEN_FROM: ReadonlySet<WorkStatus> = new Set<WorkStatus>(['completed']);

/**
 * Which statuses each pipeline step may be recorded with (#305). `paused` and
 * `failed` are legal at every step (they record where the work stopped). The
 * state.mjs shim and state_transition.rs mirror this table; the parity test
 * enforces it.
 */
export const STEP_STATUSES: Readonly<Record<PipelineStep, ReadonlySet<WorkStatus>>> = {
  GET: new Set<WorkStatus>(['pending', 'paused', 'failed']),
  REVIEW: new Set<WorkStatus>(['reviewing', 'paused', 'failed']),
  PLAN: new Set<WorkStatus>(['planning', 'paused', 'failed']),
  AUDIT: new Set<WorkStatus>(['planning', 'paused', 'failed']),
  EXECUTE: new Set<WorkStatus>(['executing', 'completed', 'paused', 'failed']),
  SHIP: new Set<WorkStatus>(['shipping', 'completed', 'paused', 'failed']),
};

/**
 * Returns true if a transition from `from` to `to` is legal per the
 * canonical table. Same-status transitions are always legal (idempotent).
 * Edges out of a REOPEN_FROM status need `opts.reopen === true`.
 */
export function canTransition(
  from: WorkStatus,
  to: WorkStatus,
  opts: { reopen?: boolean } = {},
): boolean {
  if (from === to) return true;
  const allowed = VALID_TRANSITIONS[from];
  if (!allowed || !allowed.has(to)) return false;
  if (REOPEN_FROM.has(from) && opts.reopen !== true) return false;
  return true;
}

/** True when `from → to` is a legal edge that needs the explicit reopen flag. */
export function requiresReopen(from: WorkStatus, to: WorkStatus): boolean {
  return from !== to && REOPEN_FROM.has(from) && VALID_TRANSITIONS[from].has(to);
}

/** True when `status` may be recorded alongside `step`. */
export function stepAllowsStatus(step: PipelineStep, status: WorkStatus): boolean {
  const allowed = STEP_STATUSES[step];
  return allowed ? allowed.has(status) : false;
}

/**
 * Throws an Error if a transition from `from` to `to` is illegal per
 * the canonical table. Silent on legal pairs and same-status.
 */
export function assertTransition(
  from: WorkStatus,
  to: WorkStatus,
  opts: { reopen?: boolean } = {},
): void {
  if (!canTransition(from, to, opts)) {
    throw new Error(`Illegal transition: ${from} → ${to}`);
  }
}
