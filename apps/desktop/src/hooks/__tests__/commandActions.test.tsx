import { beforeEach, describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';

const invoke = vi.hoisted(() => vi.fn());
vi.mock('@tauri-apps/api/core', () => ({ invoke }));

import {
  useDetailStore, useIssuesStore, useLayoutStore, useProjectsStore, useReleaseDialogStore, useTerminalStore,
  type CommandAction,
} from '../../stores';
import { terminalFocusRegistry } from '../../stores/terminalStore';
import { useCommandActions } from '../useCommandActions';

/**
 * Server rendering reads a zustand store's INITIAL state, so seed both that
 * and the live state the actions use when they run.
 */
function seed<T extends object>(store: { setState: (s: Partial<T>) => void; getInitialState: () => T }, state: Partial<T>) {
  store.setState(state);
  Object.assign(store.getInitialState(), state);
}

function actions(options?: Parameters<typeof useCommandActions>[0]): CommandAction[] {
  const capture = vi.fn<(list: CommandAction[]) => void>();
  function Probe() {
    capture(useCommandActions(options));
    return null;
  }
  renderToStaticMarkup(<Probe />);
  return capture.mock.calls[0][0];
}
const run = (id: string) => actions().find((a) => a.id === id)!.execute();

beforeEach(() => {
  invoke.mockReset().mockResolvedValue(undefined);
  seed(useProjectsStore, {
    projects: [
      { id: 'p1', name: 'One', path: 'C:/one', addedAt: '' },
      { id: 'p2', name: 'Two', path: 'C:/two', addedAt: '' },
    ],
    activeProjectId: 'p1',
  });
  seed(useIssuesStore, {
    issues: [{ number: 7, title: 'Fix sync', state: 'OPEN', labels: [{ id: 'l', name: 'bug', color: '0' }], url: '', createdAt: '', updatedAt: '' }],
    showCreateForm: false,
  });
  seed(useDetailStore, { selectionByProject: {} });
  seed(useLayoutStore, { activeView: 'kanban' });
  useTerminalStore.setState({ tabsByProject: {}, activeTabByProject: {}, terminalByWorkIdByProject: {} });
});

describe('useCommandActions', () => {
  it('lists projects, issues and commands with unique ids', () => {
    const list = actions();
    expect(new Set(list.map((a) => a.id)).size).toBe(list.length);
    expect(list.find((a) => a.id === 'project:p2')).toMatchObject({ title: 'Switch to Two', subtitle: 'C:/two' });
    expect(list.find((a) => a.id === 'issue:7')).toMatchObject({ title: 'Open Issue #7: Fix sync', subtitle: 'bug' });
    expect(list.some((a) => a.id === 'nav:shortcuts')).toBe(false);
    expect(actions({ onOpenShortcuts: () => {} }).some((a) => a.id === 'nav:shortcuts')).toBe(true);
  });

  it('navigation, project, issue and create actions do what they say', () => {
    run('nav:settings');
    expect(useLayoutStore.getState().activeView).toBe('settings');
    run('nav:kanban');
    expect(useLayoutStore.getState().activeView).toBe('kanban');
    run('issue:7');
    expect(useDetailStore.getState().selectionByProject.p1.selectedIssue).toBe(7);
    run('issue:create');
    expect(useIssuesStore.getState().showCreateForm).toBe(true);
    run('release:create');
    expect(useReleaseDialogStore.getState().isOpen).toBe(true);
    run('project:p2');
    expect(useProjectsStore.getState().activeProjectId).toBe('p2');
  });

  it('offers "current issue" commands only with an issue selected', () => {
    expect(actions().some((a) => a.id.endsWith(':current'))).toBe(false);
    seed(useDetailStore, {
      selectionByProject: {
        p1: { selectedIssue: 7, selectedRelease: null, selectedTikiRelease: null, selectedPr: null, selectedResearchDoc: null },
      },
    });
    expect(actions().filter((a) => a.id.endsWith(':current'))).toHaveLength(5);
  });

  it('a command on the current issue is typed into the active terminal and remembered for it', async () => {
    seed(useDetailStore, {
      selectionByProject: {
        p1: { selectedIssue: 7, selectedRelease: null, selectedTikiRelease: null, selectedPr: null, selectedResearchDoc: null },
      },
    });
    useTerminalStore.getState().addTab();
    const terminal = useTerminalStore.getState().tabsByProject.p1[0].activeTerminalId;
    const focus = vi.fn();
    terminalFocusRegistry.register(terminal, focus);
    run('cmd:tiki-plan:current');
    await vi.waitFor(() => expect(useTerminalStore.getState().terminalByWorkIdByProject.p1).toEqual({ '7': terminal }));
    expect(invoke).toHaveBeenCalledWith('write_terminal', { id: terminal, data: '/tiki:plan 7\n' });
    expect(useLayoutStore.getState().activeView).toBe('terminal');
    expect(focus).toHaveBeenCalledOnce();
  });

  it('records nothing when the write fails, and writes nothing without a terminal', async () => {
    run('cmd:tiki-get');
    expect(invoke).not.toHaveBeenCalled();
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    seed(useDetailStore, {
      selectionByProject: {
        p1: { selectedIssue: 7, selectedRelease: null, selectedTikiRelease: null, selectedPr: null, selectedResearchDoc: null },
      },
    });
    useTerminalStore.getState().addTab();
    invoke.mockRejectedValue(new Error('no pty'));
    run('cmd:tiki-plan:current');
    await vi.waitFor(() => expect(error).toHaveBeenCalled());
    expect(useTerminalStore.getState().terminalByWorkIdByProject).toEqual({});
  });
});
