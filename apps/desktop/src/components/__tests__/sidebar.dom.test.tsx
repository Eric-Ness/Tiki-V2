// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@tauri-apps/api/core', async () => ({ invoke: (await import('./dom')).invoke }));
vi.mock('@tauri-apps/api/app', () => ({ getVersion: vi.fn(async () => '1.2.3') }));

import { backend, calls, deferred, fail, invoke, issue, openTerminal, pr, setProjects } from './dom';
import { CreateRepoDialog } from '../CreateRepoDialog';
import { ClaudeUsageSection } from '../sidebar/ClaudeUsageSection';
import { IssuesSection } from '../sidebar/IssuesSection';
import { ProjectsSection } from '../sidebar/ProjectsSection';
import { PullRequestsSection } from '../sidebar/PullRequestsSection';
import { ReleasesSection } from '../sidebar/ReleasesSection';
import { ResearchSection } from '../sidebar/ResearchSection';
import { StateSection } from '../sidebar/StateSection';
import { TikiSyncStatus } from '../sidebar/TikiSyncStatus';
import { useActiveWorkSourcesStore } from '../../hooks/useActiveWorkSources';
import type { WorkContext } from '../work/WorkCard';
import {
  useDetailStore, useIssuesStore, useLayoutStore, useProjectsStore, usePullRequestsStore, useReleaseDialogStore,
  useReleasesStore, useResearchStore, useSelectionStore, useTerminalStore, useTikiReleasesStore, useTikiStateStore,
  useTikiSyncStatusStore, useToastStore,
} from '../../stores';

const text = (t: string | RegExp) => screen.queryByText(t);
const label = (t: string | RegExp) => screen.getByLabelText<HTMLButtonElement>(t);
const type = (el: Element, value: string) => fireEvent.change(el, { target: { value } });
const toasts = () => useToastStore.getState().toasts.map((t) => t.message);
const selection = () => useDetailStore.getState().selectionByProject.p1;
const switchTo = (id: string | null) => act(async () => useProjectsStore.getState().setActiveProject(id));
const menu = (card: Element, item: string) => {
  fireEvent.contextMenu(card);
  fireEvent.click(within(screen.getByRole('menu')).getByText(item));
};

beforeEach(() => {
  setProjects();
  useToastStore.setState({ toasts: [] });
  useDetailStore.setState({ selectionByProject: {} });
  useIssuesStore.setState({ issues: [], filter: 'open', searchQuery: '', error: null, isLoading: false, showCreateForm: false });
  usePullRequestsStore.setState({ prs: [], filter: 'open', searchQuery: '', error: null, isLoading: false });
  useReleasesStore.setState({ releases: [], error: null, isLoading: false });
  useTikiReleasesStore.setState({ releases: [] });
  useReleaseDialogStore.setState({ isOpen: false, editingRelease: undefined, initialIssues: undefined });
  useResearchStore.setState({ docs: [], error: null, isLoading: false });
  useTikiStateStore.setState({ activeWork: {}, recentIssues: [], recentReleases: [], planNonces: {} });
  useTerminalStore.setState({ tabsByProject: {}, activeTabByProject: {}, terminalByWorkIdByProject: {} });
  useSelectionStore.setState({ selectedByProject: {}, anchorBySurfaceByProject: {} });
  useLayoutStore.setState({ activeView: 'kanban' });
  backend({ check_gh_auth: true });
});

describe.each([
  { name: 'issues', Section: IssuesSection, cmd: 'fetch_github_issues', row: (n: number) => issue(n), title: (n: number) => `Issue ${n}`, empty: 'Select a project to view issues', none: 'No open issues found' },
  { name: 'pull requests', Section: PullRequestsSection, cmd: 'fetch_github_prs', row: (n: number) => pr(n), title: (n: number) => `PR ${n}`, empty: 'Select a project to view pull requests', none: 'No open pull requests found' },
])('$name list', ({ name, Section, cmd, row, title, empty, none }) => {
  it('loads, searches, and clears the search', async () => {
    backend({ [cmd]: [row(1), row(2)] });
    render(<Section />);
    await screen.findByText(title(1));
    type(screen.getByPlaceholderText(`Search ${name}...`), title(2));
    await waitFor(() => expect(text(title(1))).toBeNull());
    expect(text('1 of 2')).not.toBeNull();
    type(screen.getByPlaceholderText(`Search ${name}...`), 'zzz');
    await screen.findByText(new RegExp(`No ${name} matching`));
    fireEvent.click(label('Clear search'));
    expect(text(title(1))).not.toBeNull();
  });

  it('fetches again on refresh and when the filter changes', async () => {
    backend({ [cmd]: [] });
    render(<Section />);
    await screen.findByText(none);
    await act(async () => void fireEvent.click(label(`Refresh ${name}`)));
    await act(async () => type(document.querySelector('select')!, 'closed'));
    expect(calls(cmd)).toHaveLength(3);
    expect(Object.values(calls(cmd)[2]!)).toContain('closed');
  });

  it('shows an error that can be dismissed', async () => {
    backend({ [cmd]: fail('rate limited') });
    render(<Section />);
    await screen.findByText('rate limited');
    fireEvent.click(label('Dismiss error'));
    expect(text('rate limited')).toBeNull();
  });

  it('asks for sign-in, and does nothing without a project', async () => {
    backend({ check_gh_auth: false });
    render(<Section />);
    await screen.findByText(/gh auth login/);
    invoke.mockClear();
    await switchTo(null);
    expect(text(empty)).not.toBeNull();
    expect(calls(cmd)).toEqual([]);
  });

  it('never shows a slow answer for the previous project', async () => {
    const slow = deferred<unknown[]>();
    backend({ [cmd]: ({ projectPath }: { projectPath: string }) => (projectPath === '/p1' ? slow.promise : [row(2)]) });
    render(<Section />);
    await waitFor(() => expect(calls(cmd)).toHaveLength(1));
    await switchTo('p2');
    await screen.findByText(title(2));
    await act(async () => slow.resolve([row(1)]));
    expect(text(title(1))).toBeNull();
    expect(text(title(2))).not.toBeNull();
  });

  it('a slow sign-in check or a late failure of the previous project changes nothing', async () => {
    const auth = deferred<boolean>();
    backend({ check_gh_auth: () => auth.promise, [cmd]: [row(2)] });
    render(<Section />);
    backend({ check_gh_auth: true });
    await switchTo('p2');
    await act(async () => auth.resolve(false));
    expect(text(/gh auth login/)).toBeNull();
    const late = deferred<void>();
    backend({ [cmd]: ({ projectPath }: { projectPath: string }) => (projectPath === '/p1' ? late.promise.then(() => Promise.reject('late failure')) : [row(2)]) });
    await switchTo('p1');
    await switchTo('p2');
    await act(async () => late.resolve());
    expect(text('late failure')).toBeNull();
    expect(text(title(2))).not.toBeNull();
  });

  it('names no filter when all of them are shown', async () => {
    backend({ [cmd]: [] });
    render(<Section />);
    await act(async () => type(document.querySelector('select')!, 'all'));
    expect(document.querySelector('[class$="-section-empty"]')!.textContent!.replace(/ +/g, ' ')).toBe(`No ${name} found`);
  });
});

describe('IssuesSection cards', () => {
  const card = () => screen.getByText('Issue 1').closest('.issue-card')!;
  const show = async (extra = {}) => {
    backend({ fetch_github_issues: [issue(1, extra), issue(2), issue(3)] });
    render(<IssuesSection />);
    await screen.findByText('Issue 1');
  };

  it('opens an issue by click or key', async () => {
    await show();
    fireEvent.click(card());
    expect(selection()?.selectedIssue).toBe(1);
    fireEvent.keyDown(screen.getByText('Issue 2').closest('.issue-card')!, { key: 'Enter' });
    expect(selection()?.selectedIssue).toBe(2);
  });

  it('keys pressed on a control inside the card stay with that control', async () => {
    await show();
    // fireEvent returns false when the default action (press, toggle) was cancelled.
    expect(fireEvent.keyDown(label('Select issue #1'), { key: ' ' })).toBe(true);
    expect(fireEvent.keyDown(screen.getAllByLabelText('Edit issue')[0], { key: 'Enter' })).toBe(true);
    expect(selection()?.selectedIssue ?? null).toBeNull();
  });

  it('opens by Space, edits by its button, and a press on the checkbox does not start a drag', async () => {
    const onPointerDown = vi.fn();
    backend({ fetch_github_issues: [issue(1), issue(2)] });
    render(<div onPointerDown={onPointerDown}><IssuesSection /></div>);
    await screen.findByText('Issue 1');
    fireEvent.pointerDown(label('Select issue #1'));
    expect(onPointerDown).not.toHaveBeenCalled();
    fireEvent.keyDown(card(), { key: ' ' });
    expect(selection()?.selectedIssue).toBe(1);
    fireEvent.click(screen.getAllByLabelText('Edit issue')[1]);
    expect(text('Edit Issue #2')).not.toBeNull();
    expect(selection()?.selectedIssue).toBe(1);
  });

  it('closing an issue while switching projects does not reload the old project', async () => {
    await show();
    const slow = deferred<null>();
    backend({ close_github_issue: () => slow.promise });
    menu(card(), 'Close Issue');
    await switchTo('p2');
    const before = calls('fetch_github_issues').length;
    await act(async () => slow.resolve(null));
    expect(calls('fetch_github_issues')).toHaveLength(before);
    expect(text('Issue 1')).not.toBeNull();
  });

  it('a blocked clipboard or a closed terminal is logged', async () => {
    await show();
    vi.mocked(navigator.clipboard.writeText).mockRejectedValue('denied');
    backend({ write_terminal: fail('closed') });
    act(() => void openTerminal());
    menu(card(), 'Copy URL');
    menu(card(), 'Run YOLO');
    await act(async () => {});
    expect(console.error).toHaveBeenCalledWith('Failed to copy URL:', 'denied');
    expect(console.error).toHaveBeenCalledWith('Failed to write to terminal:', 'closed');
  });

  it('selects one issue, then a range with shift', async () => {
    await show();
    fireEvent.click(label('Select issue #1'));
    fireEvent.click(label('Select issue #3'), { shiftKey: true });
    expect(useSelectionStore.getState().selected()).toEqual([1, 2, 3]);
  });

  it('menu: open, copy, edit, close', async () => {
    await show();
    menu(card(), 'Open in GitHub');
    expect(window.open).toHaveBeenCalledWith('https://gh/i/1', '_blank');
    menu(card(), 'Copy URL');
    expect(navigator.clipboard.writeText).toHaveBeenCalledWith('https://gh/i/1');
    menu(card(), 'Edit Issue');
    expect(text('Edit Issue #1')).not.toBeNull();
    fireEvent.click(label('Close modal'));
    expect(text('Edit Issue #1')).toBeNull();
    menu(card(), 'Close Issue');
    await waitFor(() => expect(calls('fetch_github_issues')).toHaveLength(2));
    expect(calls('close_github_issue')).toEqual([{ number: 1, projectPath: '/p1' }]);
  });

  it('a closed issue is reopened, not closed again', async () => {
    await show({ state: 'CLOSED' });
    menu(card(), 'Reopen Issue');
    await waitFor(() => expect(calls('reopen_github_issue')).toEqual([{ number: 1, projectPath: '/p1' }]));
    expect(calls('close_github_issue')).toEqual([]);
  });

  it('says so when closing fails', async () => {
    await show();
    backend({ close_github_issue: fail('no rights') });
    menu(card(), 'Close Issue');
    await waitFor(() => expect(toasts()).toEqual(['Could not close #1: no rights']));
  });

  it('runs YOLO in the open terminal and remembers which one', async () => {
    await show();
    menu(card(), 'Run YOLO');
    expect(calls('write_terminal')).toEqual([]);
    act(() => void openTerminal());
    menu(card(), 'Run YOLO');
    await act(async () => {});
    expect(calls('write_terminal')).toEqual([{ id: 'term-1', data: '/tiki:yolo 1\n' }]);
    expect(useLayoutStore.getState().activeView).toBe('terminal');
    expect(useTerminalStore.getState().terminalByWorkIdByProject.p1).toEqual({ 1: 'term-1' });
  });

  it('shows the Tiki status and opens the create form', async () => {
    useTikiStateStore.setState({
      activeWork: { 'issue:1': { type: 'issue', issue: { number: 1 }, status: 'paused', pipelineStep: 'EXECUTE', createdAt: '' } } as never,
    });
    await show();
    expect(text('Paused')).not.toBeNull();
    fireEvent.click(label('Create new issue'));
    expect(screen.queryByRole('dialog')).not.toBeNull();
  });
});

describe('PullRequestsSection', () => {
  it('opens a pull request', async () => {
    backend({ fetch_github_prs: [pr(4)] });
    render(<PullRequestsSection />);
    fireEvent.click(await screen.findByText('PR 4'));
    expect(selection()?.selectedPr).toBe(4);
  });

  it('shows labels and reviews, and opens by Enter or Space only', async () => {
    const tag = (id: string, color: string, description?: string) => ({ id, name: id, color, description });
    backend({ fetch_github_prs: [
      pr(4, { reviewDecision: 'APPROVED', labels: [tag('light', 'ffffff', 'easy'), tag('dark', '000000')] as never }), pr(5, { reviewDecision: 'REVIEW_REQUIRED' }), pr(6),
    ] });
    render(<PullRequestsSection />);
    const card = (await screen.findByText('PR 4')).closest('[role=button]')!;
    expect([text('Approved'), text('Review required')]).not.toContain(null);
    expect([text('light')!, text('dark')!].map((l) => [l.style.color, l.title])).toEqual([['rgb(0, 0, 0)', 'easy'], ['rgb(255, 255, 255)', 'dark']]);
    fireEvent.keyDown(card, { key: 'x' });
    expect(selection()?.selectedPr ?? null).toBeNull();
    fireEvent.keyDown(card, { key: 'Enter' });
    expect(selection()?.selectedPr).toBe(4);
    fireEvent.keyDown(screen.getByText('PR 5').closest('[role=button]')!, { key: ' ' });
    expect(selection()?.selectedPr).toBe(5);
  });
});

describe('ReleasesSection', () => {
  const gh = (tagName: string, extra = {}) => ({ tagName, name: tagName, isDraft: false, isPrerelease: false, url: `https://gh/r/${tagName}`, publishedAt: '', ...extra });
  const local = (version: string, extra = {}) => ({ version, status: 'active', issues: [{ number: 1, title: 'One' }], createdAt: '2026-01-01', ...extra });
  const show = async (first: string) => {
    render(<ReleasesSection />);
    await screen.findByText(first);
  };
  const card = (v: string) => screen.getByText(v).closest('[role=button]')!;

  it('merges GitHub and Tiki releases, newest first', async () => {
    backend({
      fetch_github_releases: [gh('v1.0.0'), gh('v0.9.0', { isDraft: true }), gh('v0.8.0', { isPrerelease: true })],
      load_tiki_releases: [local('v1.10.0'), local('v1.0.0', { archived: true }), local('v1.2.0', { status: 'not_planned', issues: [] })],
    });
    await show('v1.10.0');
    await screen.findByText('v0.8.0');
    expect([...document.querySelectorAll('.releases-section-tiki-card')].map((c) => c.textContent)).toEqual([
      'v1.10.0active1 issue', 'v1.2.0not_planned0 issues', 'v1.0.0completed1 issue', 'v0.9.0draft', 'v0.8.0pre-release',
    ]);
    fireEvent.click(card('v1.10.0'));
    expect(selection()?.selectedTikiRelease).toBe('v1.10.0');
    fireEvent.keyDown(card('v0.9.0'), { key: 'Enter' });
    expect(selection()?.selectedRelease).toBe('v0.9.0');
    menu(card('v1.0.0'), 'View on GitHub');
    expect(window.open).toHaveBeenCalledWith('https://gh/r/v1.0.0', '_blank');
  });

  /** Open the edit dialog of v1.0.0, set the version and return a function that clicks Save. */
  const edit = async (version: string) => {
    await show('v1.0.0');
    menu(card('v1.0.0'), 'Edit Release');
    type(screen.getByLabelText(/^Version/), version);
    return () => act(async () => void fireEvent.click(screen.getByRole('button', { name: 'Save' })));
  };

  it('suggests the next version, saves a new release and reloads the list', async () => {
    const onDisk = [local('v1.2.9')];
    backend({
      load_tiki_releases: () => [...onDisk], fetch_github_releases: [], fetch_github_issues: [issue(5)],
      save_tiki_release: ({ release }: { release: never }) => void onDisk.push(release),
    });
    await show('v1.2.9');
    fireEvent.click(label('Add release'));
    expect(screen.getByLabelText<HTMLInputElement>(/^Version/).value).toBe('v1.2.10');
    fireEvent.click(await screen.findByLabelText('Add issue #5'));
    await act(async () => void fireEvent.click(screen.getByRole('button', { name: 'Create' })));
    expect(calls('save_tiki_release')).toMatchObject([{ tikiPath: '/p1/.tiki', oldVersion: null, release: { version: 'v1.2.10', issues: [{ number: 5 }] } }]);
    expect(text('v1.2.10')).not.toBeNull();
    expect(useReleaseDialogStore.getState().isOpen).toBe(false);
  });

  it('a rename names the old version, so the backend can replace its file', async () => {
    backend({ load_tiki_releases: [local('v1.0.0')], fetch_github_releases: [], fetch_github_issues: [] });
    await (await edit('v1.1.0'))();
    expect(calls('save_tiki_release')).toMatchObject([{ oldVersion: 'v1.0.0', release: { version: 'v1.1.0' } }]);
  });

  it('a refused save says why and keeps the dialog open', async () => {
    backend({ load_tiki_releases: [local('v1.0.0')], fetch_github_releases: [], fetch_github_issues: [], save_tiki_release: fail('release v0.9.0 already exists') });
    await (await edit('v0.9.0'))();
    expect(toasts()).toEqual(['Could not save release v0.9.0: release v0.9.0 already exists']);
    expect(screen.getByLabelText<HTMLInputElement>(/^Version/).value).toBe('v0.9.0');
  });

  it('saves once, however often Save is clicked, and cannot be closed meanwhile', async () => {
    const slow = deferred<null>();
    backend({ load_tiki_releases: [local('v1.0.0')], fetch_github_releases: [], fetch_github_issues: [], save_tiki_release: () => slow.promise });
    await edit('v1.1.0');
    act(() => {
      const save = screen.getByRole('button', { name: 'Save' });
      save.click();
      save.click();
    });
    expect(calls('save_tiki_release')).toHaveLength(1);
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(useReleaseDialogStore.getState().isOpen).toBe(true);
    await act(async () => slow.resolve(null));
    expect(useReleaseDialogStore.getState().isOpen).toBe(false);
  });

  it('a save that ends after a project switch leaves the new project alone', async () => {
    const slow = deferred<null>();
    backend({
      load_tiki_releases: ({ tikiPath }: { tikiPath: string }) => [local(tikiPath === '/p1/.tiki' ? 'v1.0.0' : 'v2.0.0')],
      fetch_github_releases: [], fetch_github_issues: [], save_tiki_release: () => slow.promise,
    });
    await (await edit('v1.1.0'))();
    await switchTo('p2');
    expect(useReleaseDialogStore.getState().isOpen).toBe(false);
    // The pending save does not lock the new project's dialog.
    act(() => useReleaseDialogStore.getState().openDialog());
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(useReleaseDialogStore.getState().isOpen).toBe(false);
    act(() => useReleaseDialogStore.getState().openDialog());
    await act(async () => slow.resolve(null));
    expect(useReleaseDialogStore.getState().isOpen).toBe(true);
    expect(useTikiReleasesStore.getState().releases.map((r) => r.version)).toEqual(['v2.0.0']);
  });

  it('a save that ends after switching away and back leaves a newer dialog open', async () => {
    const slow = deferred<null>();
    backend({ load_tiki_releases: [local('v1.0.0')], fetch_github_releases: [], fetch_github_issues: [], save_tiki_release: () => slow.promise });
    await (await edit('v1.1.0'))();
    await switchTo('p2');
    await switchTo('p1');
    act(() => useReleaseDialogStore.getState().openDialog());
    await act(async () => slow.resolve(null));
    expect(useReleaseDialogStore.getState().isOpen).toBe(true);
  });

  it('deletes a release', async () => {
    backend({ load_tiki_releases: [local('v1.0.0')], fetch_github_releases: [] });
    await show('v1.0.0');
    menu(card('v1.0.0'), 'Delete Release');
    await act(async () => {});
    expect(calls('delete_tiki_release')).toEqual([{ version: 'v1.0.0', tikiPath: '/p1/.tiki' }]);
    expect(text('v1.0.0')).toBeNull();
    expect(text(/No releases found/)).not.toBeNull();
  });

  it('opens by Space but not by other keys', async () => {
    backend({ load_tiki_releases: [local('v1.0.0')], fetch_github_releases: [] });
    await show('v1.0.0');
    fireEvent.keyDown(card('v1.0.0'), { key: 'x' });
    expect(selection()?.selectedTikiRelease ?? null).toBeNull();
    fireEvent.keyDown(card('v1.0.0'), { key: ' ' });
    expect(selection()?.selectedTikiRelease).toBe('v1.0.0');
  });

  it('a release whose file cannot be deleted still leaves the list', async () => {
    backend({ load_tiki_releases: [local('v1.0.0')], fetch_github_releases: [], delete_tiki_release: fail('locked') });
    await show('v1.0.0');
    menu(card('v1.0.0'), 'Delete Release');
    await act(async () => {});
    expect(text('v1.0.0')).toBeNull();
    expect(console.error).toHaveBeenCalledWith('Failed to delete Tiki release:', 'locked');
  });

  it('a refused new release keeps the dialog open', async () => {
    backend({ load_tiki_releases: [local('v1.2.9')], fetch_github_releases: [], fetch_github_issues: [issue(5)], save_tiki_release: fail('disk full') });
    await show('v1.2.9');
    fireEvent.click(label('Add release'));
    fireEvent.click(await screen.findByLabelText('Add issue #5'));
    await act(async () => void fireEvent.click(screen.getByRole('button', { name: 'Create' })));
    expect(toasts()).toEqual(['Could not save release v1.2.10: disk full']);
    expect(useReleaseDialogStore.getState().isOpen).toBe(true);
  });

  it('GitHub answers and failures for the previous project are ignored', async () => {
    const slow = deferred<unknown[]>();
    const late = deferred<void>();
    backend({ load_tiki_releases: [], fetch_github_releases: () => slow.promise });
    render(<ReleasesSection />);
    await waitFor(() => expect(calls('fetch_github_releases')).toHaveLength(1));
    backend({ fetch_github_releases: ({ projectPath }: { projectPath: string }) => (projectPath === '/p1' ? late.promise.then(() => Promise.reject('late failure')) : [gh('v2.0.0')]) });
    await switchTo('p2');
    await screen.findByText('v2.0.0');
    await act(async () => slow.resolve([gh('v1.0.0')]));
    expect(text('v1.0.0')).toBeNull();
    await switchTo('p1');
    await switchTo('p2');
    await act(async () => late.resolve());
    expect(text('late failure')).toBeNull();
    expect(text('v2.0.0')).not.toBeNull();
  });

  it('never shows the previous project, even when it answers late', async () => {
    const slow = deferred<unknown[]>();
    backend({
      load_tiki_releases: ({ tikiPath }: { tikiPath: string }) => (tikiPath === '/p1/.tiki' ? slow.promise : [local('v2.0.0')]),
      fetch_github_releases: [],
    });
    render(<ReleasesSection />);
    await switchTo('p2');
    await screen.findByText('v2.0.0');
    await act(async () => slow.resolve([local('v1.0.0')]));
    expect(text('v1.0.0')).toBeNull();
  });

  it('shows errors and the no-project state', async () => {
    backend({ load_tiki_releases: fail('x'), fetch_github_releases: fail('offline') });
    await show('offline');
    fireEvent.click(label('Dismiss error'));
    backend({ check_gh_auth: false });
    fireEvent.click(label('Refresh releases'));
    await screen.findByText(/Not authenticated/);
    await switchTo(null);
    expect(text('Select a project to view GitHub releases')).not.toBeNull();
  });
});

describe('ResearchSection', () => {
  const doc = (topic: string, created: string) => ({ filename: `${topic}.md`, topic, tags: ['t'], issues: [], created });
  const ago = (ms: number) => new Date(Date.now() - ms).toISOString();

  it('lists docs with their age and opens one', async () => {
    backend({
      list_research_docs: [doc('now', ago(0)), doc('min', ago(60_000)), doc('mins', ago(120_000)), doc('hour', ago(3_600_000)), doc('hours', ago(7_200_000)), doc('day', ago(86_400_000)), doc('days', ago(3 * 86_400_000)), doc('old', '2020-01-05T12:00:00'), doc('odd', 'unknown-day')],
    });
    render(<ResearchSection />);
    await screen.findByText('mins');
    expect([...document.querySelectorAll('.research-section-date')].map((d) => d.textContent)).toEqual([
      'just now', '1 minute ago', '2 minutes ago', '1 hour ago', '2 hours ago', '1 day ago', '3 days ago', '2020-01-05', 'unknown-da',
    ]);
    fireEvent.click(screen.getByText('mins'));
    expect(selection()?.selectedResearchDoc).toBe('mins.md');
    fireEvent.keyDown(screen.getByText('hour').closest('[role=button]')!, { key: 'x' });
    expect(selection()?.selectedResearchDoc).toBe('mins.md');
    fireEvent.keyDown(screen.getByText('hour').closest('[role=button]')!, { key: ' ' });
    expect(selection()?.selectedResearchDoc).toBe('hour.md');
  });

  it('shows errors, the empty state and no project', async () => {
    backend({ list_research_docs: fail('denied') });
    render(<ResearchSection />);
    await screen.findByText('denied');
    fireEvent.click(label('Dismiss error'));
    expect(text(/No research docs yet/)).not.toBeNull();
    await switchTo(null);
    expect(text('Select a project to view research docs')).not.toBeNull();
  });

  it('ignores a late answer for the previous project', async () => {
    const slow = deferred<unknown[]>();
    backend({ list_research_docs: ({ tikiPath }: { tikiPath: string }) => (tikiPath === '/p1/.tiki' ? slow.promise : [doc('new', ago(0))]) });
    render(<ResearchSection />);
    await switchTo('p2');
    await screen.findByText('new');
    await act(async () => slow.resolve([doc('stale', ago(0))]));
    expect(text('stale')).toBeNull();
    const late = deferred<void>();
    backend({ list_research_docs: ({ tikiPath }: { tikiPath: string }) => (tikiPath === '/p1/.tiki' ? late.promise.then(() => Promise.reject('late failure')) : [doc('new', ago(0))]) });
    await switchTo('p1');
    await switchTo('p2');
    await act(async () => late.resolve());
    expect(text('late failure')).toBeNull();
    expect(text('new')).not.toBeNull();
  });
});

describe('ProjectsSection', () => {
  const add = () => act(async () => void fireEvent.click(screen.getByRole('button', { name: 'Add Project' })));
  const names = () => useProjectsStore.getState().projects.map((p) => p.name);

  it('adds a Tiki folder, once', async () => {
    backend({ read_framework_version: '1.2.3', select_project_directory: 'C:\\work\\demo', validate_tiki_directory: true });
    render(<ProjectsSection />);
    await add();
    expect(names()).toEqual(['Project p1', 'Project p2', 'demo']);
    await add();
    expect(text('This project has already been added')).not.toBeNull();
    fireEvent.click(label('Dismiss error'));
    backend({ select_project_directory: null });
    await add();
    backend({ select_project_directory: fail('dialog broke') });
    await add();
    expect(text('Failed to add project: dialog broke')).not.toBeNull();
    expect(names()).toHaveLength(3);
  });

  it('declining to initialize a plain folder adds nothing', async () => {
    backend({ select_project_directory: '/new', validate_tiki_directory: false });
    vi.mocked(window.confirm).mockReturnValue(false);
    render(<ProjectsSection />);
    await add();
    expect(calls('init_tiki_project')).toEqual([]);
    expect(names()).toHaveLength(2);
  });

  it('initializes a plain folder, selects it, then offers a GitHub repo once its terminal is up', async () => {
    backend({ select_project_directory: '/new', validate_tiki_directory: false, init_tiki_project: ['no git user'], read_framework_version: '1.2.3' });
    render(<><ProjectsSection /><CreateRepoDialog /></>);
    await add();
    const { activeProjectId, projects } = useProjectsStore.getState();
    expect(projects.find((p) => p.id === activeProjectId)?.path).toBe('/new');
    expect(toasts()).toEqual(['Tiki initialized with warnings: no git user']);
    expect(screen.queryByRole('dialog')).toBeNull();
    act(() => void openTerminal(activeProjectId!));
    fireEvent.click(await screen.findByText('Private'));
    await waitFor(() => expect(calls('write_terminal')).toEqual([{ id: 'term-1', data: 'gh repo create --source=. --remote=origin --private\n' }]));
    expect(useLayoutStore.getState().activeView).toBe('terminal');
  });

  describe('the GitHub repo offer', () => {
    /** Initialize a new folder; returns the new project's id. */
    const create = async () => {
      backend({ select_project_directory: '/new', validate_tiki_directory: false, init_tiki_project: [], read_framework_version: '1.2.3' });
      render(<><ProjectsSection /><CreateRepoDialog /></>);
      await add();
      return useProjectsStore.getState().activeProjectId!;
    };

    it('waits until the new project is shown, and is made once', async () => {
      const id = await create();
      await switchTo('p1');
      act(() => void openTerminal(id));
      expect(screen.queryByRole('dialog')).toBeNull();
      await switchTo(id);
      expect(screen.queryByRole('dialog')).not.toBeNull();
      act(() => void openTerminal(id, 'term-2'));
      expect(calls('git_remote_get')).toHaveLength(1);
      await act(async () => void fireEvent.click(screen.getByText('Cancel')));
      expect(screen.queryByRole('dialog')).toBeNull();
      expect(calls('write_terminal')).toEqual([]);
    });

    it('says what to do when the terminal is gone', async () => {
      const id = await create();
      await act(async () => void openTerminal(id));
      vi.useFakeTimers();
      act(() => useTerminalStore.setState({ tabsByProject: {}, activeTabByProject: {} }));
      fireEvent.click(screen.getByText('Public'));
      await act(async () => void (await vi.advanceTimersByTimeAsync(1000)));
      expect(toasts()).toEqual([expect.stringMatching(/^Open a terminal in new,/)]);
      expect(calls('write_terminal')).toEqual([]);
    });

    it('uses the first tab when none is active, and reports a refused command', async () => {
      const id = await create();
      await act(async () => void openTerminal(id));
      act(() => useTerminalStore.setState({ activeTabByProject: {} }));
      backend({ write_terminal: fail('closed') });
      await act(async () => void fireEvent.click(screen.getByText('Public')));
      expect(calls('write_terminal')).toEqual([{ id: 'term-1', data: 'gh repo create --source=. --remote=origin --public\n' }]);
      expect(toasts()).toEqual([expect.stringMatching(/^Open a terminal in new,/)]);
    });

    it('is dropped when the remote cannot be read', async () => {
      const id = await create();
      backend({ git_remote_get: fail('no git') });
      await act(async () => void openTerminal(id));
      expect(screen.queryByRole('dialog')).toBeNull();
      expect(console.error).toHaveBeenCalledWith('Failed to offer GitHub repo creation:', 'no git');
    });
  });

  it('starts empty, names a drive root, and watches nothing after the last project is removed', async () => {
    setProjects(null, []);
    backend({ select_project_directory: 'C:\\', validate_tiki_directory: true, read_framework_version: '1.2.3' });
    render(<ProjectsSection />);
    expect(text('No projects added yet')).not.toBeNull();
    expect(calls('switch_project')).toEqual([]);
    await add();
    expect(names()).toEqual(['Unknown']);
    await act(async () => void fireEvent.click(label('Remove Unknown')));
    expect(text('No projects added yet')).not.toBeNull();
    expect(calls('switch_project')).toEqual([{ path: 'C:\\' }]);
  });

  it('opens by Space, shortens a long path, and installs once', async () => {
    const path = `/${'deep/'.repeat(12)}end`;
    useProjectsStore.setState((s) => ({ projects: [s.projects[0], { ...s.projects[1], path }] }));
    backend({ read_framework_version: '1.2.3' });
    render(<ProjectsSection />);
    const shown = document.querySelectorAll('.project-card-path')[1];
    expect(shown.textContent).toBe(`...${path.slice(-37)}`);
    expect(shown.getAttribute('title')).toBe(path);
    await act(async () => void fireEvent.keyDown(screen.getByText('Project p2').closest('.project-card')!, { key: ' ' }));
    expect(useProjectsStore.getState().activeProjectId).toBe('p2');
    const slow = deferred<string>();
    backend({ install_framework: () => slow.promise });
    const ask = () => act(() => void window.dispatchEvent(new CustomEvent('tiki:install-framework', { detail: { projectPath: path } })));
    ask();
    ask();
    await act(async () => slow.resolve('1.2.3'));
    expect(calls('install_framework')).toEqual([{ projectPath: path }]);
  });

  it('does not offer a repo when a remote exists, and reports a failed init', async () => {
    backend({ select_project_directory: '/new', validate_tiki_directory: false, init_tiki_project: [], git_remote_get: 'origin', read_framework_version: '1.2.3' });
    render(<><ProjectsSection /><CreateRepoDialog /></>);
    await add();
    await act(async () => void openTerminal(useProjectsStore.getState().activeProjectId!));
    expect(calls('git_remote_get')).toEqual([{ projectPath: '/new' }]);
    expect(screen.queryByRole('dialog')).toBeNull();
    backend({ select_project_directory: '/other', init_tiki_project: fail('read-only') });
    await add();
    expect(text('Failed to initialize Tiki: read-only')).not.toBeNull();
  });

  it('switching watches the new project and offers a framework update', async () => {
    backend({ read_framework_version: '1.0.0', install_framework: '1.2.3' });
    render(<ProjectsSection />);
    await waitFor(() => expect(toasts()[0]).toMatch(/framework outdated for Project p1/));
    fireEvent.keyDown(screen.getByText('Project p2').closest('.project-card')!, { key: 'Enter' });
    await waitFor(() => expect(calls('switch_project')).toEqual([{ path: '/p1' }, { path: '/p2' }]));
    await waitFor(() => expect(toasts()).toHaveLength(2));
    await act(async () => useToastStore.getState().toasts[1].action!.onClick());
    expect(calls('install_framework')).toEqual([{ projectPath: '/p2' }]);
    expect(toasts()).toContain('Framework updated to v1.2.3');
    backend({ install_framework: fail('locked') });
    await act(async () => void fireEvent.click(label('Update Tiki framework for Project p1')));
    expect(toasts()).toContain('Framework update failed: locked');
  });

  it('warns when the project cannot be watched', async () => {
    backend({ switch_project: fail('gone'), read_framework_version: fail('gone') });
    render(<ProjectsSection />);
    await waitFor(() => expect(toasts()).toEqual(["Couldn't watch Project p1 for changes: gone"]));
  });

  it('removes a project after a confirmation, with its terminals and selections', () => {
    openTerminal('p2');
    render(<ProjectsSection />);
    expect(fireEvent.keyDown(label('Remove Project p2'), { key: 'Enter' })).toBe(true);
    expect(useProjectsStore.getState().activeProjectId).toBe('p1');
    vi.mocked(window.confirm).mockReturnValueOnce(false);
    fireEvent.click(label('Remove Project p2'));
    expect(names()).toHaveLength(2);
    fireEvent.click(label('Remove Project p2'));
    expect(names()).toEqual(['Project p1']);
    expect(useTerminalStore.getState().tabsByProject.p2).toBeUndefined();
  });
});

describe('ClaudeUsageSection', () => {
  const limit = (utilization: number, mins: number) => ({ utilization, resetsAt: new Date(Date.now() + mins * 60_000 + 5000).toISOString() });

  it('saves a session key, then shows the usage bars', async () => {
    backend({
      has_claude_session_key: false,
      get_claude_usage: { fiveHour: limit(95, 30), sevenDay: limit(75, 90), sevenDayOpus: limit(5, 60 * 50), sevenDaySonnet: { utilization: 1, resetsAt: null } },
    });
    render(<ClaudeUsageSection />);
    const key = await screen.findByPlaceholderText('sk-ant-...');
    fireEvent.keyDown(key, { key: 'Enter' });
    expect(calls('save_claude_session_key')).toEqual([]);
    type(key, ' test-key ');
    fireEvent.keyDown(key, { key: 'Enter' });
    await screen.findByText('95%');
    expect(calls('save_claude_session_key')).toEqual([{ key: 'test-key' }]);
    expect(['resets in 30m', 'resets in 1h 30m', 'resets in 2d 2h'].map((t) => text(t) !== null)).toEqual([true, true, true]);
    await act(async () => void fireEvent.click(screen.getByText('Clear Key')));
    expect(screen.queryByPlaceholderText('sk-ant-...')).not.toBeNull();
  });

  it('says so when the key cannot be saved', async () => {
    backend({ has_claude_session_key: fail('x'), save_claude_session_key: fail('keychain locked') });
    render(<ClaudeUsageSection />);
    type(await screen.findByPlaceholderText('sk-ant-...'), 'k');
    fireEvent.click(screen.getByText('Save'));
    await screen.findByText('keychain locked');
    type(screen.getByPlaceholderText('sk-ant-...'), 'k2');
    fireEvent.keyDown(screen.getByPlaceholderText('sk-ant-...'), { key: 'Tab' });
    expect(calls('save_claude_session_key')).toHaveLength(1);
  });

  it('shows a fetch error, refreshes, and keeps the key when clearing fails', async () => {
    backend({ has_claude_session_key: true, get_claude_usage: fail('expired') });
    render(<ClaudeUsageSection />);
    await screen.findByText('expired');
    fireEvent.click(document.querySelector('.claude-usage-error-dismiss')!);
    expect(text('expired')).toBeNull();
    backend({ get_claude_usage: { fiveHour: { utilization: 10, resetsAt: '2020-01-01T00:00:00Z' } } });
    await act(async () => void fireEvent.click(screen.getByTitle('Refresh')));
    expect(text('resets in resetting...')).not.toBeNull();
    backend({ clear_claude_session_key: fail('busy') });
    await act(async () => void fireEvent.click(screen.getByText('Clear Key')));
    expect(text('busy')).not.toBeNull();
    expect(text('10%')).not.toBeNull();
  });
});

describe('active work', () => {
  const work = (extra = {}) =>
    ({ type: 'issue', issue: { number: 1, title: 'Issue 1' }, status: 'paused', pipelineStep: 'EXECUTE', createdAt: new Date().toISOString(), ...extra }) as unknown as WorkContext;
  const show = (w: WorkContext) => {
    useTikiStateStore.setState({ activeWork: { 'issue:1': w } });
    render(<StateSection activeWork={{ 'issue:1': w }} />);
  };
  const button = (name: string) => screen.getByRole<HTMLButtonElement>('button', { name });

  it('opens the issue; keys on its buttons do not', () => {
    show(work({ status: 'executing' }));
    expect(fireEvent.keyDown(button('Pause'), { key: 'Enter' })).toBe(true);
    expect(selection()?.selectedIssue ?? null).toBeNull();
    fireEvent.click(document.querySelector('.work-progress-card')!);
    expect(selection()?.selectedIssue).toBe(1);
  });

  it('pauses, resets, and removes after a confirmation', async () => {
    show(work({ status: 'executing' }));
    fireEvent.click(button('Pause'));
    fireEvent.click(button('Reset'));
    fireEvent.click(button('Remove'));
    fireEvent.click(button('Cancel'));
    fireEvent.click(button('Remove'));
    await act(async () => void fireEvent.click(button('Confirm')));
    expect(calls('update_work_status').map((a) => a!.action)).toEqual(['pause', 'reset', 'remove']);
    backend({ update_work_status: fail('locked') });
    await act(async () => void fireEvent.click(button('Pause')));
    expect(toasts()).toEqual(['Could not pause issue:1: locked']);
  });

  it('resume opens a terminal first, then sends the command to it', async () => {
    show(work());
    const resume = screen.getAllByRole('button').find((b) => /Sends "/.test(b.title))!;
    await act(async () => void fireEvent.click(resume));
    expect(calls('write_terminal')).toEqual([]);
    expect(useTerminalStore.getState().tabsByProject.p1).toHaveLength(1);
    await act(async () => void fireEvent.click(resume));
    expect(calls('write_terminal')).toMatchObject([{ data: expect.stringMatching(/^\/tiki:execute 1/) }]);
  });
});

describe('active work fixes', () => {
  const entry = (extra = {}) =>
    ({ type: 'issue', issue: { number: 1, title: 'Issue 1' }, status: 'executing', pipelineStep: 'EXECUTE', createdAt: new Date().toISOString(), ...extra }) as unknown as WorkContext;
  const show = async (w: WorkContext, github: Parameters<typeof issue>[1] | null, key = 'issue:1') => {
    if (github) useIssuesStore.setState({ issues: [issue(1, github)] });
    useTikiStateStore.setState({ activeWork: { [key]: w } });
    await act(async () => void render(<StateSection activeWork={{ [key]: w }} />));
  };
  const fix = () => act(async () => void fireEvent.click(screen.getByRole('button', { name: 'Fix' })));
  const card = () => document.querySelector('.work-progress-card')!;

  it('opens GitHub for an issue closed there, or the detail panel without a link', async () => {
    await show(entry(), { state: 'CLOSED' });
    await fix();
    expect(window.open).toHaveBeenCalledWith('https://gh/i/1', '_blank');
    expect(selection()?.selectedIssue ?? null).toBeNull();
    await act(async () => useIssuesStore.setState({ issues: [issue(1, { state: 'CLOSED', url: '' })] }));
    await fix();
    expect(window.open).toHaveBeenCalledTimes(1);
    expect(selection()?.selectedIssue).toBe(1);
  });

  it('finishes shipping in the terminal of the issue, and logs a closed terminal', async () => {
    openTerminal();
    useTerminalStore.getState().associateWorkTerminal(1, 'term-1');
    backend({ write_terminal: fail('closed') });
    await show(entry({ status: 'completed', pipelineStep: 'SHIP' }), {});
    await fix();
    expect(calls('write_terminal')).toEqual([{ id: 'term-1', data: '/tiki:ship 1\r' }]);
    expect(useLayoutStore.getState().activeView).toBe('terminal');
    expect(console.error).toHaveBeenCalledWith('write_terminal failed:', 'closed');
  });

  it('opens by Enter or Space, not by other keys', async () => {
    await show(entry(), null);
    fireEvent.keyDown(card(), { key: 'x' });
    expect(selection()?.selectedIssue ?? null).toBeNull();
    fireEvent.keyDown(card(), { key: 'Enter' });
    expect(selection()?.selectedIssue).toBe(1);
    useDetailStore.setState({ selectionByProject: {} });
    fireEvent.keyDown(card(), { key: ' ' });
    expect(selection()?.selectedIssue).toBe(1);
  });

  it('counts the time of a running phase, and a release without finished issues', async () => {
    useActiveWorkSourcesStore.getState().reset(null); // forget what earlier tests fetched
    backend({ get_plan: { phases: [{ number: 1, title: 'a', status: 'executing', startedAt: new Date(Date.now() - 125_000).toISOString() }] } });
    await show(entry({ phase: { current: 1, total: 1, status: 'executing' } }), null);
    await waitFor(() => expect(document.querySelector('.work-progress-timer')?.textContent).toMatch(/2m/));
    cleanup();
    await show({ type: 'release', release: { version: 'v1', issues: [1, 2] }, status: 'executing', pipelineStep: 'EXECUTE', createdAt: '' } as never, null, 'release:v1');
    expect(document.querySelector('.work-progress-release')!.textContent).toMatch(/0 ?\/ ?2 issues/);
  });
});

describe('TikiSyncStatus', () => {
  it('names stale sources and unreadable work', () => {
    useTikiSyncStatusStore.setState({
      failures: { state: 'bad json' },
      invalidWork: [
        { key: 'issue:9', issueNumber: 9, title: 'Nine', status: 'weird', error: 'unknown status' },
        { key: 'issue:8', issueNumber: 8, error: 'e' }, { key: 'release:v1', version: 'v1', error: 'e' }, { key: 'x', error: 'e' },
      ] as never,
    });
    render(<TikiSyncStatus />);
    expect(text(/Couldn't reload state\.json/)).not.toBeNull();
    for (const t of ['#9 Nine', 'Issue #8', 'Release v1', 'weird', 'unknown status']) expect(text(t)).not.toBeNull();
    act(() => useTikiSyncStatusStore.setState({ failures: {}, invalidWork: [] }));
    expect(document.querySelector('.tiki-sync-status')).toBeNull();
  });
});
