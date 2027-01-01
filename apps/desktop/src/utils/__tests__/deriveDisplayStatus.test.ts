import { describe, it, expect } from 'vitest';
import {
  anomalyFix,
  deriveDisplayStatus,
  githubStateOf,
  toWorkLike,
  type DeriveDisplayStatusInput,
} from '../deriveDisplayStatus';

/**
 * The fixtures mandated by #218/#222 — each is a status-desync scenario that has
 * historically rendered inconsistently across surfaces. If these all resolve to
 * one DisplayStatus, every surface that consumes the selector agrees by
 * construction.
 */
describe('deriveDisplayStatus — #218 precedence table', () => {
  it('216-mid-cascade: Tiki completed/shipping + GitHub still open → Open badge, NOT all-green, anomaly', () => {
    const input: DeriveDisplayStatusInput = {
      number: 216,
      work: { status: 'completed', pipelineStep: 'SHIP', parentRelease: 'v0.6.6' },
      githubState: { state: 'open' },
      history: null,
    };
    const out = deriveDisplayStatus(input);
    expect(out.badge).toBe('Open');
    expect(out.pipelineState).not.toBe('complete');
    expect(out.pipelineState).toBe('active');
    expect(out.anomaly).toBeTruthy();
    expect(out.column).toBe('completed');
  });

  it('release-child-shipped: in recentReleases + GitHub closed → Completed, all-green, Closed badge', () => {
    const out = deriveDisplayStatus({
      number: 216,
      work: null,
      githubState: { state: 'closed' },
      history: { recentIssues: [], recentReleases: [{ issues: [214, 215, 216] }] },
    });
    expect(out.column).toBe('completed');
    expect(out.badge).toBe('Closed');
    expect(out.pipelineState).toBe('complete');
    expect(out.anomaly).toBeUndefined();
  });

  it('reopened: in history but GitHub open again → Review column, Open badge, pipeline reset, anomaly', () => {
    const out = deriveDisplayStatus({
      number: 99,
      work: null,
      githubState: { state: 'open' },
      history: { recentIssues: [{ number: 99 }], recentReleases: [] },
    });
    expect(out.column).toBe('review');
    expect(out.badge).toBe('Open');
    expect(out.pipelineState).toBe('reset');
    expect(out.anomaly).toBeTruthy();
  });

  it('stale: in-flight executing + stale=true → active pipeline with a stall anomaly (#246)', () => {
    const out = deriveDisplayStatus({
      number: 500,
      work: { status: 'executing', pipelineStep: 'EXECUTE' },
      githubState: { state: 'open' },
      stale: true,
    });
    expect(out.column).toBe('execute');
    expect(out.pipelineState).toBe('active');
    expect(out.anomaly).toMatch(/stalled/i);
  });

  it('not stale: in-flight executing + stale=false → no anomaly (#246)', () => {
    const out = deriveDisplayStatus({
      number: 501,
      work: { status: 'executing', pipelineStep: 'EXECUTE' },
      githubState: { state: 'open' },
      stale: false,
    });
    expect(out.anomaly).toBeUndefined();
  });

  it('stale never overrides the higher-priority Tiki-done/GitHub-open anomaly (#246)', () => {
    const out = deriveDisplayStatus({
      number: 502,
      work: { status: 'shipping', pipelineStep: 'SHIP' },
      githubState: { state: 'open' },
      stale: true,
    });
    // Row 1 wins: the anomaly is the Tiki-vs-GitHub disagreement, not the stall.
    expect(out.anomaly).toMatch(/still open/i);
  });

  it('closed-not-merged: in history + GitHub closed + merged=false → Completed, Closed badge, partial pipeline', () => {
    const out = deriveDisplayStatus({
      number: 77,
      work: null,
      githubState: { state: 'closed', merged: false },
      history: { recentIssues: [{ number: 77 }] },
    });
    expect(out.column).toBe('completed');
    expect(out.badge).toBe('Closed');
    expect(out.pipelineState).toBe('partial');
  });

  it('failed: activeWork status=failed → Execute column, Failed label, failed pipeline', () => {
    const out = deriveDisplayStatus({
      number: 42,
      work: { status: 'failed', pipelineStep: 'EXECUTE' },
      githubState: { state: 'open' },
    });
    expect(out.column).toBe('execute');
    expect(out.label).toBe('Failed');
    expect(out.pipelineState).toBe('failed');
    expect(out.badge).toBe('Open');
  });

  it('paused: activeWork status=paused → Execute column, Paused label, paused pipeline', () => {
    const out = deriveDisplayStatus({
      number: 43,
      work: { status: 'paused', pipelineStep: 'EXECUTE' },
      githubState: { state: 'open' },
    });
    expect(out.column).toBe('execute');
    expect(out.label).toBe('Paused');
    expect(out.pipelineState).toBe('paused');
  });
});

describe('deriveDisplayStatus — supporting rows', () => {
  it('in-flight executing → Execute column, active pipeline, GitHub badge', () => {
    const out = deriveDisplayStatus({
      number: 5,
      work: { status: 'executing', pipelineStep: 'EXECUTE' },
      githubState: { state: 'open' },
    });
    expect(out.column).toBe('execute');
    expect(out.pipelineState).toBe('active');
    expect(out.badge).toBe('Open');
  });

  it('completed in Tiki AND GitHub closed → Completed, all-green, no anomaly', () => {
    const out = deriveDisplayStatus({
      number: 6,
      work: { status: 'completed' },
      githubState: { state: 'closed' },
    });
    expect(out.column).toBe('completed');
    expect(out.pipelineState).toBe('complete');
    expect(out.anomaly).toBeUndefined();
  });

  it('not tracked at all + GitHub open → Open column/badge, no pipeline', () => {
    const out = deriveDisplayStatus({ number: 1000, githubState: { state: 'open' } });
    expect(out.column).toBe('open');
    expect(out.badge).toBe('Open');
    expect(out.pipelineState).toBe('none');
  });

  it('not tracked at all + GitHub closed → Completed column, Closed badge', () => {
    const out = deriveDisplayStatus({ number: 1001, githubState: { state: 'closed' } });
    expect(out.column).toBe('completed');
    expect(out.badge).toBe('Closed');
  });
});

describe('deriveDisplayStatus — determinism', () => {
  it('returns deep-equal output for identical inputs (referential safety)', () => {
    const input: DeriveDisplayStatusInput = {
      number: 216,
      work: { status: 'executing', pipelineStep: 'EXECUTE' },
      githubState: { state: 'open' },
      history: { recentIssues: [{ number: 1 }], recentReleases: [{ issues: [2, 3] }] },
    };
    const a = deriveDisplayStatus(input);
    const b = deriveDisplayStatus(input);
    expect(a).toEqual(b);
  });
});

describe('deriveDisplayStatus — closed on GitHub while in flight (#310)', () => {
  it('executing + GitHub closed → stays in Execute with a Closed badge and an anomaly', () => {
    const out = deriveDisplayStatus({
      number: 42,
      work: { status: 'executing', pipelineStep: 'EXECUTE' },
      githubState: { state: 'closed' },
    });
    expect(out).toEqual({
      column: 'execute',
      label: 'Executing',
      pipelineState: 'active',
      badge: 'Closed',
      anomaly: 'Closed on GitHub while Tiki reports "executing"',
      anomalyKind: 'github-closed-in-flight',
    });
  });

  it.each([
    ['pending', 'review', 'Pending', 'active'],
    ['reviewing', 'review', 'Reviewing', 'active'],
    ['planning', 'plan', 'Planning', 'active'],
    ['paused', 'execute', 'Paused', 'paused'],
    ['failed', 'execute', 'Failed', 'failed'],
  ])('%s + GitHub closed keeps its own row and gets the anomaly', (status, column, label, pipelineState) => {
    const out = deriveDisplayStatus({ number: 7, work: { status }, githubState: { state: 'closed' } });
    expect(out.column).toBe(column);
    expect(out.label).toBe(label);
    expect(out.pipelineState).toBe(pipelineState);
    expect(out.badge).toBe('Closed');
    expect(out.anomalyKind).toBe('github-closed-in-flight');
  });

  it('shipping + GitHub closed is the normal end of a ship → no anomaly', () => {
    const out = deriveDisplayStatus({ number: 8, work: { status: 'shipping' }, githubState: { state: 'closed' } });
    expect(out.column).toBe('shipping');
    expect(out.badge).toBe('Closed');
    expect(out.anomaly).toBeUndefined();
  });

  it('outranks the stale anomaly (the closed state is the bigger signal)', () => {
    const out = deriveDisplayStatus({
      number: 9,
      work: { status: 'executing' },
      githubState: { state: 'closed' },
      stale: true,
    });
    expect(out.anomalyKind).toBe('github-closed-in-flight');
  });

  it('unknown GitHub state never raises it', () => {
    const out = deriveDisplayStatus({ number: 10, work: { status: 'executing' }, githubState: null });
    expect(out.anomaly).toBeUndefined();
    expect(out.badge).toBe('Open');
  });

  it('in-flight entry outranks history even when GitHub is closed (#304 + #310)', () => {
    const out = deriveDisplayStatus({
      number: 42,
      work: { status: 'reviewing' },
      githubState: { state: 'closed' },
      history: { recentIssues: [{ number: 42 }] },
    });
    expect(out.column).toBe('review');
    expect(out.anomalyKind).toBe('github-closed-in-flight');
  });
});

describe('anomaly kinds and Fix actions (#310)', () => {
  it('every anomaly row sets a matching anomalyKind', () => {
    expect(
      deriveDisplayStatus({ number: 1, work: { status: 'completed' }, githubState: { state: 'open' } }).anomalyKind,
    ).toBe('github-open-while-done');
    expect(
      deriveDisplayStatus({ number: 1, githubState: { state: 'open' }, history: { recentIssues: [{ number: 1 }] } })
        .anomalyKind,
    ).toBe('reopened');
    expect(
      deriveDisplayStatus({ number: 1, work: { status: 'executing' }, githubState: { state: 'open' }, stale: true })
        .anomalyKind,
    ).toBe('stale');
  });

  it('closed-in-flight → open the issue; done-but-open → /tiki:ship; reopened → /tiki:get; stale → none', () => {
    const closed = deriveDisplayStatus({ number: 42, work: { status: 'executing' }, githubState: { state: 'closed' } });
    expect(anomalyFix(closed, 42)).toMatchObject({ kind: 'open-issue', label: 'Fix' });

    const done = deriveDisplayStatus({ number: 42, work: { status: 'shipping' }, githubState: { state: 'open' } });
    expect(anomalyFix(done, 42)).toMatchObject({ kind: 'command', command: '/tiki:ship 42' });

    const reopened = deriveDisplayStatus({
      number: 42,
      githubState: { state: 'open' },
      history: { recentIssues: [{ number: 42 }] },
    });
    expect(anomalyFix(reopened, 42)).toMatchObject({ kind: 'command', command: '/tiki:get 42' });

    const stale = deriveDisplayStatus({ number: 42, work: { status: 'executing' }, stale: true });
    expect(anomalyFix(stale, 42)).toBeNull();

    const fine = deriveDisplayStatus({ number: 42, work: { status: 'executing' }, githubState: { state: 'open' } });
    expect(anomalyFix(fine, 42)).toBeNull();
  });
});

describe('input helpers (#310)', () => {
  it('githubStateOf maps the IPC state case-insensitively; anything else is unknown', () => {
    expect(githubStateOf('OPEN')).toEqual({ state: 'open' });
    expect(githubStateOf('closed')).toEqual({ state: 'closed' });
    expect(githubStateOf('UNKNOWN')).toBeNull();
    expect(githubStateOf(undefined)).toBeNull();
  });

  it('toWorkLike keeps only the selector fields and rejects entries without a status', () => {
    expect(
      toWorkLike({ status: 'executing', pipelineStep: 'EXECUTE', parentRelease: 'v1', extra: 1 } as {
        status: string;
        pipelineStep: string;
        parentRelease: string;
      }),
    ).toEqual({ status: 'executing', pipelineStep: 'EXECUTE', parentRelease: 'v1' });
    expect(toWorkLike(null)).toBeNull();
    expect(toWorkLike({})).toBeNull();
  });
});

describe('unknown Tiki status', () => {
  it('falls through to history, then to GitHub', () => {
    const work = { status: 'teleporting' };
    expect(deriveDisplayStatus({ number: 1, work, githubState: { state: 'open' } })).toMatchObject({ column: 'open', label: 'Open' });
    expect(deriveDisplayStatus({ number: 1, work, history: { recentIssues: [{ number: 1 }] } }).label).toBe('Completed');
  });
});
