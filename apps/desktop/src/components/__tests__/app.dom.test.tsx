// @vitest-environment jsdom
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@tauri-apps/api/core', async () => ({ invoke: (await import('./dom')).invoke }));
vi.mock('@tauri-apps/api/app', () => ({ getVersion: vi.fn(async () => '9.9.9') }));
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn(async () => () => {}) }));
vi.mock('@tauri-apps/plugin-shell', () => ({ open: vi.fn() }));
vi.mock('../../utils/updater', () => ({ checkForAppUpdates: vi.fn() }));
// The shell itself is covered by terminal.dom.test.tsx.
vi.mock('../terminal', () => ({ TerminalPane: () => <div>terminal pane</div> }));

import { getVersion } from '@tauri-apps/api/app';
import App from '../../App';
import { checkForAppUpdates } from '../../utils/updater';
import { backend, calls, deferred, fail, issue, openTerminal, pr, setProjects } from './dom';
import {
  useCommandPaletteStore, useDetailStore, useIssuesStore, useLayoutStore, useProjectsStore, useSettingsStore, useTerminalStore, useTikiStateStore,
} from '../../stores';
import { syncTikiStateStore } from '../../utils/tikiStateSync';

const text = (t: string | RegExp) => screen.queryByText(t);
const button = (name: string | RegExp) => screen.getByRole<HTMLButtonElement>('button', { name });
const detail = () => document.querySelector('.detail-content')!;
const title = () => detail().querySelector('.detail-title')?.textContent ?? null;
const show = async () => {
  await act(async () => void render(<App />));
};
/** Select an issue and wait for the lazy panel to show `expected`. */
const select = async (n: number, expected: string | null = `Issue ${n}`) => {
  await act(async () => useDetailStore.getState().setSelectedIssue(n));
  await waitFor(() => expect(title()).toBe(expected), { timeout: 10_000 });
};

beforeEach(() => {
  setProjects();
  useDetailStore.setState({ selectionByProject: {} });
  useLayoutStore.setState({ activeView: 'terminal' });
  useSettingsStore.getState().resetAppearance();
  useIssuesStore.setState({ issues: [], filter: 'open', searchQuery: '' });
  useTerminalStore.setState({ tabsByProject: {}, activeTabByProject: {}, terminalByWorkIdByProject: {} });
  syncTikiStateStore(null);
  backend({
    check_gh_auth: true, fetch_github_issues: [issue(1), issue(2)], fetch_github_prs: [pr(4)], fetch_github_releases: [], load_tiki_releases: [],
    list_research_docs: [], fetch_issue_comments: [], has_claude_session_key: false, tiki_doctor: fail('not now'), read_framework_version: '9.9.9',
    get_state: { schemaVersion: 1, activeWork: {}, history: { recentIssues: [] } },
  });
});

describe('App', () => {
  it('shows the project, its folder and the version, and checks for updates', async () => {
    await show();
    expect(document.querySelector('.project-title')!.textContent).toBe('Project p1');
    expect(text('/p1/.tiki')).not.toBeNull();
    expect(text('v9.9.9')).not.toBeNull();
    fireEvent.click(button('Check for Updates'));
    expect(vi.mocked(checkForAppUpdates).mock.calls).toEqual([[false], [true]]);
    fireEvent.click(button('Reset Layout'));
  });

  it('switches views with Ctrl+number and opens the overlays', async () => {
    await show();
    const press = (key: string) => act(async () => void fireEvent.keyDown(window, { key, ctrlKey: true }));
    const view = () => useLayoutStore.getState().activeView;
    await press('2');
    expect(view()).toBe('kanban');
    await screen.findByText('Filter:', undefined, { timeout: 10_000 });
    await press('3');
    expect(view()).toBe('dependencies');
    await press(',');
    expect(view()).toBe('settings');
    await press('1');
    expect(view()).toBe('terminal');
    fireEvent.click(screen.getByText('Kanban'));
    expect(view()).toBe('kanban');
    fireEvent.click(screen.getByTitle(/^Settings/));
    expect(view()).toBe('settings');
    await press('k');
    expect(useCommandPaletteStore.getState().isOpen).toBe(true);
    await press('k');
    await press('/');
    expect(screen.queryAllByText('Keyboard Shortcuts').length).toBeGreaterThan(0);
    await press('/');
    fireEvent.click(screen.getByTitle(/^Keyboard Shortcuts/));
    expect(screen.queryAllByText('Keyboard Shortcuts').length).toBeGreaterThan(0);
  }, 20_000);

  it('leaves other keys to the page', async () => {
    await show();
    fireEvent.keyDown(window, { key: '2' });
    fireEvent.keyDown(window, { key: '2', ctrlKey: true, altKey: true });
    expect(fireEvent.keyDown(window, { key: '9', ctrlKey: true })).toBe(true);
    expect(useLayoutStore.getState().activeView).toBe('terminal');
    expect(useCommandPaletteStore.getState().isOpen).toBe(false);
  });

  it('opens the shortcuts from the command palette and closes them', async () => {
    await show();
    act(() => useCommandPaletteStore.getState().open());
    fireEvent.click(await screen.findByText('Keyboard Shortcuts', { selector: '.command-palette-item-title' }));
    fireEvent.click(await screen.findByTitle('Close (Esc)'));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Keyboard shortcuts' })).toBeNull());
  });

  it('applies the theme, and follows the system one', async () => {
    const theme = () => document.documentElement.getAttribute('data-theme');
    let changed!: (e: { matches: boolean }) => void;
    window.matchMedia = vi.fn(() => ({ matches: false, addEventListener: (_: string, f: typeof changed) => (changed = f), removeEventListener() {}, addListener() {}, removeListener() {} })) as never;
    await show();
    act(() => useSettingsStore.getState().updateAppearance({ theme: 'light' }));
    expect(theme()).toBe('light');
    act(() => useSettingsStore.getState().updateAppearance({ theme: 'system' }));
    expect(theme()).toBe('light');
    act(() => changed({ matches: true }));
    expect(theme()).toBe('dark');
    act(() => changed({ matches: false }));
    expect(theme()).toBe('light');
  });

  it('starts Claude in the active terminal', async () => {
    await show();
    await act(async () => void fireEvent.click(button('Start Claude')));
    expect(calls('write_terminal')).toEqual([]);
    act(() => void openTerminal());
    await act(async () => void fireEvent.click(button('Start Claude')));
    expect(calls('write_terminal')).toEqual([{ id: 'term-1', data: 'claude --dangerously-skip-permissions\n' }]);
  });

  it('a dark system starts dark', async () => {
    window.matchMedia = vi.fn(() => ({ matches: true, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} })) as never;
    useSettingsStore.getState().updateAppearance({ theme: 'system' });
    await show();
    expect(document.documentElement.getAttribute('data-theme')).toBe('dark');
  });

  it('a dead terminal does not break Start Claude; an unknown version is not shown', async () => {
    vi.mocked(getVersion).mockRejectedValueOnce(new Error('no tauri'));
    backend({ write_terminal: fail('no pty') });
    await show();
    act(() => void openTerminal());
    await act(async () => void fireEvent.click(button('Start Claude')));
    expect(calls('write_terminal')).toHaveLength(1);
    expect(console.error).toHaveBeenCalledWith('Failed to write to terminal:', 'no pty');
    expect(text(/^v\d/)).toBeNull();
  });

  it('without a project no state is read, and terminals use the default group', async () => {
    setProjects(null, []);
    backend({ fetch_github_issue_by_number: fail('no repo') });
    await show();
    expect(calls('get_state')).toEqual([]);
    expect(document.querySelector('.footer .path')!.textContent).toBe('');
    act(() => void openTerminal('default'));
    await act(async () => void fireEvent.click(button('Start Claude')));
    expect(calls('write_terminal')).toHaveLength(1);
    await select(7, null);
    expect(calls('fetch_github_issue_by_number')).toEqual([{ number: 7, projectPath: null }]);
  });

  it('the recovery dialog can be dismissed', async () => {
    backend({ get_state: fail('expected value at line 1'), list_backups: [] });
    await show();
    await act(async () => void fireEvent.click(await screen.findByLabelText('Dismiss recovery dialog')));
    expect(text('State Recovery')).toBeNull();
  });

  it('offers recovery for an unreadable state file, and loads it after a restore', async () => {
    backend({ get_state: fail('expected value at line 1'), list_backups: [{ filename: 'b.json', timestamp: '1', sizeBytes: 1 }], read_backup_content: '{"schemaVersion":1,"activeWork":{}}' });
    await show();
    await screen.findByText('b.json');
    backend({ get_state: { schemaVersion: 1, activeWork: {} } });
    await act(async () => void fireEvent.click(button('Restore')));
    await waitFor(() => expect(text('b.json')).toBeNull());
  });

  it('a project without state shows no work of the previous one', async () => {
    backend({
      get_state: ({ tikiPath }: { tikiPath: string }) =>
        tikiPath === '/p1/.tiki' ? { schemaVersion: 1, activeWork: { 'issue:1': { type: 'issue', issue: { number: 1 }, status: 'executing', createdAt: '' } } } : null,
    });
    await show();
    expect(Object.keys(useTikiStateStore.getState().activeWork)).toEqual(['issue:1']);
    await act(async () => useProjectsStore.getState().setActiveProject('p2'));
    expect(useTikiStateStore.getState().activeWork).toEqual({});
    expect(text(/No \.tiki directory found/)).not.toBeNull();
  });

  describe('detail panel', () => {
    it('an armed "Confirm Close" does not carry over to the next issue', async () => {
      await show();
      await select(1);
      fireEvent.click(button(/Close Issue/));
      expect(text('Confirm Close')).not.toBeNull();
      await select(2);
      expect(text('Confirm Close')).toBeNull();
    }, 20_000);

    it('a half-written comment stays with its issue', async () => {
      await show();
      await select(1);
      const box = () => screen.getByPlaceholderText<HTMLTextAreaElement>(/Write a comment/);
      fireEvent.change(box(), { target: { value: 'for issue 1' } });
      await select(2);
      expect(box().value).toBe('');
    });

    it('an open plan editor is not saved into another issue', async () => {
      backend({ get_plan: { phases: [{ number: 1, title: 'One', status: 'pending' }], successCriteria: [] } });
      await show();
      await select(1);
      fireEvent.click(await screen.findByText('Edit Plan'));
      await select(2);
      expect(text(/Plan Editor/)).toBeNull();
    });

    it('fetches an issue that is not in the list, and never shows the previous one for it', async () => {
      const slow = deferred<unknown>();
      backend({ fetch_github_issue_by_number: ({ number }: { number: number }) => (number === 8 ? issue(8) : number === 9 ? slow.promise : fail('gone')()) });
      await show();
      await select(8);
      await select(9, null);
      await act(async () => slow.resolve(issue(9)));
      expect(title()).toBe('Issue 9');
      await select(10, null); // the fetch fails: still not issue 9
    });

    it('an answer that arrives after another issue was picked is ignored', async () => {
      const slow = deferred<unknown>();
      backend({ fetch_github_issue_by_number: () => slow.promise });
      await show();
      await select(9, null);
      await select(1);
      await act(async () => slow.resolve(issue(9)));
      expect(title()).toBe('Issue 1');
    });

    it('shows releases of both kinds', async () => {
      backend({
        fetch_github_releases: [{ tagName: 'v1.0', name: 'First', body: 'gh notes', publishedAt: '2026-01-01T00:00:00Z', isPrerelease: false, isDraft: false, url: 'u' }],
        load_tiki_releases: [{ version: 'v2.0', name: 'Second', status: 'active', issues: [], createdAt: '2026-01-01T00:00:00Z' }],
      });
      await show();
      await act(async () => useDetailStore.getState().setSelectedRelease('v1.0'));
      await waitFor(() => expect(detail().textContent).toContain('First'));
      await act(async () => useDetailStore.getState().setSelectedTikiRelease('v2.0'));
      await waitFor(() => expect(detail().textContent).toContain('v2.0'));
    });

    it('a pull request that left the list shows the hint', async () => {
      await show();
      await act(async () => useDetailStore.getState().setSelectedPr(99));
      expect(title()).toBeNull();
    });

    it('shows pull requests and research, else a hint', async () => {
      backend({ read_research_doc: 'Research body' });
      await show();
      await act(async () => useDetailStore.getState().setSelectedPr(4));
      await waitFor(() => expect(title()).toBe('PR 4'));
      await act(async () => useDetailStore.getState().setSelectedResearchDoc('a.md'));
      await screen.findByText('Research body');
      await act(async () => useDetailStore.getState().clearSelection());
      expect(detail().textContent).not.toContain('Research body');
    });
  });
});
