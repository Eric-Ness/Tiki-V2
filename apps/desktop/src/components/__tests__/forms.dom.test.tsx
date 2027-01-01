// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@tauri-apps/api/core', async () => ({ invoke: (await import('./dom')).invoke }));
vi.mock('@tauri-apps/plugin-shell', () => ({ open: vi.fn() }));

import { open as openInShell } from '@tauri-apps/plugin-shell';
import { backend, calls, deferred, fail, issue, setProjects } from './dom';
import { PlanEditor, type EditorPlan } from '../detail/PlanEditor';
import { StateRecoveryDialog } from '../recovery';
import { ReleaseDialog } from '../releases';
import { IssueFormModal } from '../ui/IssueFormModal';
import { useTikiReleasesStore, useToastStore, type TikiRelease } from '../../stores';

const text = (t: string | RegExp) => screen.queryByText(t);
const button = (name: string | RegExp) => screen.getByRole<HTMLButtonElement>('button', { name });
const click = (name: string | RegExp) => fireEvent.click(button(name));
const type = (el: Element, value: string) => fireEvent.change(el, { target: { value } });

beforeEach(() => {
  setProjects();
  useToastStore.setState({ toasts: [] });
  useTikiReleasesStore.setState({ releases: [] });
});

describe('IssueFormModal', () => {
  const labels = [{ name: 'bug', color: 'f00' }, { name: 'docs', color: '0f0' }];
  const show = async (props: Partial<Parameters<typeof IssueFormModal>[0]> = {}) => {
    backend({ fetch_github_labels: labels, get_current_branch: 'main', check_claude_cli: true });
    const p = { isOpen: true, onClose: vi.fn(), onSuccess: vi.fn(), ...props };
    render(<IssueFormModal {...p} />);
    await screen.findByText('Current (main)');
    await screen.findByText('docs');
    return p;
  };
  const title = () => screen.getByLabelText('Title *');
  const body = () => screen.getByLabelText<HTMLTextAreaElement>('Description');

  it('creates an issue with the trimmed title and picked labels', async () => {
    const p = await show();
    expect(button('Create Issue').disabled).toBe(true);
    type(title(), '  New thing ');
    click('bug label');
    click('docs label');
    click('docs label (selected)');
    click('Create Issue');
    await waitFor(() => expect(p.onClose).toHaveBeenCalled());
    expect(calls('create_github_issue')).toEqual([{ title: 'New thing', body: null, labels: ['bug'], projectPath: '/p1' }]);
    expect(p.onSuccess).toHaveBeenCalledOnce();
  });

  it('edits an issue and sends only the label changes', async () => {
    const p = await show({ editingIssue: issue(7, { body: 'old', labels: [labels[0]] as never }) });
    expect(text('Edit Issue #7')).not.toBeNull();
    click('bug label (selected)');
    click('docs label');
    type(body(), 'new body');
    click('Save Changes');
    await waitFor(() => expect(p.onClose).toHaveBeenCalled());
    expect(calls('edit_github_issue')).toEqual([
      { number: 7, title: 'Issue 7', body: 'new body', addLabels: ['docs'], removeLabels: ['bug'], projectPath: '/p1' },
    ]);
  });

  it('keeps the text when GitHub refuses, and cannot be closed while saving', async () => {
    const wait = deferred<never>();
    const p = await show();
    backend({ create_github_issue: () => wait.promise });
    type(title(), 'Keep me');
    click('Create Issue');
    expect(button('Creating...').disabled).toBe(true);
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
    fireEvent.click(screen.getByRole('dialog'));
    expect(p.onClose).not.toHaveBeenCalled();

    await act(async () => wait.resolve(Promise.reject('rate limited') as never));
    expect(text('rate limited')).not.toBeNull();
    expect((title() as HTMLInputElement).value).toBe('Keep me');
    expect(useToastStore.getState().toasts[0].message).toBe('Failed to create issue');
    expect(p.onSuccess).not.toHaveBeenCalled();
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
    expect(p.onClose).toHaveBeenCalledOnce();
  });

  it.each([
    ['', 'Branch name is required'],
    ['-x', /cannot start with/],
    ['a.lock', /cannot end with/],
    ['a..b', /cannot contain '\.\.'/],
    ['a b', /cannot contain spaces/],
  ])('refuses the branch name %j', async (name, message) => {
    await show();
    type(title(), 'T');
    type(screen.getByLabelText('Branch'), 'custom');
    const input = screen.getByPlaceholderText('feature/my-branch-name');
    type(input, name);
    fireEvent.blur(input);
    expect(text(message)).not.toBeNull();
    expect(button('Create Issue').disabled).toBe(true);
    fireEvent.submit(document.querySelector('form')!);
    expect(calls('create_github_issue')).toEqual([]);
    type(input, 'feature/ok');
    expect(button('Create Issue').disabled).toBe(false);
  });

  it('says a title is needed once the field was left empty', async () => {
    await show();
    fireEvent.blur(title());
    expect(text('Title is required')).not.toBeNull();
    fireEvent.submit(document.querySelector('form')!);
    expect(calls('create_github_issue')).toEqual([]);
  });

  it('enhances the description, and keeps it when that fails', async () => {
    await show();
    await waitFor(() => expect(button('Enhance with AI').disabled).toBe(true));
    type(body(), 'rough');
    backend({ enhance_issue_description: 'polished' });
    click('Enhance with AI');
    fireEvent.mouseDown(document.body); // a click outside closes the menu
    expect(screen.queryByRole('menu')).toBeNull();
    click('Enhance with AI');
    fireEvent.click(screen.getByText('Simplify language'));
    await waitFor(() => expect(body().value).toBe('polished'));
    expect(calls('enhance_issue_description')).toEqual([{ description: 'rough', enhancementType: 'simplify' }]);

    backend({ enhance_issue_description: fail('timed out') });
    for (const option of ['Improve clarity', 'Add technical details', 'Add acceptance criteria']) {
      click('Enhance with AI');
      fireEvent.click(screen.getByText(option));
      await screen.findByText('timed out');
    }
    expect(body().value).toBe('polished');
  });

  it('the AI menu stays open for a click inside it, and needs a description', async () => {
    await show();
    type(body(), 'rough');
    await waitFor(() => expect(button('Enhance with AI').disabled).toBe(false));
    click('Enhance with AI');
    fireEvent.mouseDown(screen.getByText('Improve clarity'));
    expect(screen.queryByRole('menu')).not.toBeNull();
    type(body(), ' ');
    fireEvent.click(screen.getByText('Improve clarity'));
    expect(text('Please add a description before enhancing')).not.toBeNull();
    expect(calls('enhance_issue_description')).toEqual([]);
  });

  it('says so when an edit fails, and accepts an emptied body and a valid branch name', async () => {
    const p = await show({ editingIssue: issue(7, { body: 'old' }) });
    type(body(), '');
    type(screen.getByLabelText('Branch'), 'custom');
    type(screen.getByPlaceholderText('feature/my-branch-name'), 'feature/ok');
    backend({ edit_github_issue: fail('no rights') });
    click('Save Changes');
    await screen.findByText('no rights');
    expect(calls('edit_github_issue')).toMatchObject([{ number: 7, body: null }]);
    expect(useToastStore.getState().toasts[0].message).toBe('Failed to update issue');
    expect(p.onClose).not.toHaveBeenCalled();
    fireEvent.click(document.querySelector('.issue-form-modal')!);
    expect(p.onClose).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('dialog'));
    expect(p.onClose).toHaveBeenCalledOnce();
  });

  it('shows that the branch is loading, and works when labels and branch cannot be read', async () => {
    useTikiReleasesStore.setState({ releases: [{ version: 'v2.0', status: 'active', issues: [], createdAt: '' }] as never });
    const wait = deferred<never>();
    backend({ fetch_github_labels: fail('offline'), get_current_branch: () => wait.promise, check_claude_cli: true });
    render(<IssueFormModal isOpen onClose={() => {}} onSuccess={() => {}} />);
    const branch = screen.getByLabelText<HTMLSelectElement>('Branch');
    expect([branch.disabled, branch.options[0].textContent]).toEqual([true, 'Loading...']);
    await act(async () => wait.resolve(Promise.reject('no git') as never));
    expect([branch.disabled, branch.options[0].textContent]).toEqual([false, 'Current Branch']);
    expect(text('No labels available')).not.toBeNull();
    expect([...screen.getByLabelText<HTMLSelectElement>('Add to Release').options].map((o) => o.textContent)).toEqual(['None', 'v2.0']);
  });

  it('works without a project, labels or the Claude CLI', async () => {
    setProjects(null);
    backend({ check_claude_cli: fail('missing') });
    render(<IssueFormModal isOpen onClose={() => {}} onSuccess={() => {}} />);
    await screen.findByText('CLI not found');
    expect(text('No labels available')).not.toBeNull();
    expect(text('Current Branch')).not.toBeNull();
    expect(calls('fetch_github_labels')).toEqual([]);
  });

  it('toggles priority and the AI settings', async () => {
    useTikiReleasesStore.setState({ releases: [{ version: 'v2.0', name: 'Big', status: 'active', issues: [], createdAt: '' }] as never });
    await show();
    for (const p of ['High', 'Medium', 'Low']) {
      click(p);
      expect(button(p).getAttribute('aria-pressed')).toBe('true');
      click(p);
      expect(button(p).getAttribute('aria-pressed')).toBe('false');
    }
    type(screen.getByLabelText('Add to Release'), 'v2.0');
    click('AI Execution Settings');
    type(screen.getByLabelText('Model'), 'opus');
    type(screen.getByLabelText('Planning Type'), 'lite');
    fireEvent.click(screen.getByLabelText('Run tests after execution'));
    expect(screen.getByLabelText<HTMLSelectElement>('Model').value).toBe('opus');
    expect(screen.getByLabelText<HTMLSelectElement>('Planning Type').value).toBe('lite');
    expect(screen.getByLabelText<HTMLSelectElement>('Add to Release').value).toBe('v2.0');
  });
});

describe('ReleaseDialog', () => {
  const show = (props: Partial<Parameters<typeof ReleaseDialog>[0]> = {}) => {
    const p = { isOpen: true, onClose: vi.fn(), onSave: vi.fn(), suggestedVersion: 'v1.2.0', projectPath: '/p1', ...props };
    render(<ReleaseDialog {...p} />);
    return p;
  };

  it('builds a release from open issues', async () => {
    backend({ check_gh_auth: true, fetch_github_issues: [issue(1), issue(2)] });
    const p = show();
    fireEvent.click(await screen.findByLabelText('Add issue #1'));
    fireEvent.click(screen.getByLabelText('Add issue #2'));
    expect(text('All open issues are already added')).not.toBeNull();
    fireEvent.click(screen.getByLabelText('Remove issue #1'));
    expect(text('Available Issues (1)')).not.toBeNull();
    const version = screen.getByLabelText(/^Version/);
    type(version, 'nope');
    expect(button('Create').disabled).toBe(true);
    type(version, 'v2.0.0-beta.1');
    click('Create');
    expect(p.onSave).toHaveBeenCalledWith({ version: 'v2.0.0-beta.1', status: 'active', issues: [{ number: 2, title: 'Issue 2' }] });
  });

  it('has no version to suggest, and other keys keep it open', async () => {
    const p = show({ suggestedVersion: undefined });
    await screen.findByText('No open issues found');
    expect(screen.getByLabelText<HTMLInputElement>(/^Version/).value).toBe('');
    fireEvent.keyDown(document.querySelector('.release-dialog-overlay')!, { key: 'x' });
    expect(p.onClose).not.toHaveBeenCalled();
  });

  it('starts from the given issues, or from the release being edited', () => {
    show({ initialIssues: [{ number: 5, title: 'Five' }] });
    expect(text('Five')).not.toBeNull();
    show({ editingRelease: { version: 'v1.0', status: 'not_planned', issues: [{ number: 6, title: 'Six' }], createdAt: '' } as TikiRelease });
    expect(text('Edit Release v1.0')).not.toBeNull();
    expect(text('Six')).not.toBeNull();
  });

  it.each([
    ['not signed in', { check_gh_auth: false }],
    ['offline', { check_gh_auth: true, fetch_github_issues: fail('offline') }],
  ])('still opens when %s', async (_n, answers) => {
    backend(answers);
    const p = show();
    await screen.findByText('No open issues found');
    const overlay = document.querySelector('.release-dialog-overlay')!;
    fireEvent.keyDown(overlay, { key: 'Escape' });
    fireEvent.click(overlay);
    click('Cancel');
    expect(p.onClose).toHaveBeenCalledTimes(3);
  });
});

describe('StateRecoveryDialog', () => {
  const good = JSON.stringify({ schemaVersion: 1, activeWork: {}, history: {} });
  const files: Record<string, string> = { 'state.new.json': good, 'state.old.json': '{\n"a": oops\n}' };
  const show = async () => {
    const p = { error: 'expected value at line 3 column 7', tikiPath: '/p1/.tiki/', onRecovered: vi.fn(), onDismiss: vi.fn() };
    backend({
      list_backups: [
        { filename: 'state.old.json', timestamp: '20260101-000000', sizeBytes: 10 },
        { filename: 'state.new.json', timestamp: '20260102-000000', sizeBytes: 2048 },
      ],
      read_backup_content: ({ backupFilename }: { backupFilename: string }) => files[backupFilename],
    });
    render(<StateRecoveryDialog {...p} />);
    await screen.findByText('state.new.json');
    return p;
  };

  it('lists newest first and only lets a readable backup be restored', async () => {
    const p = await show();
    expect(text('line 3')).not.toBeNull();
    expect(text('/p1/.tiki/state.json')).not.toBeNull();
    const [newest, oldest] = screen.getAllByRole<HTMLButtonElement>('button', { name: 'Restore' });
    expect(oldest.disabled).toBe(true);
    fireEvent.click(newest);
    await waitFor(() => expect(p.onRecovered).toHaveBeenCalled());
    expect(calls('restore_backup_safe')).toEqual([{ backupFilename: 'state.new.json', tikiPath: '/p1/.tiki/' }]);
  });

  it('stays open when the restored state still cannot be read', async () => {
    const p = await show();
    backend({ get_state: fail('still broken') });
    fireEvent.click(screen.getAllByRole('button', { name: 'Restore' })[0]);
    expect((await screen.findByRole('alert')).textContent).toBe('Restore failed: still broken');
    expect(p.onRecovered).not.toHaveBeenCalled();
  });

  it('previews a backup', async () => {
    await show();
    fireEvent.click(screen.getAllByRole('button', { name: 'Preview' })[1]);
    expect(text('"a": oops')).not.toBeNull();
    click('Close preview');
    expect(text('"a": oops')).toBeNull();
    fireEvent.click(screen.getAllByRole('button', { name: 'Preview' })[0]);
    expect(text(good)).not.toBeNull();
    expect(document.querySelector('.is-error-line')).toBeNull();
  });

  it('shows the age and why a backup is unusable, and marks the broken line in its preview', async () => {
    backend({
      list_backups: [
        { filename: 'a.json', timestamp: '2020-01-01T00-00-00', sizeBytes: 10 },
        { filename: 'b.json', timestamp: '2019-01-01T00-00-00', sizeBytes: 10 },
      ],
      read_backup_content: ({ backupFilename }: { backupFilename: string }) => (backupFilename === 'a.json' ? '{\n\n"a": 1\n"b": 2\n}' : fail('denied')()),
    });
    render(<StateRecoveryDialog error="bad" tikiPath="/p1/.tiki" onRecovered={() => {}} onDismiss={() => {}} />);
    await screen.findByText('a.json');
    expect(screen.queryAllByText(/years ago/)).toHaveLength(2);
    expect(text(/invalid: denied/)).not.toBeNull();
    const [first, second] = screen.getAllByRole<HTMLButtonElement>('button', { name: 'Preview' });
    expect(second.disabled).toBe(true);
    fireEvent.click(first);
    const marked = document.querySelectorAll('.is-error-line');
    expect([...marked].map((l) => l.querySelector('.recovery-preview-gutter')!.textContent)).toEqual(['4']);
    fireEvent.click(document.querySelector('.recovery-preview')!);
    expect(text('"a": 1')).not.toBeNull();
    fireEvent.click(document.querySelector('.recovery-preview-overlay')!);
    expect(text('"a": 1')).toBeNull();
  });

  it('starts fresh only after the exact phrase', async () => {
    const p = await show();
    click('Start Fresh');
    const confirm = button('Confirm Start Fresh');
    expect(confirm.disabled).toBe(true);
    const phrase = document.querySelector('.recovery-reset-confirm strong')!.textContent!;
    type(document.querySelector('#recovery-reset-input')!, phrase.toLowerCase() + '!');
    expect(confirm.disabled).toBe(true);
    type(document.querySelector('#recovery-reset-input')!, phrase);
    backend({ write_fresh_state: fail('disk full') });
    fireEvent.click(confirm);
    await screen.findByText('Start Fresh failed: disk full');
    backend({ write_fresh_state: null });
    fireEvent.click(confirm);
    await waitFor(() => expect(p.onRecovered).toHaveBeenCalled());
  });

  it('opens the broken file in an editor and reports a failure', async () => {
    await show();
    click('Edit Manually');
    expect(openInShell).toHaveBeenCalledWith('/p1/.tiki/state.json');
    vi.mocked(openInShell).mockRejectedValueOnce('no editor');
    click('Edit Manually');
    await screen.findByText('Failed to open editor: no editor');
  });

  it('works with no backups', async () => {
    backend({ list_backups: fail('no folder') });
    render(<StateRecoveryDialog error="bad" onRecovered={() => {}} onDismiss={() => {}} />);
    await screen.findByText('Failed to list backups: no folder');
    expect(text(/No backups found/)).not.toBeNull();
    expect(button('Edit Manually').disabled).toBe(true);
  });
});

describe('PlanEditor', () => {
  const plan: EditorPlan = {
    schemaVersion: 1, issue: { number: 7 }, createdAt: '', coverageMatrix: { SC1: [1], SC2: [] },
    lockedFiles: ['a.test.ts'],
    successCriteria: [
      { id: 'SC1', category: 'x', description: 'one', kind: 'auto', check: { command: 'npm test' } },
      { id: 'SC2', category: 'x', description: 'two' },
    ],
    phases: [
      { number: 1, title: 'First', status: 'completed', content: '', verification: ['v'], files: ['a.ts'], addressesCriteria: ['SC1'], dependencies: [] },
      { number: 2, title: 'Second', status: 'pending', content: '', verification: [], files: [], addressesCriteria: [], dependencies: [1] },
    ],
  };
  const show = (p = plan) => {
    const onClose = vi.fn();
    render(<PlanEditor plan={p} issueNumber={7} onClose={onClose} />);
    return onClose;
  };
  const save = async () => {
    click('Review Changes');
    await act(async () => click('Save Plan'));
    return calls('save_plan').at(-1) as { issueNumber: number; tikiPath: string; plan: EditorPlan };
  };
  const all = (name: string) => screen.getAllByRole('button', { name });

  it('saves edits, rebuilds the coverage matrix and keeps fields it does not show', async () => {
    const onClose = show();
    type(screen.getAllByPlaceholderText('Phase title')[1], 'Renamed');
    type(screen.getAllByPlaceholderText('Phase content (markdown)')[1], 'body');
    fireEvent.click(all('+ Add verification')[1]);
    type(screen.getAllByPlaceholderText('verification step')[1], 'check it');
    fireEvent.click(all('+ Add file')[1]);
    type(screen.getAllByPlaceholderText('path/to/file')[1], 'b.ts');
    fireEvent.click(screen.getAllByLabelText('SC2: two')[1]);
    fireEvent.click(screen.getAllByLabelText('SC1: one')[0]);
    type(screen.getAllByPlaceholderText('description')[0], 'uno');
    type(screen.getAllByPlaceholderText('category')[0], 'y');
    const sent = await save();
    expect(sent).toMatchObject({ issueNumber: 7, tikiPath: '/p1/.tiki' });
    expect(sent.plan).toMatchObject({
      lockedFiles: ['a.test.ts'],
      coverageMatrix: { SC1: [], SC2: [2] },
      successCriteria: [{ id: 'SC1', category: 'y', description: 'uno', check: { command: 'npm test' } }, { id: 'SC2' }],
    });
    expect(sent.plan.phases[1]).toMatchObject({ title: 'Renamed', content: 'body', verification: ['check it'], files: ['b.ts'], addressesCriteria: ['SC2'] });
    expect(onClose).toHaveBeenCalled();
  });

  it('blocks saving while a phase has no title or an unknown dependency or criterion', () => {
    show();
    fireEvent.click(button('+ Add Phase'));
    expect(text('Title is required')).not.toBeNull();
    expect(text(/1 validation error /)).not.toBeNull();
    expect(button('Review Changes').disabled).toBe(true);
    type(screen.getAllByPlaceholderText('Phase title')[2], 'Third');
    fireEvent.click(all('+ Add dependency')[2]);
    expect(text('Dependency 0 does not reference a known phase')).not.toBeNull();
    type(screen.getAllByPlaceholderText('phase number')[1], '2');
    expect(button('Review Changes').disabled).toBe(false);
    type(screen.getAllByPlaceholderText('SC1')[0], 'SC9');
    expect(text("Criterion 'SC1' does not exist")).not.toBeNull();
  });

  it('removes phases, criteria and list rows after a confirmation', async () => {
    show();
    fireEvent.click(screen.getAllByLabelText('Remove dependency')[0]);
    fireEvent.click(screen.getAllByLabelText('Remove file')[0]);
    fireEvent.click(screen.getAllByLabelText('Remove verification')[0]);
    fireEvent.click(all('Remove')[1]);
    click('Cancel');
    fireEvent.click(all('Remove')[1]);
    click('Confirm');
    fireEvent.click(screen.getAllByLabelText('Remove criterion')[1]);
    click('Cancel');
    fireEvent.click(screen.getAllByLabelText('Remove criterion')[1]);
    click('Confirm');
    const { plan: sent } = await save();
    expect(sent.phases).toMatchObject([{ number: 1, files: [], verification: [] }]);
    expect(sent.successCriteria.map((c) => c.id)).toEqual(['SC1']);
    expect(sent.coverageMatrix).toEqual({ SC1: [1] });
  });

  it('gives an added criterion an unused id', async () => {
    show();
    fireEvent.click(screen.getAllByLabelText('Remove criterion')[0]);
    click('Confirm');
    fireEvent.click(button('+ Add Criterion'));
    const ids = screen.getAllByPlaceholderText<HTMLInputElement>('SC1').map((i) => i.value);
    expect(new Set(ids).size).toBe(2);
  });

  it('numbers a criterion after the highest SC id, ignoring other ids', () => {
    show({ ...plan, phases: [], successCriteria: [{ id: 'custom', category: '', description: '' }, { id: 'SC4', category: '', description: '' }] });
    expect(text('No phases defined.')).not.toBeNull();
    fireEvent.click(button('+ Add Criterion'));
    expect(screen.getAllByPlaceholderText<HTMLInputElement>('SC1').map((i) => i.value)).toEqual(['custom', 'SC4', 'SC5']);
    cleanup();
    show({ ...plan, phases: [{ ...plan.phases[1], dependencies: [] }], successCriteria: [] });
    expect(text('No success criteria available.')).not.toBeNull();
    expect(text('No success criteria defined.')).not.toBeNull();
  });

  it('reports duplicate phase numbers and the first of several bad dependencies', () => {
    const phase = { ...plan.phases[1], dependencies: [8, 9] };
    show({ ...plan, phases: [plan.phases[0], phase, { ...plan.phases[0], title: 'Again' }] });
    expect(text(/3 validation errors/)).not.toBeNull();
    expect(screen.getAllByText('Duplicate phase number 1')).not.toHaveLength(0);
    expect(text('Dependency 8 does not reference a known phase')).not.toBeNull();
    expect(text('Dependency 9 does not reference a known phase')).toBeNull();
  });

  it('edits one of several list entries, and clears a dependency being typed', () => {
    show({ ...plan, phases: [plan.phases[0], { ...plan.phases[1], files: ['a', 'b'], dependencies: [1, 1] }] });
    type(screen.getAllByPlaceholderText('path/to/file')[2], 'c');
    type(screen.getAllByPlaceholderText('phase number')[0], '');
    expect(screen.getAllByPlaceholderText<HTMLInputElement>('path/to/file').map((i) => i.value)).toEqual(['a.ts', 'a', 'c']);
    expect(screen.getAllByPlaceholderText<HTMLInputElement>('phase number').map((i) => i.value)).toEqual(['0', '1']);
  });

  it('reorders phases by dragging', async () => {
    show();
    const titles = () => screen.getAllByPlaceholderText<HTMLInputElement>('Phase title').map((i) => i.value);
    const handle = (i: number) => screen.getAllByLabelText('Drag to reorder phase')[i];
    const grab = (i: number) => {
      fireEvent.pointerDown(handle(i), { clientX: 0, clientY: 0, isPrimary: true, button: 0 });
      fireEvent.pointerMove(document, { clientX: 0, clientY: 30, isPrimary: true });
    };
    const settle = () => act(async () => void (await new Promise((r) => setTimeout(r, 60))));
    // Let go at once: no target yet.
    act(() => {
      grab(1);
      fireEvent.pointerUp(document);
    });
    await settle();
    expect(titles()).toEqual(['First', 'Second']);
    // jsdom has no layout, so the nearest phase is always the first one.
    grab(0);
    await settle();
    fireEvent.pointerUp(document);
    await settle();
    expect(titles()).toEqual(['First', 'Second']);
    grab(1);
    await settle();
    expect(handle(1).closest<HTMLElement>('.plan-editor-phase-card')!.style.opacity).toBe('0.4');
    fireEvent.pointerUp(document);
    await settle();
    expect(titles()).toEqual(['Second', 'First']);
  });

  it('stays open with the edits when saving fails', async () => {
    const onClose = show();
    backend({ save_plan: fail('locked') });
    await save();
    expect(text('locked')).not.toBeNull();
    expect(onClose).not.toHaveBeenCalled();
    click('Back to Edit');
    click('Close');
    expect(onClose).toHaveBeenCalled();
  });
});
