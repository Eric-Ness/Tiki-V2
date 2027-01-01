import { beforeEach, describe, expect, it, vi } from 'vitest';

// zustand's persist middleware only attaches when window.localStorage exists, so give
// the node environment one before the stores are imported.
const storage = vi.hoisted(() => {
  const map = new Map<string, string>();
  const ls = {
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => void map.set(k, v),
    removeItem: (k: string) => void map.delete(k),
  };
  vi.stubGlobal('window', { localStorage: ls });
  return map;
});

import { useProjectsStore } from '../projectsStore';
import {
  terminalActionsRegistry,
  terminalFocusRegistry,
  useTerminalStore,
  type TerminalTab,
} from '../terminalStore';
import { getTerminalIds, type SplitNode } from '../splitTree';

const store = () => useTerminalStore.getState();
const tabs = (p = 'p1'): TerminalTab[] => store().tabsByProject[p] ?? [];
const active = (p = 'p1') => store().activeTabByProject[p];
const ids = (tab: TerminalTab) => getTerminalIds(tab.splitRoot);

beforeEach(() => {
  storage.clear();
  useProjectsStore.setState({
    projects: [{ id: 'p1', name: 'One', path: 'C:/one', addedAt: '' }],
    activeProjectId: 'p1',
  });
  useTerminalStore.setState({ tabsByProject: {}, activeTabByProject: {}, terminalByWorkIdByProject: {} });
});

describe('tabs', () => {
  it('addTab opens in the project folder and becomes active', () => {
    const id = store().addTab();
    expect(tabs()).toHaveLength(1);
    expect(tabs()[0]).toMatchObject({ id, cwd: 'C:/one', status: 'starting' });
    expect(ids(tabs()[0])).toEqual([tabs()[0].activeTerminalId]);
    expect(active()).toBe(id);
  });

  it('addTabInBackground keeps focus; viewing the tab clears its background flag', () => {
    const first = store().addTab();
    const bg = store().addTabInBackground();
    expect(active()).toBe(first);
    expect(tabs()[1].backgroundMode).toBe(true);
    store().setActiveTab(bg);
    expect(active()).toBe(bg);
    expect(tabs()[1].backgroundMode).toBe(false);
  });

  it('keeps each project to its own tabs, and "default" without a project', () => {
    store().addTab();
    useProjectsStore.setState({ activeProjectId: 'p2' });
    store().addTab();
    useProjectsStore.setState({ activeProjectId: null });
    store().addTab();
    expect([tabs('p1').length, tabs('p2').length, tabs('default').length]).toEqual([1, 1, 1]);
  });

  it('removing the active tab selects the one before it; the first falls forward', () => {
    const [a, b, c] = [store().addTab(), store().addTab(), store().addTab()];
    store().removeTab(c);
    expect(active()).toBe(b);
    store().setActiveTab(a);
    store().removeTab(a);
    expect(active()).toBe(b);
  });

  it('removing an inactive tab leaves the selection alone', () => {
    const a = store().addTab();
    const b = store().addTab();
    store().removeTab(a);
    expect(active()).toBe(b);
  });

  it('removing the last tab replaces it with a fresh one', () => {
    const only = store().addTab();
    store().removeTab(only);
    expect(tabs()).toHaveLength(1);
    expect(tabs()[0].id).not.toBe(only);
    expect(active()).toBe(tabs()[0].id);
  });

  it('an active tab id that no longer exists falls back to the first tab', () => {
    const a = store().addTab();
    store().addTab();
    useTerminalStore.setState({ activeTabByProject: { p1: 'gone' } });
    store().removeTab('gone');
    expect(active()).toBe(a);
  });

  it('works in a project that has no tabs yet', () => {
    const clear = () => useTerminalStore.setState({ tabsByProject: {}, activeTabByProject: {} });
    for (const act of [
      () => store().setActiveTab('x'),
      () => store().setActiveTerminal('x', 't'),
      () => store().updateTabTitle('x', 'title'),
      () => store().updateTabCwd('x', 'C:/'),
      () => store().updateTabStatus('x', 'busy'),
      () => store().splitTerminal('x', 't', 'vertical'),
      () => store().closeSplit('x', 't'),
      () => store().updateSplitSizes('x', 't', [1, 99]),
    ]) {
      clear();
      act();
      expect(tabs()).toEqual([]);
    }
    clear();
    store().addTabInBackground();
    expect(tabs()).toHaveLength(1);
    clear();
    store().removeTab('x');
    expect(active()).toBe(tabs()[0].id);
  });

  it('status, title and cwd updates touch only the named tab', () => {
    const a = store().addTab();
    store().addTab();
    const other = tabs()[1];
    store().updateTabStatus(a, 'busy');
    store().updateTabTitle(a, 'build');
    store().updateTabCwd(a, 'C:/else');
    expect(tabs()[0]).toMatchObject({ status: 'busy', title: 'build', cwd: 'C:/else' });
    expect(tabs()[1]).toEqual(other);
  });
});

describe('splits', () => {
  it('splitting focuses the new terminal and keeps the old one', () => {
    const tab = store().addTab();
    const old = tabs()[0].activeTerminalId;
    store().splitTerminal(tab, old, 'vertical');
    const [first, second] = ids(tabs()[0]);
    expect(first).toBe(old);
    expect(tabs()[0].activeTerminalId).toBe(second);
    expect(tabs()[0].splitRoot).toMatchObject({ type: 'split', direction: 'vertical', sizes: [50, 50] });
  });

  it('splitting a terminal the tab does not hold changes nothing', () => {
    const tab = store().addTab();
    const before = store().tabsByProject;
    store().splitTerminal(tab, 'elsewhere', 'vertical');
    expect(store().tabsByProject).toBe(before);
  });

  it('pane changes leave the other tabs alone', () => {
    store().addTab();
    const other = tabs()[0];
    const tab = store().addTab();
    const a = tabs()[1].activeTerminalId;
    store().splitTerminal(tab, a, 'vertical');
    store().setActiveTerminal(tab, a);
    store().updateSplitSizes(tab, (tabs()[1].splitRoot as SplitNode).id, [30, 70]);
    expect((tabs()[1].splitRoot as SplitNode).sizes).toEqual([30, 70]);
    store().closeSplit(tab, ids(tabs()[1])[1]);
    store().closeSplit(tab, a);
    expect(ids(tabs()[1])).not.toContain(a);
    expect(tabs()[0]).toBe(other);
  });

  it('closing the active split moves focus to a terminal that still exists', () => {
    const tab = store().addTab();
    const keep = tabs()[0].activeTerminalId;
    store().splitTerminal(tab, keep, 'horizontal');
    store().closeSplit(tab, tabs()[0].activeTerminalId);
    expect(ids(tabs()[0])).toEqual([keep]);
    expect(tabs()[0].activeTerminalId).toBe(keep);
  });

  it('closing a terminal in a NESTED split removes it', () => {
    const tab = store().addTab();
    const a = tabs()[0].activeTerminalId;
    store().splitTerminal(tab, a, 'horizontal');
    const b = tabs()[0].activeTerminalId;
    store().splitTerminal(tab, b, 'vertical');
    const c = tabs()[0].activeTerminalId;
    expect(ids(tabs()[0])).toEqual([a, b, c]);
    store().closeSplit(tab, c);
    expect(ids(tabs()[0])).toEqual([a, b]);
    expect(tabs()[0].activeTerminalId).toBe(a);
  });

  it('closing the only terminal of a tab starts a fresh one', () => {
    const tab = store().addTab();
    const old = tabs()[0].activeTerminalId;
    store().closeSplit(tab, old);
    expect(ids(tabs()[0])).toEqual([tabs()[0].activeTerminalId]);
    expect(tabs()[0].activeTerminalId).not.toBe(old);
  });

  it('updateSplitSizes resizes only the named split, also when nested', () => {
    const tab = store().addTab();
    store().splitTerminal(tab, tabs()[0].activeTerminalId, 'horizontal');
    store().splitTerminal(tab, tabs()[0].activeTerminalId, 'vertical');
    const inner = (tabs()[0].splitRoot as SplitNode).children[1] as SplitNode;
    store().updateSplitSizes(tab, inner.id, [20, 80]);
    const root = tabs()[0].splitRoot as SplitNode;
    expect(root.sizes).toEqual([50, 50]);
    expect((root.children[1] as SplitNode).sizes).toEqual([20, 80]);
  });

  it('split calls for an unknown tab change nothing', () => {
    store().addTab();
    const before = store().tabsByProject;
    store().splitTerminal('nope', 'x', 'vertical');
    store().closeSplit('nope', 'x');
    store().updateSplitSizes('nope', 'x', [1, 99]);
    expect(store().tabsByProject).toBe(before);
  });

  it('setActiveTerminal selects a pane', () => {
    const tab = store().addTab();
    const a = tabs()[0].activeTerminalId;
    store().splitTerminal(tab, a, 'horizontal');
    store().setActiveTerminal(tab, a);
    expect(tabs()[0].activeTerminalId).toBe(a);
  });
});

describe('per-terminal records', () => {
  it('setLastCommand finds the terminal in any project', () => {
    store().addTab();
    const term = tabs()[0].activeTerminalId;
    useProjectsStore.setState({ activeProjectId: 'p2' });
    store().setLastCommand(term, 'claude --resume');
    expect(tabs('p1')[0].splitRoot).toMatchObject({ lastCommand: 'claude --resume' });
    const before = store().tabsByProject;
    store().setLastCommand('unknown', 'claude');
    expect(store().tabsByProject).toBe(before);
  });

  it('setLastCommand reaches into splits; an unknown terminal leaves split tabs untouched', () => {
    const tab = store().addTab();
    const a = tabs()[0].activeTerminalId;
    store().splitTerminal(tab, a, 'vertical');
    store().setLastCommand(a, 'claude');
    expect((tabs()[0].splitRoot as SplitNode).children[0]).toEqual({ type: 'terminal', terminalId: a, lastCommand: 'claude' });
    const before = store().tabsByProject;
    store().setLastCommand('unknown', 'claude');
    expect(store().tabsByProject).toBe(before);
  });

  it('cleanupProject drops every trace of one project', () => {
    store().addTab();
    store().associateWorkTerminal(42, 'term');
    useProjectsStore.setState({ activeProjectId: 'p2' });
    store().addTab();
    store().cleanupProject('p1');
    expect(Object.keys(store().tabsByProject)).toEqual(['p2']);
    expect(Object.keys(store().activeTabByProject)).toEqual(['p2']);
    expect(store().terminalByWorkIdByProject).toEqual({});
  });

  it('the focus and action registries call the registered function until it is removed', () => {
    const focus = vi.fn();
    const clear = vi.fn();
    terminalFocusRegistry.register('t', focus);
    terminalActionsRegistry.register('t', { clear });
    terminalFocusRegistry.focus('t');
    terminalActionsRegistry.clear('t');
    terminalFocusRegistry.unregister('t');
    terminalActionsRegistry.unregister('t');
    terminalFocusRegistry.focus('t');
    terminalActionsRegistry.clear('t');
    expect(focus).toHaveBeenCalledTimes(1);
    expect(clear).toHaveBeenCalledTimes(1);
  });
});

describe('persistence', () => {
  it('saves tabs with new terminal ids (PTYs die with the app) and no work associations', () => {
    const tab = store().addTab();
    store().splitTerminal(tab, tabs()[0].activeTerminalId, 'horizontal');
    store().updateTabStatus(tab, 'busy');
    store().associateWorkTerminal(1, tabs()[0].activeTerminalId);
    const live = ids(tabs()[0]);
    const saved = JSON.parse(storage.get('tiki-terminals')!).state;
    const savedTab: TerminalTab = saved.tabsByProject.p1[0];
    expect(savedTab.status).toBe('starting');
    expect(ids(savedTab)).toHaveLength(2);
    expect(ids(savedTab).some((id) => live.includes(id))).toBe(false);
    expect(ids(savedTab)).toContain(savedTab.activeTerminalId);
    expect(saved.terminalByWorkIdByProject).toBeUndefined();
  });

  it('migrates the flat v1 shape into the active project', async () => {
    storage.set(
      'tiki-terminals',
      JSON.stringify({
        version: 1,
        state: { tabs: [{ id: 't1', title: 'Old', status: 'ready', activeTerminalId: 'term-1' }], activeTabId: 't1' },
      }),
    );
    await useTerminalStore.persist.rehydrate();
    expect(active()).toBe('t1');
    expect(tabs()[0]).toMatchObject({ title: 'Old', activeTerminalId: 'term-1' });
    expect(ids(tabs()[0])).toEqual(['term-1']);
  });
});

describe('migration of damaged or foreign data', () => {
  const load = async (version: number, state: unknown) => {
    storage.set('tiki-terminals', JSON.stringify({ version, state }));
    await useTerminalStore.persist.rehydrate();
  };

  it('v1 tabs without an active terminal focus one that is in their tree', async () => {
    useProjectsStore.setState({ activeProjectId: null });
    await load(1, {
      tabs: [
        { id: 'a', title: 'A' },
        { id: 'b', title: 'B', splitRoot: { type: 'terminal', terminalId: 'term-b' } },
      ],
    });
    const [a, b] = tabs('default');
    expect(ids(a)).toEqual([a.activeTerminalId]);
    expect(a.activeTerminalId).toBeTruthy();
    expect(b.activeTerminalId).toBe('term-b');
    expect(active('default')).toBeNull();
  });

  it('v1 state without tabs gives an empty project', async () => {
    await load(0, {});
    expect(store().tabsByProject).toEqual({ p1: [] });
  });

  it('state from a newer version is taken as it is', async () => {
    await load(99, { tabsByProject: { p9: [] }, activeTabByProject: { p9: 'x' } });
    expect(store().tabsByProject).toEqual({ p9: [] });
    expect(active('p9')).toBe('x');
  });
});
