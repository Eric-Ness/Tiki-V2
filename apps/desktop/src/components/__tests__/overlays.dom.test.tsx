// @vitest-environment jsdom
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@tauri-apps/api/core', async () => ({ invoke: (await import('./dom')).invoke }));
vi.mock('../../utils/bulkYoloDispatch', () => ({ dispatchNextBulkYolo: vi.fn() }));

import { backend, calls, deferred, fail, invoke, issue, openTerminal, setProjects } from './dom';
import { BulkActionToolbar } from '../BulkActionToolbar';
import { BulkYoloDialog } from '../BulkYoloDialog';
import { CreateRepoDialog } from '../CreateRepoDialog';
import { LabelPickerPopover } from '../LabelPickerPopover';
import { CollapsibleSection } from '../ui/CollapsibleSection';
import { CommandPalette } from '../ui/CommandPalette';
import { ContextMenu, useContextMenu, type ContextMenuEntry } from '../ui/ContextMenu';
import { KeyboardShortcuts } from '../ui/KeyboardShortcuts';
import { ToastContainer } from '../ui/ToastContainer';
import { dispatchNextBulkYolo } from '../../utils/bulkYoloDispatch';
import {
  requestRepoVisibility, useBulkYoloStore, useCommandPaletteStore, useIssuesStore, useReleaseDialogStore,
  useSelectionStore, useSettingsStore, useTerminalStore, useToastStore, type CommandAction,
} from '../../stores';

const text = (t: string) => screen.queryByText(t);
const click = (name: string | RegExp) => fireEvent.click(screen.getByRole('button', { name }));
const toasts = () => useToastStore.getState().toasts.map((t) => `${t.type}: ${t.message}`);

beforeEach(() => {
  setProjects();
  useToastStore.setState({ toasts: [] });
  useSelectionStore.setState({ selectedByProject: {}, anchorBySurfaceByProject: {} });
  useBulkYoloStore.setState({ runByProject: {} });
  useTerminalStore.setState({ tabsByProject: {}, activeTabByProject: {} });
  useIssuesStore.setState({ issues: [issue(1), issue(2)] });
});

describe('ContextMenu', () => {
  const ran: string[] = [];
  const items: ContextMenuEntry[] = [
    { key: 'off', label: 'Off', onClick: () => ran.push('off'), disabled: true },
    { key: 'a', label: 'Alpha', onClick: () => ran.push('a'), shortcut: 'Ctrl+A' },
    { key: 's', separator: true },
    { key: 'b', label: 'Beta', onClick: () => ran.push('b'), danger: true, icon: <i /> },
  ];
  function Host() {
    const menu = useContextMenu();
    return (
      <>
        <button onContextMenu={menu.handleContextMenu} onKeyDown={menu.handleKeyDown}>host</button>
        <ContextMenu isOpen={menu.isOpen} position={menu.position} items={items} onClose={menu.close} />
      </>
    );
  }
  const open = () => {
    ran.length = 0;
    render(<Host />);
    fireEvent.contextMenu(screen.getByText('host'), { clientX: 5, clientY: 6 });
  };
  const key = (k: string) => fireEvent.keyDown(window, { key: k });
  const focused = () => document.querySelector('.context-menu-item.focused')?.textContent;

  it('moves with the keyboard, skips disabled items and wraps', () => {
    open();
    key('ArrowDown');
    expect(focused()).toContain('Alpha');
    key('ArrowDown');
    expect(focused()).toBe('Beta');
    key('ArrowDown');
    expect(focused()).toContain('Alpha');
    key('ArrowUp');
    expect(focused()).toBe('Beta');
    key('Home');
    expect(focused()).toContain('Alpha');
    key('End');
    key('Enter');
    expect(ran).toEqual(['b']);
    expect(screen.queryByRole('menu')).toBeNull();
  });

  it('runs the clicked item once and closes; a disabled one does nothing', () => {
    open();
    fireEvent.click(screen.getByText('Off'));
    expect(ran).toEqual([]);
    fireEvent.mouseEnter(screen.getByText('Beta').closest('button')!);
    expect(focused()).toBe('Beta');
    fireEvent.click(screen.getByText('Beta'));
    expect(ran).toEqual(['b']);
    expect(screen.queryByRole('menu')).toBeNull();
  });

  it.each([
    ['Escape', () => key('Escape')],
    ['a click outside', () => fireEvent.click(document.querySelector('.context-menu-backdrop')!)],
    ['a right click outside', () => fireEvent.contextMenu(document.querySelector('.context-menu-backdrop')!)],
    ['scrolling', () => fireEvent.scroll(window)],
  ])('closes on %s', (_name, close) => {
    open();
    close();
    expect(screen.queryByRole('menu')).toBeNull();
  });

  it('opens from the keyboard and stays inside the window', async () => {
    render(<Host />);
    const host = screen.getByText('host');
    fireEvent.keyDown(host, { key: 'a' });
    expect(screen.queryByRole('menu')).toBeNull();
    host.getBoundingClientRect = () => ({ left: 5000, top: 5000, width: 0, height: 0 }) as DOMRect;
    fireEvent.keyDown(host, { key: 'F10', shiftKey: true });
    await waitFor(() => expect(screen.getByRole('menu').style.left).toBe(`${window.innerWidth - 8}px`));
    expect(screen.getByRole('menu').style.top).toBe(`${window.innerHeight - 8}px`);
  });
});

describe('CommandPalette', () => {
  const ran: string[] = [];
  const action = (id: string, title: string, extra = {}): CommandAction =>
    ({ id, title, category: 'command', keywords: [], execute: () => ran.push(id), ...extra }) as CommandAction;
  const actions = [
    action('one', 'First thing', { shortcut: 'Ctrl + 1' }),
    action('two', 'Second thing', { subtitle: 'sub' }),
    action('three', 'Other'),
  ];
  const selected = () => screen.getAllByRole('option').find((o) => o.getAttribute('aria-selected') === 'true')?.textContent;
  const input = () => screen.getByPlaceholderText('Type a command...');

  beforeEach(() => {
    ran.length = 0;
    useCommandPaletteStore.setState({ isOpen: false, query: '', selectedIndex: 0, recentCommandIds: ['two'] });
    render(<CommandPalette actions={actions} />);
    act(() => useCommandPaletteStore.getState().open());
  });

  it('lists recent commands first and focuses the search box', async () => {
    expect(text('Recent')).not.toBeNull();
    expect(selected()).toContain('Second thing');
    await waitFor(() => expect(document.activeElement).toBe(input()));
  });

  it('picks with the arrow keys and Enter, wrapping at both ends', () => {
    fireEvent.keyDown(input(), { key: 'ArrowUp' });
    expect(selected()).toContain('Other');
    fireEvent.keyDown(input(), { key: 'ArrowDown' });
    fireEvent.keyDown(input(), { key: 'ArrowDown' });
    fireEvent.keyDown(input(), { key: 'Enter' });
    expect(ran).toEqual(['one']);
    expect(useCommandPaletteStore.getState()).toMatchObject({ isOpen: false, recentCommandIds: ['one', 'two'] });
  });

  it('filters while typing, and Enter with no match does nothing', () => {
    fireEvent.change(input(), { target: { value: 'other' } });
    expect(screen.getAllByRole('option')).toHaveLength(1);
    fireEvent.change(input(), { target: { value: 'zzzz' } });
    expect(text('No matching commands')).not.toBeNull();
    for (const key of ['ArrowDown', 'ArrowUp', 'Enter']) fireEvent.keyDown(input(), { key });
    expect(ran).toEqual([]);
    fireEvent.keyDown(input(), { key: 'Escape' });
    expect(useCommandPaletteStore.getState().isOpen).toBe(false);
  });

  it('runs a clicked command; a click on the backdrop only closes', () => {
    fireEvent.mouseEnter(screen.getByText('Other').closest('[role=option]')!);
    expect(selected()).toContain('Other');
    fireEvent.click(document.querySelector('.command-palette')!);
    expect(useCommandPaletteStore.getState().isOpen).toBe(true);
    fireEvent.click(document.querySelector('.command-palette-overlay')!);
    expect(useCommandPaletteStore.getState().isOpen).toBe(false);
    expect(ran).toEqual([]);
  });
});

describe('small overlays', () => {
  it('KeyboardShortcuts closes on Escape, the button and the backdrop', () => {
    const close = vi.fn();
    render(<KeyboardShortcuts isOpen onClose={close} />);
    expect(text('Keyboard Shortcuts')).not.toBeNull();
    fireEvent.click(screen.getByTitle('Close (Esc)'));
    fireEvent.keyDown(document.querySelector('.keyboard-shortcuts-overlay')!, { key: 'Escape' });
    fireEvent.click(document.querySelector('.keyboard-shortcuts-overlay')!);
    expect(close).toHaveBeenCalledTimes(3);
    fireEvent.click(screen.getByRole('dialog'));
    expect(close).toHaveBeenCalledTimes(3);
  });

  it('CollapsibleSection toggles by click, Enter and Space', () => {
    render(<CollapsibleSection title="Things" badge={3}>body</CollapsibleSection>);
    const header = screen.getByRole('button', { name: /Things/ });
    const expanded = () => header.getAttribute('aria-expanded');
    expect(expanded()).toBe('true');
    fireEvent.click(header);
    expect(expanded()).toBe('false');
    fireEvent.keyDown(header, { key: 'Enter' });
    expect(expanded()).toBe('true');
    fireEvent.keyDown(header, { key: ' ' });
    expect(expanded()).toBe('false');
    fireEvent.keyDown(header, { key: 'x' });
    expect(expanded()).toBe('false');
  });

  it.each([['Public', 'public'], ['Private', 'private'], ['Cancel', null], ['Close', null]])(
    'CreateRepoDialog: %s answers %s',
    async (button, answer) => {
      render(<CreateRepoDialog />);
      expect(screen.queryByRole('dialog')).toBeNull();
      let result: Promise<unknown>;
      act(() => void (result = requestRepoVisibility('Demo')));
      expect(text('Create GitHub repo for Demo')).not.toBeNull();
      click(new RegExp(`^${button}`));
      expect(await result!).toBe(answer);
      expect(screen.queryByRole('dialog')).toBeNull();
    },
  );

  it('CreateRepoDialog: Escape and the backdrop cancel', async () => {
    render(<CreateRepoDialog />);
    for (const cancel of [
      (o: Element) => fireEvent.keyDown(o, { key: 'Escape' }),
      (o: Element) => fireEvent.click(o),
    ]) {
      let result: Promise<unknown>;
      act(() => void (result = requestRepoVisibility('Demo')));
      cancel(document.querySelector('.create-repo-dialog-overlay')!);
      expect(await result!).toBeNull();
    }
  });

  it('toasts run their action, close, and hide when notifications are off', async () => {
    render(<ToastContainer />);
    const onClick = vi.fn(() => {
      throw new Error('boom');
    });
    act(() => {
      useToastStore.getState().addToast('saved', 'success', 0, { label: 'Undo', onClick });
      useToastStore.getState().addToast('plain', 'info', 0);
    });
    // An action that throws must still dismiss its toast.
    click('Undo');
    expect(onClick).toHaveBeenCalledOnce();
    expect(toasts()).toEqual(['info: plain']);
    act(() => useSettingsStore.setState((s) => ({ notifications: { ...s.notifications, enabled: false } })));
    expect(document.querySelector('.toast-container')).toBeNull();
    act(() => useSettingsStore.setState((s) => ({ notifications: { ...s.notifications, enabled: true } })));
    fireEvent.click(screen.getAllByLabelText('Dismiss').at(-1)!);
    expect(toasts()).toEqual([]);
  });
});

describe('LabelPickerPopover', () => {
  it('filters the repo labels and picks one', async () => {
    backend({ fetch_github_labels: [{ name: 'bug', color: 'f00' }, { name: 'docs', color: '0f0' }] });
    const onPick = vi.fn();
    render(<LabelPickerPopover projectPath="/p1" onPick={onPick} onClose={() => {}} />);
    expect(text('Loading...')).not.toBeNull();
    await screen.findByText('docs');
    fireEvent.change(screen.getByPlaceholderText('Filter labels...'), { target: { value: 'BU' } });
    expect(text('docs')).toBeNull();
    click('bug');
    expect(onPick).toHaveBeenCalledWith('bug');
    fireEvent.change(screen.getByPlaceholderText('Filter labels...'), { target: { value: 'zz' } });
    expect(text('No labels match.')).not.toBeNull();
  });

  it('remove mode lists only labels on the selected issues, even if one lookup fails', async () => {
    backend({
      fetch_github_issue_by_number: ({ number }: { number: number }) => {
        if (number === 2) throw 'gone';
        return issue(1, { labels: [{ name: 'bug', color: 'f00' }] as never });
      },
    });
    render(<LabelPickerPopover projectPath="/p1" mode="remove" selectedIssueNumbers={[1, 2]} onPick={() => {}} onClose={() => {}} />);
    await screen.findByText('bug');
    expect(calls('fetch_github_labels')).toEqual([]);
  });

  it('shows an empty list when the lookup fails', async () => {
    backend({ fetch_github_labels: fail('offline') });
    render(<LabelPickerPopover projectPath={null} onPick={() => {}} onClose={() => {}} />);
    await screen.findByText('No labels match.');
  });
});

describe('BulkActionToolbar', () => {
  const select = (...n: number[]) => {
    render(<BulkActionToolbar />);
    act(() => useSelectionStore.getState().selectMany(n));
  };

  it('is hidden with nothing selected, and Clear empties the selection', () => {
    select();
    expect(screen.queryByRole('toolbar')).toBeNull();
    act(() => useSelectionStore.getState().selectMany([1]));
    click('Clear');
    expect(screen.queryByRole('toolbar')).toBeNull();
  });

  it('closes every selected issue and names the ones that failed', async () => {
    backend({
      close_github_issue: ({ number }: { number: number }) => {
        if (number === 2) throw 'no';
      },
    });
    const before = useIssuesStore.getState().refetchCounter;
    select(2, 1);
    click('Close (2)');
    await waitFor(() => expect(toasts()).toEqual(['error: Closed 1 of 2; failed: #2']));
    expect(calls('close_github_issue')).toEqual([{ number: 1, projectPath: '/p1' }, { number: 2, projectPath: '/p1' }]);
    expect(useIssuesStore.getState().refetchCounter).toBe(before + 1);
    expect(useSelectionStore.getState().count()).toBe(0);
  });

  it('locks its buttons while closing', async () => {
    const wait = deferred<null>();
    backend({ close_github_issue: () => wait.promise });
    select(1);
    click('Close (1)');
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Closing...' }).disabled).toBe(true);
    await act(async () => wait.resolve(null));
    expect(toasts()).toEqual(['success: Closed 1 issue.']);
  });

  it.each([
    ['Add label', { addLabels: ['bug'], removeLabels: [] }, 'success: Added "bug" to 1 issue.', 'error: Labeled 0 of 1; failed: #1'],
    ['Remove label', { addLabels: [], removeLabels: ['bug'] }, 'success: Removed "bug" from 1 issue.', 'error: Removed from 0 of 1; failed: #1'],
  ])('%s edits the issue and keeps the selection', async (name, edit, ok, bad) => {
    const labels = [{ name: 'bug', color: 'f00' }];
    backend({ fetch_github_labels: labels, fetch_github_issue_by_number: issue(1, { labels: labels as never }) });
    select(1);
    click(name);
    fireEvent.click(await screen.findByRole('button', { name: 'bug' }));
    await waitFor(() => expect(toasts()).toEqual([ok]));
    expect(calls('edit_github_issue')).toEqual([{ number: 1, projectPath: '/p1', ...edit }]);
    expect(useSelectionStore.getState().count()).toBe(1);

    backend({ edit_github_issue: fail('no') });
    click(name);
    fireEvent.click(await screen.findByRole('button', { name: 'bug' }));
    await waitFor(() => expect(toasts()).toContain(bad));
  });

  it('Add to release opens the dialog with the selected issues', () => {
    select(2);
    click('Add to release');
    expect(useReleaseDialogStore.getState()).toMatchObject({ isOpen: true, initialIssues: [{ number: 2, title: 'Issue 2' }] });
  });

  it('Run YOLO needs an open terminal, then queues the selection', () => {
    select(2, 1);
    click('Run YOLO');
    expect(toasts()[0]).toMatch(/^error: Open a terminal first/);
    expect(dispatchNextBulkYolo).not.toHaveBeenCalled();
    act(() => void openTerminal());
    click('Run YOLO');
    expect(dispatchNextBulkYolo).toHaveBeenCalledWith('p1');
    expect(useBulkYoloStore.getState().runByProject.p1).toMatchObject({ queue: [1, 2], terminalId: 'term-1' });
    act(() => useSelectionStore.getState().selectMany([1]));
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'YOLO running' }).disabled).toBe(true);
  });
});

describe('BulkYoloDialog', () => {
  it('shows progress and offers pause, resume and abort', () => {
    openTerminal();
    render(<BulkYoloDialog />);
    expect(screen.queryByRole('dialog')).toBeNull();
    act(() => useBulkYoloStore.getState().startRun([1, 9], 'term-1'));
    expect(text('0 / 2 complete')).not.toBeNull();
    expect(text('Issue 1')).not.toBeNull();
    expect(text('Dispatching to: Tab term-1')).not.toBeNull();
    click('Pause');
    click('Resume');
    vi.mocked(window.confirm).mockReturnValueOnce(false);
    click('Abort');
    expect(screen.queryByRole('dialog')).not.toBeNull();
    click('Abort');
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(invoke).not.toHaveBeenCalled();
  });

  it('lists failures and a closed terminal', () => {
    render(<BulkYoloDialog />);
    act(() => {
      useBulkYoloStore.getState().startRun([1], 'gone');
      useBulkYoloStore.setState((s) => ({
        runByProject: { p1: { ...s.runByProject.p1!, status: 'failed', failures: [{ issueNumber: 1, reason: 'tests' } as never] } },
      }));
    });
    expect(text('1 failure')).not.toBeNull();
    expect(text('#1: tests')).not.toBeNull();
    expect(text('Dispatching to: (terminal closed)')).not.toBeNull();
  });
});
