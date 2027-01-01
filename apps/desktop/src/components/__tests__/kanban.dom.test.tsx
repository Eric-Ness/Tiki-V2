// @vitest-environment jsdom
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { DndContextProps, DragEndEvent, DragStartEvent } from '@dnd-kit/core';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@tauri-apps/api/core', async () => ({ invoke: (await import('./dom')).invoke }));

// jsdom has no layout, so a pointer drag cannot find its target. Keep the real
// context and call its handlers with the event dnd-kit would send.
let dnd: DndContextProps;
vi.mock('@dnd-kit/core', async (original) => {
  const real = await original<typeof import('@dnd-kit/core')>();
  return { ...real, DndContext: (props: DndContextProps) => ((dnd = props), (<real.DndContext {...props} />)) };
});

import { backend, calls, fail, issue, openTerminal, setProjects } from './dom';
import { KanbanBoard } from '../kanban';
import { KanbanCard } from '../kanban/KanbanCard';
import {
  useDetailStore, useIssuesStore, useKanbanStore, useLayoutStore, useSelectionStore, useTerminalStore, useTikiReleasesStore,
  useTikiStateStore, useToastStore,
} from '../../stores';

const column = (id: string) => document.querySelector<HTMLElement>(`.kanban-column--${id}`)!;
const titles = (id: string) => [...column(id).querySelectorAll('.kanban-card-title')].map((e) => e.textContent);
const card = (n: number) => screen.getByText(`Issue ${n}`).closest<HTMLElement>('.kanban-card')!;
const drop = (active: number, over: string | number | null) =>
  act(async () => {
    dnd.onDragStart!({ active: { id: active } } as unknown as DragStartEvent);
    dnd.onDragEnd!({ active: { id: active }, over: over === null ? null : { id: over } } as unknown as DragEndEvent);
  });
const work = (n: number, status: string, step: string, extra = {}) => ({ type: 'issue', issue: { number: n }, status, pipelineStep: step, createdAt: '2026-01-01T00:00:00Z', ...extra });
const show = async () => {
  await act(async () => void render(<KanbanBoard />));
};

beforeEach(() => {
  setProjects();
  useToastStore.setState({ toasts: [] });
  useDetailStore.setState({ selectionByProject: {} });
  useSelectionStore.setState({ selectedByProject: {}, anchorBySurfaceByProject: {} });
  useKanbanStore.setState({ releaseFilterByProject: {}, orderByColumnByProject: {} });
  useTikiReleasesStore.setState({ releases: [] });
  useTerminalStore.setState({ tabsByProject: {}, activeTabByProject: {}, terminalByWorkIdByProject: {} });
  useLayoutStore.setState({ activeView: 'kanban' });
  useIssuesStore.setState({ issues: [1, 2, 3, 4, 5].map((n) => issue(n)), searchQuery: '' });
  useTikiStateStore.setState({
    activeWork: {
      'issue:3': work(3, 'executing', 'EXECUTE', { phase: { current: 2, total: 4, status: 'executing' } }),
      'issue:4': work(4, 'failed', 'EXECUTE'),
      'issue:5': work(5, 'paused', 'EXECUTE'),
    } as never,
    recentIssues: [], recentReleases: [], planNonces: {},
  });
});

describe('KanbanBoard', () => {
  it('places cards by status, with badges and progress', async () => {
    await show();
    expect(titles('open').sort()).toEqual(['Issue 1', 'Issue 2']);
    expect(titles('execute').sort()).toEqual(['Issue 3', 'Issue 4', 'Issue 5']);
    expect(within(card(4)).queryByText('FAILED')).not.toBeNull();
    expect(within(card(5)).queryByText('PAUSED')).not.toBeNull();
    expect(card(3).textContent).toMatch(/Phase \d\/4/);
    expect(column('execute').className).toContain('has-failed');
    fireEvent.click(card(1));
    expect(useDetailStore.getState().selectionByProject.p1.selectedIssue).toBe(1);
  });

  it('filters by release and by search', async () => {
    useTikiReleasesStore.setState({ releases: [{ version: 'v1', name: 'One', status: 'active', issues: [{ number: 1, title: '' }], createdAt: '' }] as never });
    await show();
    const filter = document.querySelector<HTMLSelectElement>('.kanban-filters-select')!;
    fireEvent.change(filter, { target: { value: 'v1' } });
    // Cards that leave are removed after their exit animation.
    await waitFor(() => expect([...titles('open'), ...titles('execute')]).toEqual(['Issue 1']));
    fireEvent.change(filter, { target: { value: 'unassigned' } });
    await waitFor(() => expect(titles('open')).toEqual(['Issue 2']));
    fireEvent.change(filter, { target: { value: '' } });
    await waitFor(() => expect(titles('open')).toHaveLength(2));
    act(() => useIssuesStore.setState({ searchQuery: 'Issue 2' }));
    await waitFor(() => expect(titles('open')).toEqual(['Issue 2']));
  });

  it('selects a range with shift, and clears it', async () => {
    await show();
    const [a, b, c] = [...column('execute').querySelectorAll<HTMLInputElement>('.kanban-card-select')];
    fireEvent.click(a);
    fireEvent.click(c, { shiftKey: true });
    expect([a, b, c].map((x) => x.checked)).toEqual([true, true, true]);
    fireEvent.click(screen.getByText('Clear'));
    expect(useSelectionStore.getState().count()).toBe(0);
  });

  it('space on the checkbox toggles it instead of picking the card up', async () => {
    await show();
    expect(fireEvent.keyDown(screen.getByLabelText('Select issue #1'), { key: ' ', code: 'Space' })).toBe(true);
  });

  it('reorders within a column and resets the order', async () => {
    await show();
    const before = titles('open');
    await drop(1, 2);
    expect(titles('open')).toEqual([...before].reverse());
    await drop(1, 'open');
    fireEvent.click(screen.getByLabelText('Reset Open column to default order'));
    expect(titles('open')).toEqual(before);
    await drop(1, null);
    await drop(99, 'open');
    expect(titles('open')).toEqual(before);
  });

  it('dropping an open issue on Execute runs it in the terminal', async () => {
    openTerminal();
    await show();
    await drop(1, 3);
    expect(calls('write_terminal')).toEqual([{ id: 'term-1', data: expect.stringMatching(/^\/tiki:\w+ 1\n$/) }]);
    expect(useLayoutStore.getState().activeView).toBe('terminal');
    expect(useTerminalStore.getState().terminalByWorkIdByProject.p1).toEqual({ 1: 'term-1' });
  });

  it('asks before shipping', async () => {
    openTerminal();
    await show();
    await drop(3, 'shipping');
    fireEvent.click(screen.getByText('Cancel'));
    await drop(3, 'shipping');
    expect(screen.queryByText('Ship Issue #3?')).not.toBeNull();
    expect(calls('write_terminal')).toEqual([]);
    await act(async () => void fireEvent.click(screen.getByText('Ship', { selector: 'button' })));
    expect(calls('write_terminal')).toEqual([{ id: 'term-1', data: '/tiki:ship 3\n' }]);
    expect(screen.queryByText('Ship Issue #3?')).toBeNull();
  });

  it('explains a move the board cannot make', async () => {
    await show();
    await drop(3, 'open');
    expect(useToastStore.getState().toasts[0].message).toMatch(/backward from the board isn't supported/);
  });

  it('runs from the card button and its menu, and survives a missing or broken terminal', async () => {
    await show();
    await act(async () => void fireEvent.click(within(card(1)).getByTitle('Start execution')));
    expect(calls('write_terminal')).toEqual([]);
    act(() => void openTerminal());
    backend({ write_terminal: fail('closed') });
    await act(async () => void fireEvent.click(within(card(1)).getByTitle('Start execution')));
    expect(calls('write_terminal')).toHaveLength(1);
    fireEvent.contextMenu(card(1));
    fireEvent.click(screen.getByText('Open in GitHub'));
    expect(window.open).toHaveBeenCalledWith('https://gh/i/1', '_blank');
    fireEvent.contextMenu(card(3));
    fireEvent.click(screen.getByText('Ship', { selector: '[role=menu] *' }));
    expect(screen.queryByText('Ship Issue #3?')).not.toBeNull();
  });

  it('dropping on a card that left the board does nothing', async () => {
    await show();
    await drop(1, 99);
    expect(useKanbanStore.getState().orderByColumnByProject).toEqual({});
    expect(useToastStore.getState().toasts).toEqual([]);
  });

  it('a card being dragged is marked and has no menu until it is dropped', async () => {
    await show();
    await act(async () => dnd.onDragStart!({ active: { id: 1 } } as unknown as DragStartEvent));
    expect(card(1).className).toContain('--dragging');
    fireEvent.contextMenu(card(1));
    expect(screen.queryByRole('menu')).toBeNull();
    await act(async () => dnd.onDragEnd!({ active: { id: 1 }, over: null } as unknown as DragEndEvent));
    expect(card(1).className).not.toContain('--dragging');
    fireEvent.contextMenu(card(1));
    expect(screen.queryByRole('menu')).not.toBeNull();
  });

  it('Space picks a card up, and Escape puts it back as it was', async () => {
    await show();
    const el = card(1);
    await act(async () => void fireEvent.keyDown(el, { key: ' ', code: 'Space' }));
    await waitFor(() => expect(el.style.opacity).toBe('0'));
    await act(async () => void fireEvent.keyDown(document, { key: 'Escape', code: 'Escape' }));
    await waitFor(() => expect(el.style.opacity).toBe(''));
    expect(el.className).not.toContain('--dragging');
  });

  /** dnd-kit swallows clicks for 50 ms after a pointer drag, also in the next test. */
  const clicksWorkAgain = () => act(async () => new Promise((r) => setTimeout(r, 80)));

  it('the pointer drags the card, but not from its checkbox', async () => {
    await show();
    const el = card(1);
    const drag = async (from: Element) => {
      const at = (x: number) => ({ clientX: x, clientY: 0, isPrimary: true, button: 0, pointerId: 1 });
      await act(async () => void fireEvent.pointerDown(from, at(0)));
      await act(async () => void fireEvent.pointerMove(document, at(50)));
      await act(async () => new Promise((r) => setTimeout(r, 50)));
      const dragging = el.className.includes('--dragging');
      await act(async () => void fireEvent.pointerUp(document, at(50)));
      return dragging;
    };
    expect(await drag(screen.getByLabelText('Select issue #1'))).toBe(false);
    expect(await drag(el)).toBe(true);
    await clicksWorkAgain();
  });

  it('marks the empty column under a dragged card', async () => {
    const rect = vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
      const x = this.classList.contains('kanban-column--shipping') ? 1050 : this.classList.contains('kanban-card') ? 1000 : 0;
      return { x, y: 0, left: x, right: x, top: 0, bottom: 0, width: 0, height: 0 } as DOMRect;
    });
    await show();
    await act(async () => void fireEvent.pointerDown(card(1), { clientX: 0, clientY: 0, isPrimary: true, button: 0 }));
    await act(async () => void fireEvent.pointerMove(document, { clientX: 20, clientY: 0, isPrimary: true }));
    await act(async () => void fireEvent.pointerMove(document, { clientX: 50, clientY: 0, isPrimary: true }));
    await waitFor(() => expect(column('shipping').className).toContain('--drop-target'));
    expect(within(column('shipping')).queryByText('No issues')).toBeNull();
    await act(async () => void fireEvent.keyDown(document, { key: 'Escape', code: 'Escape' }));
    await waitFor(() => expect(column('shipping').className).not.toContain('--drop-target'));
    rect.mockRestore();
    await clicksWorkAgain();
  });

  it('the card menu opens the detail and starts an issue', async () => {
    openTerminal();
    await show();
    const pick = async (label: string) => {
      fireEvent.contextMenu(card(1));
      await act(async () => void fireEvent.click(screen.getByText(label, { selector: '[role=menu] *' })));
    };
    await pick('View Detail');
    expect(useDetailStore.getState().selectionByProject.p1.selectedIssue).toBe(1);
    await pick('Execute');
    expect(calls('write_terminal')).toEqual([{ id: 'term-1', data: expect.stringMatching(/^\/tiki:\w+ 1\n$/) }]);
  });

  it('shipping without a terminal closes the question and remembers no terminal', async () => {
    await show();
    await drop(3, 'shipping');
    fireEvent.click(document.querySelector('.kanban-dialog')!);
    expect(screen.queryByText('Ship Issue #3?')).not.toBeNull();
    await act(async () => void fireEvent.click(screen.getByText('Ship', { selector: 'button' })));
    expect(calls('write_terminal')).toEqual([]);
    expect(useTerminalStore.getState().terminalByWorkIdByProject).toEqual({});
    expect(screen.queryByText('Ship Issue #3?')).toBeNull();
  });

  it('shows labels and names what is wrong with a card', async () => {
    useIssuesStore.setState({
      issues: [issue(1, { labels: [{ id: 'l', name: 'bug', color: 'f00' }] as never }), issue(6), issue(3, { state: 'CLOSED' })],
    });
    useTikiStateStore.setState({
      activeWork: { 'issue:3': work(3, 'executing', 'EXECUTE'), 'issue:6': work(6, 'shipping', 'SHIP') } as never,
    });
    await show();
    expect(within(card(1)).queryByTitle('bug')).not.toBeNull();
    expect(within(card(3)).queryByText('CLOSED ON GITHUB')).not.toBeNull();
    expect(within(card(6)).getByLabelText(/GitHub still open/).textContent).toBe('\u26A0');
  });

  it('without a project it uses the default group; a nameless release shows its version', async () => {
    setProjects(null, []);
    useTikiReleasesStore.setState({ releases: [{ version: 'v1', status: 'active', issues: [], createdAt: '' }] as never });
    useKanbanStore.setState({ releaseFilterByProject: { default: 'gone' } });
    await show();
    expect(titles('open').sort()).toEqual(['Issue 1', 'Issue 2']); // an unknown release filters nothing
    expect(screen.queryByRole('option', { name: 'v1' })).not.toBeNull();
  });

  it('a card without board data goes by the GitHub state', () => {
    const run = vi.fn();
    const props = { columnId: 'open', surfaceIssueNumbers: [], onExecute: run };
    render(<><KanbanCard issue={issue(1)} {...props} /><KanbanCard issue={issue(2, { state: 'CLOSED' })} {...props} /></>);
    expect(within(card(1)).queryByTitle('Start execution')).not.toBeNull();
    expect(within(card(2)).queryByTitle('Start execution')).toBeNull();
    expect(card(2).className).toContain('--completed');
  });

  it('says so when nothing is loaded', async () => {
    useIssuesStore.setState({ issues: [] });
    useTikiStateStore.setState({ activeWork: {} });
    await show();
    expect(screen.queryByText(/No issues loaded/)).not.toBeNull();
    expect(screen.queryAllByText('No issues')).toHaveLength(6);
  });
});
