// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, renderHook, screen } from '@testing-library/react';
import type { SearchAddon } from '@xterm/addon-search';
import type { GroupProps } from 'react-resizable-panels';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@tauri-apps/api/core', async () => ({ invoke: (await import('./dom')).invoke }));

const listeners: Record<string, (e: { payload: unknown }) => void> = {};
vi.mock('@tauri-apps/api/event', () => ({
  listen: vi.fn(async (name: string, cb: (e: { payload: unknown }) => void) => ((listeners[name] = cb), () => {})),
}));

class FakeXTerm {
  static all: FakeXTerm[] = [];
  options: Record<string, unknown>;
  rows = 24;
  cols = 80;
  selection = '';
  buffer = { active: { viewportY: 0, baseY: 0 } };
  key!: (e: Partial<KeyboardEvent>) => boolean;
  data!: (d: string) => void;
  resized!: (s: { rows: number; cols: number }) => void;
  written: string[] = [];
  open = vi.fn();
  loadAddon = vi.fn();
  focus = vi.fn();
  clear = vi.fn();
  paste = vi.fn();
  dispose = vi.fn();
  refresh = vi.fn();
  scrollToBottom = vi.fn();
  constructor(options: Record<string, unknown>) {
    this.options = options;
    FakeXTerm.all.push(this);
  }
  getSelection = () => this.selection;
  write = (d: string, done?: () => void) => (this.written.push(d), done?.());
  writeln = (d: string) => void this.written.push(d);
  attachCustomKeyEventHandler = (f: FakeXTerm['key']) => void (this.key = f);
  onData = (f: FakeXTerm['data']) => void (this.data = f);
  onResize = (f: FakeXTerm['resized']) => void (this.resized = f);
}
const search = { findNext: vi.fn(() => true), findPrevious: vi.fn(() => true) };
const fit = vi.fn();
vi.mock('@xterm/xterm', () => ({ Terminal: class { constructor(o: Record<string, unknown>) { return new FakeXTerm(o); } } }));
vi.mock('@xterm/addon-fit', () => ({ FitAddon: class { fit = fit; } }));
vi.mock('@xterm/addon-web-links', () => ({ WebLinksAddon: class {} }));
vi.mock('@xterm/addon-search', () => ({ SearchAddon: class { constructor() { return search; } } }));

let onLayoutChange!: (layout: Record<string, number>) => void;
vi.mock('react-resizable-panels', async (original) => {
  const real = await original<typeof import('react-resizable-panels')>();
  return { ...real, Group: (p: GroupProps) => ((onLayoutChange = p.onLayoutChange as never), (<real.Group {...p} />)) };
});

import { backend, calls, deferred, fail, openTerminal, setProjects } from './dom';
import { ResumeBanner } from '../terminal/ResumeBanner';
import { Terminal } from '../terminal/Terminal';
import { TerminalPane } from '../terminal';
import { TerminalSearch } from '../terminal/TerminalSearch';
import { useProjectsStore, useSettingsStore, useTerminalStore, type SplitTreeNode } from '../../stores';
import { findLeafByTerminalId } from '../../stores/splitTree';
import { terminalActionsRegistry, terminalFocusRegistry } from '../../stores/terminalStore';

const settle = (ms = 50) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));
const tabs = (p = 'p1') => useTerminalStore.getState().tabsByProject[p] ?? [];
const active = () => useTerminalStore.getState().activeTabByProject.p1;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'requestAnimationFrame', 'cancelAnimationFrame'] });
  FakeXTerm.all = [];
  vi.clearAllMocks();
  setProjects();
  useTerminalStore.setState({ tabsByProject: {}, activeTabByProject: {}, terminalByWorkIdByProject: {} });
  useSettingsStore.getState().resetTerminal();
  useSettingsStore.getState().resetAppearance();
  // A laid-out container: size, and an observer that reports it at once.
  for (const p of ['offsetWidth', 'offsetHeight'] as const) Object.defineProperty(HTMLElement.prototype, p, { configurable: true, value: 100 });
  vi.stubGlobal('ResizeObserver', class {
    cb: (entries: unknown[], o: unknown) => void;
    constructor(cb: (entries: unknown[], o: unknown) => void) { this.cb = cb; }
    observe(el: Element) { if (el.classList.contains('terminal-content')) this.cb([], this); }
    unobserve() {}
    disconnect() {}
  });
});

describe('Terminal', () => {
  const show = async (props = {}) => {
    const onStatusChange = vi.fn();
    const view = render(<Terminal terminalId="term-1" cwd="/p1" onStatusChange={onStatusChange} {...props} />);
    await settle();
    return { ...view, onStatusChange, xterm: FakeXTerm.all[0] };
  };
  const press = (xterm: FakeXTerm, key: string, mods: Partial<KeyboardEvent> = {}) => {
    let passed = true;
    act(() => void (passed = xterm.key({ type: 'keydown', key, ctrlKey: true, shiftKey: false, ...mods })));
    return passed;
  };

  it('starts a shell in the project folder, sized to the window', async () => {
    useSettingsStore.getState().updateTerminal({ defaultShell: 'bash', fontSize: 15 });
    const { xterm, onStatusChange } = await show();
    expect(calls('create_terminal')).toEqual([{ id: 'term-1', shell: 'bash', cwd: '/p1' }]);
    expect(calls('resize_terminal')).toEqual([{ id: 'term-1', rows: 24, cols: 80 }]);
    expect(xterm.options.fontSize).toBe(15);
    expect(onStatusChange).toHaveBeenLastCalledWith('ready');
    expect(fit).toHaveBeenCalled();
    expect(screen.queryByText('Connecting...')).toBeNull();
    act(() => xterm.resized({ rows: 30, cols: 90 }));
    expect(calls('resize_terminal')[1]).toEqual({ id: 'term-1', rows: 30, cols: 90 });
  });

  it('shows output for its own id, going busy then idle, and reports the exit', async () => {
    const { xterm, onStatusChange } = await show();
    act(() => listeners['terminal-output']({ payload: { id: 'other', data: 'no' } }));
    act(() => listeners['terminal-output']({ payload: { id: 'term-1', data: 'hi' } }));
    expect(xterm.written).toEqual(['hi']);
    expect(onStatusChange).toHaveBeenLastCalledWith('busy');
    await settle(500);
    expect(onStatusChange).toHaveBeenLastCalledWith('idle');
    act(() => listeners['terminal-exit']({ payload: { id: 'term-1', exitCode: 3 } }));
    expect(screen.queryByText('Connecting...')).toBeNull();
    expect(xterm.written.join('')).toContain('[Process exited with code 3]');
    expect(onStatusChange).toHaveBeenLastCalledWith('exited');
  });

  it('does not scroll down while the user reads earlier output', async () => {
    const { xterm } = await show();
    xterm.scrollToBottom.mockClear();
    xterm.buffer.active = { viewportY: 5, baseY: 50 };
    act(() => listeners['terminal-output']({ payload: { id: 'term-1', data: 'x' } }));
    expect(xterm.scrollToBottom).not.toHaveBeenCalled();
    xterm.buffer.active = { viewportY: 50, baseY: 50 };
    act(() => listeners['terminal-output']({ payload: { id: 'term-1', data: 'y' } }));
    expect(xterm.scrollToBottom).toHaveBeenCalledOnce();
  });

  it('Ctrl+C copies a selection, else reaches the shell; Ctrl+V pastes once', async () => {
    const { xterm, container } = await show();
    expect(press(xterm, 'c')).toBe(true);
    xterm.selection = 'picked';
    expect(press(xterm, 'c')).toBe(false);
    expect(press(xterm, 'C', { shiftKey: true })).toBe(false);
    expect(vi.mocked(navigator.clipboard.writeText).mock.calls).toEqual([['picked'], ['picked']]);
    vi.mocked(navigator.clipboard.readText).mockResolvedValue('clip');
    expect(press(xterm, 'v')).toBe(false);
    await settle();
    expect(xterm.paste.mock.calls).toEqual([['clip']]);
    // The browser's own paste event is blocked, or the text would arrive twice.
    expect(fireEvent.paste(container.querySelector('.terminal-content')!)).toBe(false);
  });

  it('zooms within limits, clears, and leaves other keys to the shell', async () => {
    const { xterm } = await show();
    const start = xterm.options.fontSize as number;
    press(xterm, '=');
    expect(xterm.options.fontSize).toBe(start + 1);
    for (let i = 0; i < 40; i++) press(xterm, '-');
    expect(xterm.options.fontSize).toBe(8);
    for (let i = 0; i < 40; i++) press(xterm, '+');
    expect(xterm.options.fontSize).toBe(32);
    press(xterm, '0');
    expect(xterm.options.fontSize).toBe(start);
    press(xterm, 'K', { shiftKey: true });
    expect(xterm.clear).toHaveBeenCalledOnce();
    expect(press(xterm, 'z')).toBe(true);
  });

  it('Ctrl+F opens search, F3 repeats it, Escape gives the focus back', async () => {
    const { xterm } = await show();
    expect(press(xterm, 'F3', { ctrlKey: false })).toBe(true);
    press(xterm, 'f');
    const box = screen.getByLabelText('Search terminal buffer');
    fireEvent.change(box, { target: { value: 'err' } });
    await settle(150);
    search.findNext.mockClear();
    press(xterm, 'F3', { ctrlKey: false });
    press(xterm, 'F3', { ctrlKey: false, shiftKey: true });
    expect(search.findNext).toHaveBeenCalledWith('err', { caseSensitive: false });
    expect(search.findPrevious).toHaveBeenCalledWith('err', { caseSensitive: false });
    fireEvent.keyDown(box, { key: 'Escape' });
    expect(screen.queryByLabelText('Search terminal buffer')).toBeNull();
    expect(xterm.focus).toHaveBeenCalled();
  });

  it('sends keystrokes on, and remembers only `claude` commands', async () => {
    openTerminal();
    const { xterm } = await show();
    const last = () => (tabs()[0].splitRoot as { lastCommand?: string }).lastCommand;
    act(() => xterm.data('secret\r'));
    expect(last()).toBeUndefined();
    act(() => xterm.data('x\x03claudee\x7f --resume\r'));
    expect(last()).toBe('claude --resume');
    expect(calls('write_terminal')).toHaveLength(2);
  });

  it('offers to resume the last Claude conversation', async () => {
    openTerminal();
    useTerminalStore.getState().setLastCommand('term-1', 'claude');
    const { unmount } = await show();
    fireEvent.click(screen.getByText('Resume Conversation'));
    await settle(500);
    expect(calls('write_terminal')).toEqual([{ id: 'term-1', data: 'claude --continue\r' }]);
    unmount();
    await show();
    fireEvent.click(screen.getByText('Fresh Terminal'));
    expect((tabs()[0].splitRoot as { lastCommand?: string }).lastCommand).toBe('');
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('follows the theme, including the system one', async () => {
    const { xterm } = await show();
    const background = () => (xterm.options.theme as { background: string }).background;
    act(() => useSettingsStore.getState().updateAppearance({ theme: 'light' }));
    expect(background()).toBe('#ffffff');
    let changed!: (e: { matches: boolean }) => void;
    window.matchMedia = vi.fn(() => ({ matches: false, addEventListener: (_: string, f: typeof changed) => (changed = f), removeEventListener() {} })) as never;
    act(() => useSettingsStore.getState().updateAppearance({ theme: 'system' }));
    act(() => changed({ matches: true }));
    expect(background()).toBe('#1e1e1e');
  });

  it('registers focus and clear, and closes the shell when removed', async () => {
    const { xterm, unmount } = await show();
    terminalFocusRegistry.focus('term-1');
    terminalActionsRegistry.clear('term-1');
    expect(xterm.focus).toHaveBeenCalledOnce();
    expect(xterm.clear).toHaveBeenCalledOnce();
    unmount();
    expect(xterm.dispose).toHaveBeenCalled();
    expect(calls('destroy_terminal')[0]).toEqual({ id: 'term-1' });
  });

  it('says so, and is never ready, when the shell cannot start', async () => {
    backend({ create_terminal: fail('no shell') });
    const { onStatusChange } = await show({ cwd: undefined });
    expect(calls('create_terminal')).toEqual([{ id: 'term-1', shell: null, cwd: null }]);
    expect(screen.queryByText('The shell could not start')).not.toBeNull();
    expect(screen.queryByText('Connecting...')).toBeNull();
    expect(onStatusChange).not.toHaveBeenCalled();
    expect(calls('resize_terminal')).toEqual([]);
  });

  it('starts no shell when it is closed at once', async () => {
    const mount = () => render(<Terminal terminalId="term-1" />);
    mount().unmount();
    await settle();
    const afterOneFrame = mount();
    await settle(17);
    afterOneFrame.unmount();
    await settle();
    expect(FakeXTerm.all).toEqual([]);
    expect(calls('create_terminal')).toEqual([]);
    expect(calls('destroy_terminal')).toEqual([]);
  });

  it('starts no shell when it is closed before the event listeners are ready', async () => {
    vi.resetModules();
    const shared = { ...listeners };
    const ready = deferred<() => void>();
    const { listen } = await import('@tauri-apps/api/event');
    vi.mocked(listen).mockReturnValueOnce(ready.promise);
    const { useTerminal } = await import('../terminal/useTerminal');
    const { result, unmount } = renderHook(() => useTerminal({ id: 'term-9', onOutput() {}, onExit() {} }));
    const started = result.current.createTerminal();
    unmount();
    ready.resolve(() => {});
    expect(await started).toBe(false);
    Object.assign(listeners, shared);
    expect(calls('create_terminal')).toEqual([]);
  });

  it('a shell that comes up after the terminal was closed is not reported as ready', async () => {
    const slow = deferred<null>();
    backend({ create_terminal: () => slow.promise, destroy_terminal: fail('not found') });
    const { unmount, onStatusChange } = await show();
    unmount();
    await act(async () => slow.resolve(null));
    expect(onStatusChange).not.toHaveBeenCalled();
    expect(calls('resize_terminal')).toEqual([]);
    expect(calls('destroy_terminal')).toEqual([{ id: 'term-1' }]);
  });

  describe('layout', () => {
    let resized!: () => void;
    const size = (px: number) => {
      for (const p of ['offsetWidth', 'offsetHeight'] as const) Object.defineProperty(HTMLElement.prototype, p, { configurable: true, value: px });
    };
    beforeEach(() => {
      vi.stubGlobal('ResizeObserver', class {
        constructor(cb: () => void) { resized = cb; }
        observe() {}
        unobserve() {}
        disconnect() {}
      });
    });

    it('waits until it has a size, also when it is hidden again before it started', async () => {
      size(0);
      await show();
      act(() => resized());
      await settle();
      expect(FakeXTerm.all).toEqual([]);
      size(100);
      act(() => resized());
      size(0);
      await settle();
      expect(FakeXTerm.all).toEqual([]);
      size(100);
      act(() => resized());
      await settle();
      expect(FakeXTerm.all).toHaveLength(1);
      expect(calls('create_terminal')).toHaveLength(1);
    });

    it('fits once per frame, and not while hidden or after it is closed', async () => {
      await show();
      act(() => resized());
      await settle();
      fit.mockClear();
      resized();
      resized();
      await settle(20);
      expect(fit).toHaveBeenCalledOnce();
      resized();
      size(0);
      await settle(20);
      expect(fit).toHaveBeenCalledOnce();
      size(100);
      resized();
      cleanup();
      await settle(20);
      expect(fit).toHaveBeenCalledOnce();
    });

    it('does not fit when it is closed right after it opened', async () => {
      await show();
      act(() => resized());
      await settle(32);
      expect(FakeXTerm.all).toHaveLength(1);
      cleanup();
      await settle();
      expect(fit).not.toHaveBeenCalled();
    });
  });

  it('a blocked clipboard changes nothing', async () => {
    const { xterm } = await show();
    expect(press(xterm, 'C', { shiftKey: true })).toBe(false);
    expect(navigator.clipboard.writeText).not.toHaveBeenCalled();
    vi.mocked(navigator.clipboard.writeText).mockRejectedValue('denied');
    xterm.selection = 'picked';
    expect(press(xterm, 'c')).toBe(false);
    expect(press(xterm, 'v')).toBe(false); // empty clipboard
    vi.mocked(navigator.clipboard.readText).mockRejectedValue('denied');
    expect(press(xterm, 'v')).toBe(false);
    await settle();
    expect(xterm.paste).not.toHaveBeenCalled();
  });

  it('F3 without a search text finds nothing, and Ctrl+Shift+K works with caps lock', async () => {
    const { xterm } = await show();
    press(xterm, 'f');
    await settle(150);
    search.findNext.mockClear();
    expect(press(xterm, 'F3', { ctrlKey: false })).toBe(false);
    expect(search.findNext).not.toHaveBeenCalled();
    press(xterm, 'k', { shiftKey: true });
    expect(xterm.clear).toHaveBeenCalledOnce();
  });

  it('logs a shell that stopped answering', async () => {
    const { xterm } = await show();
    backend({ write_terminal: fail('gone'), resize_terminal: fail('gone') });
    act(() => xterm.data('x'));
    act(() => xterm.resized({ rows: 1, cols: 1 }));
    await settle();
    expect(console.warn).toHaveBeenCalledWith('Failed to write to terminal:', 'gone');
    expect(console.warn).toHaveBeenCalledWith('Failed to resize terminal:', 'gone');
  });

  it('offers to resume only once the shell runs, and not into a closed one', async () => {
    openTerminal();
    useTerminalStore.getState().setLastCommand('term-1', 'claude');
    const slow = deferred<null>();
    backend({ create_terminal: () => slow.promise });
    const { unmount } = await show();
    expect(screen.queryByText('Resume Conversation')).toBeNull();
    await act(async () => slow.resolve(null));
    fireEvent.click(screen.getByText('Resume Conversation'));
    unmount();
    await settle(500);
    expect(calls('write_terminal')).toEqual([]);
  });

  it('starts in the system theme', async () => {
    useSettingsStore.getState().updateAppearance({ theme: 'system' });
    let changed!: (e: { matches: boolean }) => void;
    window.matchMedia = vi.fn(() => ({ matches: true, addEventListener: (_: string, f: typeof changed) => (changed = f), removeEventListener() {} })) as never;
    const { xterm } = await show();
    const background = () => (xterm.options.theme as { background: string }).background;
    expect(background()).toBe('#1e1e1e');
    act(() => changed({ matches: false }));
    expect(background()).toBe('#ffffff');
    cleanup();
    useSettingsStore.getState().updateAppearance({ theme: 'light' });
    await show();
    expect((FakeXTerm.all[1].options.theme as { background: string }).background).toBe('#ffffff');
  });
});

describe('TerminalPane', () => {
  const show = async () => {
    render(<TerminalPane />);
    await settle();
  };
  const key = (k: string, init = {}) => fireEvent.keyDown(document.body, { key: k, ctrlKey: true, ...init });
  const leaves = (n: SplitTreeNode): number => (n.type === 'terminal' ? 1 : n.children.reduce((s, c) => s + leaves(c), 0));

  it('opens a first tab and moves between tabs with the keyboard', async () => {
    await show();
    expect(tabs()).toHaveLength(1);
    key('T', { shiftKey: true });
    fireEvent.click(screen.getByTitle(/New terminal/));
    const ids = tabs().map((t) => t.id);
    expect(active()).toBe(ids[2]);
    key('Tab');
    expect(active()).toBe(ids[0]);
    key('Tab', { shiftKey: true });
    expect(active()).toBe(ids[2]);
    key('w');
    expect(tabs().map((t) => t.id)).toEqual(ids.slice(0, 2));
  });

  it('closing the last tab opens a fresh one; without an active tab only Ctrl+Tab does something', async () => {
    await show();
    const [old] = tabs();
    key('w');
    expect(tabs()).toHaveLength(1);
    expect(tabs()[0].id).not.toBe(old.id);
    const before = tabs();
    act(() => useTerminalStore.setState({ activeTabByProject: {} }));
    for (const [k, shiftKey] of [['w', false], ['H', true], ['|', true], ['x', true]] as const) key(k, { shiftKey });
    expect(tabs()).toEqual(before);
    expect(active()).toBeUndefined();
    key('Tab');
    expect(active()).toBe(before[0].id);
  });

  it('uses Cmd on a Mac, and steps back from a middle tab', async () => {
    const platform = vi.spyOn(navigator, 'platform', 'get').mockReturnValue('MacIntel');
    await show();
    key('T', { shiftKey: true });
    expect(tabs()).toHaveLength(1);
    key('T', { shiftKey: true, ctrlKey: false, metaKey: true });
    expect(tabs()).toHaveLength(2);
    key('Tab', { shiftKey: true, ctrlKey: false, metaKey: true });
    expect(active()).toBe(tabs()[0].id);
    platform.mockRestore();
  });

  it('works without a project', async () => {
    setProjects(null, []);
    await show();
    key('H', { shiftKey: true });
    await settle();
    expect(leaves(tabs('default')[0].splitRoot)).toBe(2);
    expect(document.querySelectorAll('.terminal-tab')).toHaveLength(1);
    expect(calls('create_terminal')[0]).toMatchObject({ cwd: null });
  });

  it('remembers pane sizes', async () => {
    await show();
    key('H', { shiftKey: true });
    await settle();
    const root = () => tabs()[0].splitRoot as Extract<SplitTreeNode, { type: 'split' }>;
    act(() => onLayoutChange({ [`${root().id}-1`]: 30, [`${root().id}-0`]: 70 }));
    expect(root().sizes).toEqual([70, 30]);
  });

  it('names the folder and background state of a tab; clicks and other keys in the rename box stay there', async () => {
    await show();
    fireEvent.click(screen.getByTitle(/New terminal/));
    const [a, b] = tabs();
    const change = (extra: object) => act(() => useTerminalStore.setState({ tabsByProject: { p1: [{ ...a, title: 'one', ...extra }, b] } }));
    const first = () => document.querySelector<HTMLElement>('.terminal-tab')!;
    change({ backgroundMode: true, cwd: '/p1/sub' });
    expect([first().title, first().className.includes('terminal-tab-background')]).toEqual(['/p1/sub (background)', true]);
    change({ backgroundMode: true, cwd: undefined });
    expect(first().title).toBe('one (background)');
    change({ backgroundMode: false, cwd: '/p1/sub' });
    expect(first().title).toBe('/p1/sub');
    change({ backgroundMode: false, cwd: undefined });
    expect(first().title).toBe('one');
    fireEvent.doubleClick(screen.getByText('one'));
    const input = document.querySelector('.terminal-tab-rename-input')!;
    fireEvent.click(input);
    expect(active()).toBe(b.id);
    fireEvent.keyDown(input, { key: 'a' });
    expect(document.querySelector('.terminal-tab-rename-input')).toBe(input);
  });

  it('Ctrl+W inside the shell deletes a word, not the terminal', async () => {
    await show();
    const xterm = document.createElement('div');
    xterm.className = 'xterm';
    document.body.append(xterm);
    fireEvent.keyDown(xterm, { key: 'w', ctrlKey: true });
    fireEvent.keyDown(document.body, { key: 'w' });
    expect(tabs()).toHaveLength(1);
    xterm.remove();
  });

  it('splits and closes splits', async () => {
    await show();
    key('H', { shiftKey: true });
    key('|', { shiftKey: true });
    await settle();
    expect(leaves(tabs()[0].splitRoot)).toBe(3);
    fireEvent.click(screen.getAllByTitle(/Split horizontally/)[0]);
    await settle();
    fireEvent.click(screen.getAllByTitle('Close split')[0]);
    fireEvent.click(screen.getAllByTitle('Close split')[0]);
    await settle();
    expect(leaves(tabs()[0].splitRoot)).toBe(2);
  });

  it('a split, or closing a neighbour, leaves the running shell and its screen alone', async () => {
    await show();
    const count = (cmd: string, id: string) => calls(cmd).filter((c) => c!.id === id).length;
    const paneOf = (screen: FakeXTerm) => (screen.open.mock.calls[0][0] as Element).closest('.terminal-split-leaf');
    const first = tabs()[0].activeTerminalId;
    const [xterm] = FakeXTerm.all;
    act(() => useTerminalStore.getState().setLastCommand(first, 'claude'));
    for (const k of ['H', '|']) {
      key(k, { shiftKey: true });
      await settle();
    }
    act(() => useTerminalStore.getState().splitTerminal(tabs()[0].id, first, 'vertical'));
    await settle();
    expect(FakeXTerm.all).toHaveLength(4);
    expect(calls('destroy_terminal')).toEqual([]);
    expect(count('create_terminal', first)).toBe(1);
    // Its screen moved along, into the first pane.
    const panes = () => [...document.querySelectorAll('.terminal-split-leaf')];
    expect(panes().map((pane) => FakeXTerm.all.findIndex((x) => paneOf(x) === pane)).sort()).toEqual([0, 1, 2, 3]);
    expect(paneOf(xterm)).toBe(panes()[0]);
    expect(findLeafByTerminalId(tabs()[0].splitRoot, first)?.lastCommand).toBe('claude');

    // Close every other pane: each shell ends once, the first one never.
    while (panes().length > 1) {
      fireEvent.click(screen.getAllByTitle('Close split')[1]);
      await settle();
    }
    expect(paneOf(xterm)).toBe(panes()[0]);
    expect(xterm.dispose).not.toHaveBeenCalled();
    expect(count('destroy_terminal', first)).toBe(0);
    expect(new Set(calls('destroy_terminal').map((c) => c!.id)).size).toBe(3);
    act(() => listeners['terminal-output']({ payload: { id: first, data: 'still here' } }));
    expect(xterm.written).toEqual(['still here']);
    fireEvent.click(screen.getAllByTitle('Close terminal')[0]);
    await settle();
    expect(count('destroy_terminal', first)).toBeGreaterThan(0);
  });

  it('a click in a pane makes it the active one', async () => {
    await show();
    const first = tabs()[0].activeTerminalId;
    key('H', { shiftKey: true });
    await settle();
    expect(tabs()[0].activeTerminalId).not.toBe(first);
    fireEvent.click(FakeXTerm.all[0].open.mock.calls[0][0] as Element);
    expect(tabs()[0].activeTerminalId).toBe(first);
  });

  it('keeps other projects running, and their status up to date', async () => {
    await show();
    const [tab] = tabs();
    act(() => useProjectsStore.getState().setActiveProject('p2'));
    await settle();
    expect(tabs('p2')).toHaveLength(1);
    expect(calls('destroy_terminal')).toEqual([]);
    act(() => listeners['terminal-exit']({ payload: { id: tab.activeTerminalId, exitCode: null } }));
    expect(tabs('p1')[0].status).toBe('exited');
  });

  it('renames, clears, splits and closes a tab from its menu', async () => {
    await show();
    const title = () => tabs()[0].title;
    const tabButton = () => document.querySelector('.terminal-tab')!;
    const pick = (item: string) => {
      fireEvent.contextMenu(tabButton());
      fireEvent.click(screen.getByText(item));
    };
    const rename = (value: string, k: string) => {
      const input = document.querySelector('.terminal-tab-rename-input')!;
      fireEvent.change(input, { target: { value } });
      fireEvent.keyDown(input, { key: k });
    };
    pick('Rename');
    rename(' logs ', 'Enter');
    expect(title()).toBe('logs');
    fireEvent.doubleClick(screen.getByText('logs'));
    rename('other', 'Escape');
    expect(title()).toBe('logs');
    fireEvent.doubleClick(screen.getByText('logs'));
    rename('  ', 'Enter');
    expect(title()).toBe('logs');
    pick('Clear Scrollback');
    expect(FakeXTerm.all[0].clear).toHaveBeenCalledOnce();
    pick('Split Right');
    pick('Split Down');
    expect(leaves(tabs()[0].splitRoot)).toBe(3);
    fireEvent.keyDown(tabButton(), { key: 'F10', shiftKey: true });
    const id = tabs()[0].id;
    fireEvent.click(screen.getByText('Close'));
    expect(tabs().some((t) => t.id === id)).toBe(false);
  });

  it('selects and closes tabs with the mouse', async () => {
    await show();
    fireEvent.click(screen.getByTitle(/New terminal/));
    const [a, b] = tabs();
    fireEvent.click(document.querySelectorAll('.terminal-tab')[0]);
    expect(active()).toBe(a.id);
    fireEvent.click(screen.getAllByTitle('Close terminal')[0]);
    expect(tabs().map((t) => t.id)).toEqual([b.id]);
  });
});

describe('TerminalSearch', () => {
  const show = () => {
    const onQueryChange = vi.fn();
    render(<TerminalSearch searchAddon={search as unknown as SearchAddon} onClose={() => {}} onQueryChange={onQueryChange} />);
    return onQueryChange;
  };
  const query = async (value: string) => {
    fireEvent.change(screen.getByLabelText('Search terminal buffer'), { target: { value } });
    await settle(150);
  };

  it('an emptied box clears the highlights, and other keys only type', async () => {
    const onQueryChange = show();
    search.findNext.mockReturnValueOnce(false);
    await query('zz');
    expect(screen.queryByText('No results')).not.toBeNull();
    search.findNext.mockClear();
    fireEvent.keyDown(screen.getByLabelText('Search terminal buffer'), { key: 'a' });
    expect(search.findNext).not.toHaveBeenCalled();
    await query('');
    expect(search.findNext.mock.calls).toEqual([['', {}]]);
    expect(onQueryChange).toHaveBeenLastCalledWith('');
    expect(screen.queryByText('No results')).toBeNull();
  });

  it('searches after a pause, with case and regex options', async () => {
    const onQueryChange = show();
    await query('a(');
    expect(onQueryChange).toHaveBeenLastCalledWith('a(');
    expect(screen.queryByText('Match found')).not.toBeNull();
    search.findNext.mockClear();
    fireEvent.click(screen.getByTitle('Regex (off)'));
    await settle(150);
    expect(screen.queryByText('Invalid regex')).not.toBeNull();
    expect(search.findNext).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTitle('Case-sensitive (off)'));
    search.findNext.mockReturnValueOnce(false);
    await query('a.');
    expect(search.findNext).toHaveBeenLastCalledWith('a.', { caseSensitive: true, regex: true, incremental: false });
    expect(screen.queryByText('No results')).not.toBeNull();
    fireEvent.click(screen.getByLabelText('Next match'));
    fireEvent.click(screen.getByLabelText('Previous match'));
    const box = screen.getByLabelText('Search terminal buffer');
    fireEvent.keyDown(box, { key: 'Enter' });
    fireEvent.keyDown(box, { key: 'Enter', shiftKey: true });
    expect(search.findPrevious).toHaveBeenCalledTimes(2);
  });
});

describe('ResumeBanner', () => {
  it('resumes by itself after five seconds when asked to', async () => {
    const onResume = vi.fn();
    render(<ResumeBanner lastCommand="claude" autoResume onResume={onResume} onFresh={() => {}} />);
    await settle(4900);
    expect(onResume).not.toHaveBeenCalled();
    await settle(200);
    expect(onResume).toHaveBeenCalledOnce();
  });
});
