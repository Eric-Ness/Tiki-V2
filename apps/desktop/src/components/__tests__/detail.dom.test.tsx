// @vitest-environment jsdom
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@tauri-apps/api/core', async () => ({ invoke: (await import('./dom')).invoke }));

import { backend, calls, deferred, fail, issue, openTerminal, pr, setProjects } from './dom';
import { IssueDetail, PullRequestDetail, ReleaseDetail, ResearchDetail, TikiReleaseDetail } from '../detail';
import type { WorkContext } from '../work/WorkCard';
import {
  useDetailStore, useIssuesStore, useLayoutStore, usePullRequestsStore, useReleaseDialogStore, useTerminalStore,
  useTikiReleasesStore, useTikiStateStore, type GitHubRelease, type TikiRelease,
} from '../../stores';

const text = (t: string | RegExp) => screen.queryByText(t);
const button = (name: string | RegExp) => screen.getByRole<HTMLButtonElement>('button', { name });
const click = (name: string | RegExp) => act(async () => void fireEvent.click(button(name)));
const selection = () => useDetailStore.getState().selectionByProject.p1;

beforeEach(() => {
  setProjects();
  useDetailStore.setState({ selectionByProject: {} });
  usePullRequestsStore.setState({ prs: [] });
  useTikiStateStore.setState({ activeWork: {}, recentIssues: [], recentReleases: [], planNonces: {} });
  useTerminalStore.setState({ tabsByProject: {}, activeTabByProject: {}, terminalByWorkIdByProject: {} });
  backend({ fetch_issue_comments: [] });
});

describe('IssueDetail', () => {
  const plan = {
    schemaVersion: 1, issue: { number: 1 }, createdAt: '', coverageMatrix: { SC1: [1] },
    successCriteria: [{ id: 'SC1', category: 'c', description: 'It works' }],
    phases: [
      { number: 1, title: 'Build it', status: 'completed', startedAt: '2026-01-01T00:00:00Z', completedAt: '2026-01-01T00:05:00Z', summary: 'done' },
      { number: 2, title: 'Check it', status: 'executing', startedAt: new Date().toISOString() },
      { number: 3, title: 'Skip it', status: 'skipped' },
      { number: 4, title: 'Fail it', status: 'failed' },
      { number: 5, title: 'Later', status: 'pending' },
    ],
  };
  const work = { type: 'issue', issue: { number: 1 }, status: 'executing', pipelineStep: 'EXECUTE', createdAt: '2026-01-01T00:00:00Z' } as unknown as WorkContext;
  const show = async (extra = {}, w: WorkContext | null = null) => {
    await act(async () => void render(<IssueDetail issue={issue(1, extra)} work={w} />));
  };

  it('shows the body and labels and opens GitHub', async () => {
    await show({ body: '**bold** text', labels: [{ id: 1, name: 'bug', color: '000000', description: 'broken' }, { id: 2, name: 'ui', color: 'ffffff' }] });
    expect(screen.getByText('bold').tagName).toBe('STRONG');
    expect(screen.getByText('bug').style.color).toBe('rgb(255, 255, 255)');
    expect(screen.getByText('ui').style.color).toBe('rgb(0, 0, 0)');
    await click(/Open in GitHub/);
    expect(window.open).toHaveBeenCalledWith('https://gh/i/1', '_blank');
  });

  it('closes only after a confirmation, and refetches', async () => {
    await show();
    const before = useIssuesStore.getState().refetchCounter;
    await click(/Close Issue/);
    await click('Cancel');
    await click(/Close Issue/);
    expect(calls('close_github_issue')).toEqual([]);
    backend({ close_github_issue: fail('no rights') });
    await click('Confirm Close');
    expect(text('no rights')).not.toBeNull();
    backend({ close_github_issue: null });
    await click('Confirm Close');
    expect(calls('close_github_issue')).toHaveLength(2);
    expect(useIssuesStore.getState().refetchCounter).toBe(before + 1);
  });

  it('a closed issue has no close button', async () => {
    await show({ state: 'CLOSED' });
    expect(screen.queryByRole('button', { name: /Close Issue/ })).toBeNull();
  });

  it('lists only pull requests that name this exact issue', async () => {
    usePullRequestsStore.setState({
      prs: [
        pr(10, { title: 'body', body: 'Fixes #1.', reviewDecision: 'APPROVED' }),
        pr(11, { title: 'branch', headRefName: 'feat/1-login', state: 'MERGED', reviewDecision: 'CHANGES_REQUESTED' }),
        pr(12, { title: 'other issue', body: 'fixes #12', headRefName: 'feat/12-x', state: 'CLOSED' }),
        pr(13, { title: 'a version', headRefName: 'release-1.2' }),
        pr(14, { title: 'closed', body: 'closed #1', state: 'CLOSED', reviewDecision: 'REVIEW_REQUIRED' }),
      ],
    });
    await show();
    expect([...document.querySelectorAll('.detail-linked-pr-title')].map((e) => e.textContent)).toEqual(['body', 'branch', 'closed']);
    fireEvent.click(screen.getByText('branch'));
    expect(selection()?.selectedPr).toBe(11);
  });

  it('shows plan progress and jumps to the terminal doing the work', async () => {
    const tab = openTerminal();
    useTerminalStore.getState().associateWorkTerminal(1, 'term-1');
    backend({ get_plan: plan });
    await show({}, work);
    expect(text(/2 \/ 5 done/)).not.toBeNull();
    expect([...document.querySelectorAll('.detail-phase-item')].map((e) => e.className.replace('detail-phase-item phase-status-', ''))).toEqual([
      'completed', 'executing', 'completed', 'failed', 'pending',
    ]);
    expect(text('It works')).not.toBeNull();
    // The plan cannot be edited while it is running.
    expect(screen.queryByRole('button', { name: 'Edit Plan' })).toBeNull();
    useLayoutStore.setState({ activeView: 'kanban' });
    await click('Jump to terminal');
    expect(useLayoutStore.getState().activeView).toBe('terminal');
    expect(useTerminalStore.getState().activeTabByProject.p1).toBe(tab.id);
  });

  it('reloads the plan when its file changes and keeps the newest answer', async () => {
    const first = deferred<typeof plan>();
    let n = 0;
    backend({ get_plan: () => (++n === 1 ? first.promise : { ...plan, successCriteria: [{ id: 'SC1', category: 'c', description: 'Newer' }] }) });
    await show();
    await act(async () => useTikiStateStore.getState().bumpPlanNonce(1));
    expect(text('Newer')).not.toBeNull();
    await act(async () => first.resolve(plan));
    expect(text('It works')).toBeNull();
  });

  it('opens and closes the plan editor', async () => {
    backend({ get_plan: plan });
    await show();
    await click('Edit Plan');
    expect(text(/Plan Editor/)).not.toBeNull();
    await click('Close');
    expect(text(/Plan Editor/)).toBeNull();
  });

  describe('comments', () => {
    const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
    const comment = (id: string, createdAt: string) => ({ id, author: { login: 'ann' }, body: `text ${id}`, createdAt, url: '' });
    const box = () => screen.getByPlaceholderText<HTMLTextAreaElement>(/Write a comment/);

    it('lists comments with their age', async () => {
      backend({ get_plan: fail('x'), fetch_issue_comments: [comment('a', ago(0)), comment('b', ago(120_000)), comment('c', ago(7_200_000)), comment('d', ago(3 * 86_400_000)), comment('e', '2020-01-01T12:00:00')] });
      await show();
      expect([...document.querySelectorAll('.comment-timestamp')].map((e) => e.textContent).slice(0, 4)).toEqual(['just now', '2m ago', '2h ago', '3d ago']);
      expect(text(/Comments \(5\)/)).not.toBeNull();
    });

    it('posts with Ctrl+Enter, and keeps the text when posting fails', async () => {
      await show();
      fireEvent.change(box(), { target: { value: 'hello' } });
      backend({ post_issue_comment: fail('offline') });
      await click('Comment');
      expect(text('offline')).not.toBeNull();
      expect(box().value).toBe('hello');
      backend({ post_issue_comment: null, fetch_issue_comments: [comment('new', ago(0))] });
      await act(async () => void fireEvent.keyDown(box(), { key: 'Enter', ctrlKey: true }));
      expect(calls('post_issue_comment')[1]).toEqual({ number: 1, body: 'hello', projectPath: '/p1' });
      expect(box().value).toBe('');
      expect(text('text new')).not.toBeNull();
    });

    it('ignores an empty comment and shows a load error', async () => {
      backend({ fetch_issue_comments: fail('rate limited') });
      await show();
      expect(text('rate limited')).not.toBeNull();
      fireEvent.keyDown(box(), { key: 'Enter', ctrlKey: true });
      expect(calls('post_issue_comment')).toEqual([]);
    });
  });
});

describe('PullRequestDetail', () => {
  const detail = {
    number: 4, title: 'PR 4', body: 'why', state: 'MERGED', headRefName: 'head', baseRefName: 'base', url: '', isDraft: false,
    reviewDecision: 'APPROVED', author: null, labels: [], additions: 9, deletions: 2, commits: [], files: [{ path: 'a', additions: 9, deletions: 2 }], reviews: [],
    statusCheckRollup: [{ name: 'build', conclusion: 'SUCCESS' }, { context: 'lint', state: 'FAILURE' }, { status: 'IN_PROGRESS' }],
  };

  it('shows list data first, then the details and checks', async () => {
    const wait = deferred<typeof detail>();
    backend({ fetch_github_pr_detail: () => wait.promise });
    render(<PullRequestDetail pr={pr(4, { isDraft: true, reviewDecision: 'REVIEW_REQUIRED' })} />);
    for (const t of ['Loading details...', 'Draft', 'Open', 'feat', 'Review Required']) expect(text(t)).not.toBeNull();
    await act(async () => wait.resolve(detail));
    for (const t of ['Merged', 'head', 'base', 'Approved', '+9', '-2', 'in 1 file', 'why', 'build', 'lint', 'Unknown check']) expect(text(t)).not.toBeNull();
    expect([...document.querySelectorAll('.detail-check-icon')].map((e) => e.className.split('--')[1])).toEqual(['success', 'failure', 'pending']);
    await click(/Open in GitHub/);
    expect(window.open).toHaveBeenCalledWith('https://gh/p/4', '_blank');
  });

  it('keeps the list data when the details fail', async () => {
    backend({ fetch_github_pr_detail: fail('offline') });
    render(<PullRequestDetail pr={pr(4, { state: 'CLOSED', reviewDecision: 'CHANGES_REQUESTED' })} />);
    await screen.findByText('Failed to load details: offline');
    expect(text('Closed')).not.toBeNull();
    expect(text('Changes Requested')).not.toBeNull();
  });
});

describe('release panels', () => {
  const release = (extra = {}) => ({ version: 'v1.0', status: 'active', issues: [{ number: 1, title: 'One' }], createdAt: '2026-01-01T00:00:00Z', ...extra }) as unknown as TikiRelease;

  it('an active release can be edited, run, reviewed and deleted', async () => {
    useTikiReleasesStore.setState({ releases: [release()] });
    render(<TikiReleaseDetail release={release()} />);
    await click('Run Release');
    expect(calls('write_terminal')).toEqual([]); // no terminal yet
    act(() => void openTerminal());
    await click('Run Release');
    await click('Review');
    expect(calls('write_terminal').map((a) => a!.data)).toEqual(['/tiki:release v1.0\n', '/tiki:release v1.0 --dry-run\n']);
    await click('Edit');
    expect(useReleaseDialogStore.getState().editingRelease?.version).toBe('v1.0');
    vi.mocked(window.confirm).mockReturnValueOnce(false);
    await click('Delete');
    backend({ delete_tiki_release: fail('locked') });
    await click('Delete');
    expect(useTikiReleasesStore.getState().releases).toHaveLength(1);
    backend({ delete_tiki_release: null });
    await click('Delete');
    expect(useTikiReleasesStore.getState().releases).toEqual([]);
  });

  it.each([
    ['2026-01-01T00:00:20Z', '<1m'], ['2026-01-01T00:30:00Z', '30m'], ['2026-01-01T03:05:00Z', '3h 5m'], ['2026-01-03T04:00:00Z', '2d 4h'], ['junk', null],
  ])('a shipped release shows its notes, link and duration (%s)', async (updatedAt, duration) => {
    backend({ read_release_changelog: '# Notes here', fetch_github_release_url: 'https://gh/r' });
    render(<TikiReleaseDetail release={release({ archived: true, updatedAt })} />);
    await screen.findByText('Notes here');
    expect(text('Run Release')).toBeNull();
    expect(text(duration ?? 'Duration') !== null).toBe(duration !== null);
    await click('View on GitHub');
    expect(window.open).toHaveBeenCalledWith('https://gh/r', '_blank');
  });

  it('shows a GitHub-only release', async () => {
    const gh = { tagName: 'v2', name: null, isDraft: false, isPrerelease: false, url: 'https://gh/r2' } as unknown as GitHubRelease;
    const { rerender } = render(<ReleaseDetail release={gh} />);
    await click('View on GitHub');
    expect(window.open).toHaveBeenCalledWith('https://gh/r2', '_blank');
    expect(text('Completed')).not.toBeNull();
    rerender(<ReleaseDetail release={{ ...gh, isDraft: true }} />);
    expect(text('Draft')).not.toBeNull();
    rerender(<ReleaseDetail release={{ ...gh, isPrerelease: true, url: '' }} />);
    expect(text('Pre-release')).not.toBeNull();
    expect(screen.queryByRole('button')).toBeNull();
  });
});

describe('ResearchDetail', () => {
  const show = async (raw: unknown) => {
    backend({ read_research_doc: raw });
    const view = render(<ResearchDetail filename="doc.md" projectPath="/p1" />);
    await waitFor(() => expect(text('Loading research...')).toBeNull());
    return view;
  };
  const meta = () => [...document.querySelectorAll('.research-detail-tag, .research-detail-date, .research-detail-issue')].map((e) => e.textContent);

  it.each([
    ['---\ntopic: "Caching"\ntags: [a, "b"]\nissues: 3, x, 4\ncreated: 2026-01-05T12:00:00\nother\n---\n\nBody', 'Caching', ['a', 'b', '2026-01-05', '#3', '#4']],
    ['---\ntopic: T\ntags: []\nissues: [ ]\ncreated: someday-soon\n---\nBody', 'T', ['someday-so']],
    ['Body', 'doc.md', []],
  ])('reads the front matter of %j', async (raw, topic, expected) => {
    await show(raw);
    expect(document.querySelector('.research-detail-topic')!.textContent).toBe(topic);
    expect(meta()).toEqual(expected);
    expect(text('Body')).not.toBeNull();
  });

  it('shows unclosed front matter as text, a read error, and nothing for no content', async () => {
    const { unmount } = await show('---\ntopic: T');
    expect(document.querySelector('.research-detail-topic')!.textContent).toBe('doc.md');
    unmount();
    (await show(fail('gone'))).unmount();
    backend({ read_research_doc: fail('gone') });
    render(<ResearchDetail filename="x.md" projectPath="/p1" />);
    await screen.findByText('gone');
  });
});
