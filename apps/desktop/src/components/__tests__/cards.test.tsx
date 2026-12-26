import { beforeEach, describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import type { ComponentProps } from 'react';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn(() => Promise.resolve(null)) }));

import { PipelineTimeline } from '../detail/PipelineTimeline';
import { KanbanCard } from '../kanban/KanbanCard';
import { IssueCard } from '../sidebar/IssueCard';
import { PullRequestCard } from '../sidebar/PullRequestCard';
import { ReleaseCard } from '../sidebar/ReleaseCard';
import { StateSection } from '../sidebar/StateSection';
import { WorkProgressCard } from '../sidebar/WorkProgressCard';
import { ErrorBoundary } from '../ui/ErrorBoundary';
import type { WorkContext } from '../work/WorkCard';
import type { GitHubIssue, GitHubPullRequest } from '../../stores';
import { deriveIssueDisplay, deriveWorkCardView } from '../../utils/workDisplay';

const html = renderToStaticMarkup;
/** Opening tags of buttons whose text is exactly `label`. */
const button = (markup: string, label: string) =>
  [...markup.matchAll(/(<button[^>]*>)([^<]*)<\/button>/g)].find((m) => m[2] === label)?.[1];

const issue = (extra: Partial<GitHubIssue> = {}): GitHubIssue => ({
  number: 7, title: 'Fix sync', state: 'OPEN', labels: [], url: 'https://x/7', createdAt: '', updatedAt: '', ...extra,
});
const now = () => new Date().toISOString();
const work = (extra: object = {}): WorkContext =>
  ({
    type: 'issue', issue: { number: 7, title: 'Fix sync' }, status: 'executing', pipelineStep: 'EXECUTE',
    phase: { current: 2, total: 3, status: 'executing' }, createdAt: now(), lastActivity: now(), ...extra,
  }) as unknown as WorkContext;
const plan = [
  { number: 1, title: 'a', status: 'completed', startedAt: '2026-01-01T00:00:00Z', completedAt: '2026-01-01T00:01:30Z' },
  { number: 2, title: 'b', status: 'failed' },
  { number: 3, title: 'c', status: 'pending' },
];

describe('PipelineTimeline', () => {
  const steps = (p: Partial<ComponentProps<typeof PipelineTimeline>>) =>
    [...html(<PipelineTimeline workStatus="executing" currentStep="PLAN" {...p} />).matchAll(/step-(completed|active|pending|failed)/g)]
      .map((m) => m[1][0])
      .join('');

  it.each([
    ['active', 'ccappp'],
    ['paused', 'ccappp'],
    ['failed', 'ccfppp'],
    ['complete', 'cccccc'],
    ['partial', 'cccccp'],
    ['reset', 'pppppp'],
    ['none', 'pppppp'],
  ] as const)('pipelineState %s shows %s', (pipelineState, expected) => {
    // A raw "completed" must not turn the bar green when the derived state disagrees.
    expect(steps({ pipelineState, workStatus: 'completed' })).toBe(expected);
  });

  it('falls back to the raw status without a derived state', () => {
    expect(steps({})).toBe('ccappp');
    expect(steps({ workStatus: 'failed' })).toBe('ccfppp');
    expect(steps({ workStatus: 'completed' })).toBe('cccccc');
    expect(steps({ currentStep: undefined })).toBe('pppppp');
  });
});

describe('WorkProgressCard', () => {
  const card = (w: WorkContext, extra: Partial<ComponentProps<typeof WorkProgressCard>> = {}, github = 'OPEN') =>
    html(
      <WorkProgressCard
        workId="issue:7" work={w} isStale={false}
        view={deriveWorkCardView({
          workId: 'issue:7', work: w, githubIssueState: github,
          history: { recentIssues: [], recentReleases: [] }, stale: false, planPhases: extra.planPhases ?? null,
        })}
        {...extra}
      />,
    );

  it('counts phases from the plan, not the state pointer, with one segment each', () => {
    const out = card(work({ phase: { current: 3, total: 3, status: 'executing' } }), { planPhases: plan });
    expect(out).toContain('1/3 phases');
    expect([...out.matchAll(/segment-(\w+)/g)].map((m) => m[1])).toEqual(['completed', 'failed', 'pending']);
    expect(out).toContain('Phase 1: completed (1m 30s)');
  });

  it('offers only the actions the transition table allows', () => {
    const running = card(work());
    expect(button(running, 'Pause')).not.toContain('disabled');
    const paused = card(work({ status: 'paused' }));
    expect(button(paused, 'Pause')).toContain('disabled');
    expect(button(paused, 'Reset')).not.toContain('disabled');
    const shipping = card(work({ status: 'shipping', pipelineStep: 'SHIP' }));
    expect(button(shipping, 'Reset')).toContain('disabled');
  });

  it('shows staleness, parallel phases and a GitHub mismatch', () => {
    const old = new Date(Date.now() - 30 * 3_600_000).toISOString();
    expect(card(work({ lastActivity: old }), { isStale: true })).toContain('last activity 30h ago');
    const parallel = { phases: [1, 2], completedInGroup: [], totalInGroup: 2, startedAt: now() };
    expect(card(work({ parallelExecution: parallel }), { planPhases: plan })).toContain('parallel: 2');
    expect(card(work(), {}, 'CLOSED')).toContain('work-progress-anomaly');
    expect(card(work())).not.toContain('work-progress-anomaly');
  });

  it('a release shows issue progress and no issue actions', () => {
    const release = {
      type: 'release', status: 'executing', pipelineStep: 'EXECUTE', createdAt: now(), lastActivity: now(),
      release: { version: 'v2.0.0', issues: [1, 2, 3], completedIssues: [1], currentIssue: 2 },
    } as unknown as WorkContext;
    const out = card(release, { workId: 'release:v2.0.0' });
    expect(out).toMatch(/1 ?\/ ?3 issues/);
    expect(out).toContain('Working on #2');
    expect(button(out, 'Remove')).toBeUndefined();
  });

  it('StateSection lists one card per entry', () => {
    const out = html(<StateSection activeWork={{ 'issue:7': work(), 'issue:8': work({ issue: { number: 8 } }) }} />);
    expect(out).toContain('#7');
    expect(out).toContain('Issue #8');
    expect(html(<StateSection activeWork={{}} />)).toContain('state-section-empty');
  });
});

describe('KanbanCard', () => {
  const card = (w: WorkContext | null, github = 'OPEN', progress = {}) => {
    const display = deriveIssueDisplay({ number: 7, work: w, githubIssueState: github });
    return html(
      <KanbanCard issue={issue({ state: github })} workItem={{ display, ...progress }} columnId="open" surfaceIssueNumbers={[7]} onExecute={() => {}} />,
    );
  };

  it('offers Execute only for work that is neither running nor done', () => {
    expect(card(null)).toContain('Start execution');
    expect(card(work())).not.toContain('Start execution');
    expect(card(null, 'CLOSED')).not.toContain('Start execution');
  });

  it('badges paused, failed and closed-while-running cards', () => {
    expect(card(work({ status: 'paused' }))).toContain('PAUSED');
    expect(card(work({ status: 'failed' }))).toContain('FAILED');
    const closed = card(work(), 'CLOSED');
    expect(closed).toContain('CLOSED ON GITHUB');
    expect(closed).not.toContain('kanban-card--completed');
  });

  it('shows the phase bar while executing', () => {
    const out = card(work(), 'OPEN', { currentPhase: 1, totalPhases: 4 });
    expect(out).toContain('Phase 1/4');
    expect(out).toContain('width:25%');
  });
});

describe('sidebar cards', () => {
  it('IssueCard shows Tiki status, phases and labels with readable text', () => {
    const out = html(
      <IssueCard
        issue={issue({ labels: [{ id: 'a', name: 'light', color: 'ffffff' }, { id: 'b', name: 'dark', color: '000000' }] })}
        work={{ label: 'Executing', currentPhase: 0, totalPhases: 3, anomaly: 'mismatch' }}
        surfaceIssueNumbers={[7]}
      />,
    );
    expect(out).toContain('Tiki: Executing');
    expect(out).toContain('0 of 3 phases done');
    expect(out).toContain('title="mismatch"');
    expect(out).toContain('background-color:#ffffff;color:#000000');
    expect(out).toContain('background-color:#000000;color:#ffffff');
    expect(out).not.toContain('Edit issue');
  });

  const pr = (extra: Partial<GitHubPullRequest>): GitHubPullRequest => ({
    number: 3, title: 'PR', state: 'OPEN', headRefName: 'topic', baseRefName: 'main', url: '', isDraft: false,
    reviewDecision: null, author: null, labels: [], body: null, statusCheckRollup: [], ...extra,
  });
  it('PullRequestCard names state, draft and review decision', () => {
    expect(html(<PullRequestCard pr={pr({ state: 'MERGED' })} />)).toContain('>Merged<');
    expect(html(<PullRequestCard pr={pr({ state: 'CLOSED' })} />)).toContain('>Closed<');
    const out = html(<PullRequestCard pr={pr({ isDraft: true, reviewDecision: 'CHANGES_REQUESTED' })} />);
    expect(out).toContain('>Draft<');
    expect(out).toContain('>Changes requested<');
    expect(html(<PullRequestCard pr={pr({ reviewDecision: 'SOMETHING_NEW' })} />)).not.toContain('pr-card-review');
  });

  it('ReleaseCard hides a name that repeats the tag', () => {
    const rel = { tagName: 'v1', isDraft: false, isPrerelease: true };
    expect(html(<ReleaseCard release={{ ...rel, name: 'v1' }} />)).not.toContain('release-card-name');
    const out = html(<ReleaseCard release={{ ...rel, name: 'Big one' }} />);
    expect(out).toContain('Big one');
    expect(out).toContain('Pre-release');
  });
});

describe('ErrorBoundary', () => {
  beforeEach(() => void vi.spyOn(console, 'error').mockImplementation(() => {}));
  const failed = (props: Partial<ComponentProps<typeof ErrorBoundary>> = {}) => {
    const b = new ErrorBoundary({ children: 'content', ...props });
    b.state = ErrorBoundary.getDerivedStateFromError(new Error('boom'));
    return b;
  };

  it('renders children until something throws, then the message and label', () => {
    expect(html(<ErrorBoundary>content</ErrorBoundary>)).toBe('content');
    const out = html(<>{failed({ label: 'center-pane' }).render()}</>);
    expect(out).toContain('boom');
    expect(out).toContain('center-pane');
  });

  it('a custom fallback gets the error and a working reset', () => {
    const fallback = vi.fn(() => 'custom');
    const b = failed({ fallback });
    const setState = vi.spyOn(b, 'setState').mockImplementation(() => {});
    expect(b.render()).toBe('custom');
    const [error, reset] = fallback.mock.calls[0] as unknown as [Error, () => void];
    expect(error.message).toBe('boom');
    reset();
    expect(setState).toHaveBeenCalledWith({ error: null });
  });
});
