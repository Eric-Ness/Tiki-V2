// @vitest-environment jsdom
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@tauri-apps/api/core', async () => ({ invoke: (await import('./dom')).invoke }));

import { backend, calls, deferred, fail, openTerminal, setProjects } from './dom';
import { CreateRepoDialog } from '../CreateRepoDialog';
import { SettingsPage } from '../settings';
import { DiagnosticsPanel } from '../settings/DiagnosticsPanel';
import { GreenfieldChecklist } from '../settings/GreenfieldChecklist';
import { WorkflowConfigSection } from '../settings/WorkflowConfigSection';
import { useLayoutStore, useProjectsStore, useSettingsStore, useTerminalStore, useToastStore } from '../../stores';

const text = (t: string | RegExp) => screen.queryByText(t);
const button = (name: string | RegExp) => screen.getByRole<HTMLButtonElement>('button', { name });
const click = (name: string | RegExp) => act(async () => void fireEvent.click(button(name)));
const toasts = () => useToastStore.getState().toasts.map((t) => t.message);
const switchTo = (id: string | null) => act(async () => useProjectsStore.getState().setActiveProject(id));
const set = (label: string, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });
const config = (command: string | null) => ({ config: { workflow: { tests: { enabled: true, command } }, custom: 1 }, warnings: ['custom'] });

beforeEach(() => {
  setProjects();
  useToastStore.setState({ toasts: [] });
  useTerminalStore.setState({ tabsByProject: {}, activeTabByProject: {}, terminalByWorkIdByProject: {} });
});

describe('SettingsPage', () => {
  it('writes every field to the store and each section resets on its own', async () => {
    backend({ read_tiki_config: fail('x'), tiki_doctor: fail('x'), check_greenfield_readiness: fail('x') });
    await act(async () => void render(<SettingsPage />));
    const defaults = structuredClone((({ terminal, appearance, workflow, github, notifications }) => ({ terminal, appearance, workflow, github, notifications }))(useSettingsStore.getState()));
    const fields: [string, string, () => unknown, unknown][] = [
      ['Default Shell', 'bash', () => useSettingsStore.getState().terminal.defaultShell, 'bash'],
      ['Font Size', '18', () => useSettingsStore.getState().terminal.fontSize, 18],
      ['Font Family', 'Mono', () => useSettingsStore.getState().terminal.fontFamily, 'Mono'],
      ['Scrollback Buffer', '500', () => useSettingsStore.getState().terminal.scrollbackBuffer, 500],
      ['Theme', 'light', () => useSettingsStore.getState().appearance.theme, 'light'],
      ['Sidebar Default Size', '20', () => useSettingsStore.getState().appearance.sidebarDefaultSize, 20],
      ['Detail Panel Default Size', '25', () => useSettingsStore.getState().appearance.detailDefaultSize, 25],
      ['Default Branch Strategy', 'auto', () => useSettingsStore.getState().workflow.defaultBranchStrategy, 'auto'],
      ['Default Claude Model', 'haiku', () => useSettingsStore.getState().workflow.defaultModel, 'haiku'],
      ['Default Planning Type', 'lite', () => useSettingsStore.getState().workflow.defaultPlanningType, 'lite'],
      ['Staleness Threshold', '9', () => useSettingsStore.getState().workflow.stalenessThresholdHours, 9],
      ['Issue Fetch Limit', '40', () => useSettingsStore.getState().github.issueFetchLimit, 40],
      ['Default Labels', 'bug, ,ui', () => useSettingsStore.getState().github.defaultLabels, ['bug', 'ui']],
      ['Background Poll Interval', '90', () => useSettingsStore.getState().github.pollIntervalSeconds, 90],
      ['Position', 'top-left', () => useSettingsStore.getState().notifications.position, 'top-left'],
      ['Auto-dismiss Duration', '7', () => useSettingsStore.getState().notifications.duration, 7000],
      ['Max Visible', '2', () => useSettingsStore.getState().notifications.maxVisible, 2],
    ];
    for (const [label, value, read, expected] of fields) {
      set(label, value);
      expect(read(), label).toEqual(expected);
    }
    for (const l of [/Auto-resume/, /Re-sync GitHub/]) fireEvent.click(screen.getByLabelText(l));
    fireEvent.click(button('Test Notification'));
    expect(toasts()).toEqual(['This is a test notification']);
    fireEvent.click(screen.getByLabelText('Enable toast notifications'));
    expect(button('Test Notification').disabled).toBe(true);
    const resets = screen.getAllByRole<HTMLButtonElement>('button', { name: 'Reset' });
    for (const r of resets) {
      fireEvent.click(r);
      expect(r.disabled).toBe(true);
    }
    expect(useSettingsStore.getState()).toMatchObject(defaults);
  });

  it('settings saved by an older version show the defaults of newer fields', async () => {
    backend({ read_tiki_config: fail('x'), tiki_doctor: fail('x'), check_greenfield_readiness: fail('x') });
    useSettingsStore.getState().updateGitHub({ focusRefresh: undefined, pollIntervalSeconds: undefined });
    await act(async () => void render(<SettingsPage />));
    expect(screen.getByLabelText<HTMLInputElement>(/Re-sync GitHub/).checked).toBe(true);
    expect(screen.getByLabelText<HTMLInputElement>('Background Poll Interval').value).toBe('0');
    useSettingsStore.getState().resetGitHub();
  });
});

describe('WorkflowConfigSection', () => {
  const show = async () => {
    await act(async () => void render(<WorkflowConfigSection />));
  };
  const command = () => screen.getByLabelText<HTMLInputElement>('Test Command Override');

  it('saves the edited config, keeping keys it does not know', async () => {
    backend({ read_tiki_config: config('npm test'), save_tiki_config: ({ config: c }: { config: unknown }) => ({ config: c, warnings: [] }) });
    await show();
    expect(text('custom')).not.toBeNull();
    expect(button('Save').disabled).toBe(true);
    set('Test Command Override', 'pnpm test');
    for (const l of ['Run tests after each phase', 'Run full suite before ship', 'Enable auto-heal', 'lint-error', 'Allow parallel phase execution']) fireEvent.click(screen.getByLabelText(l));
    fireEvent.click(screen.getByLabelText('other'));
    set('Test Timeout', '60');
    set('Max Heal Attempts', '2');
    set('Backup Retention', '5');
    await click('Save');
    expect(calls('save_tiki_config')).toMatchObject([{
      tikiPath: '/p1/.tiki',
      config: {
        custom: 1, backupRetention: 5,
        workflow: {
          tests: { command: 'pnpm test', runOnEachPhase: true, runBeforeShip: false, timeoutSeconds: 60 },
          autoHeal: { enabled: true, maxAttempts: 2, categories: ['build-error', 'type-error', 'test-failure', 'other'] },
          parallel: { enabled: false },
        },
      },
    }]);
    expect(toasts()).toEqual(['Workflow config saved']);
    expect(button('Save').disabled).toBe(true);
    fireEvent.click(screen.getByLabelText('Run tests'));
    expect(command().disabled).toBe(true);
    backend({ save_tiki_config: fail('read-only') });
    await click('Save');
    expect(toasts()[1]).toBe('Failed to save config: read-only');
  });

  it('blocks invalid numbers', async () => {
    backend({ read_tiki_config: config(null) });
    await show();
    fireEvent.click(screen.getByLabelText('Enable auto-heal'));
    set('Test Timeout', '0');
    set('Max Heal Attempts', '0');
    set('Backup Retention', '-1');
    expect(document.querySelectorAll('.settings-config-field-error')).toHaveLength(3);
    expect(button('Save').disabled).toBe(true);
  });

  it('never shows one project the config of another', async () => {
    const slow = deferred<unknown>();
    backend({ read_tiki_config: ({ tikiPath }: { tikiPath: string }) => (tikiPath === '/p1/.tiki' ? slow.promise : config('two')) });
    await show();
    await switchTo('p2');
    await act(async () => slow.resolve(config('one')));
    expect(command().value).toBe('two');
    // p1 cannot be read now: its form must not keep the values of p2.
    backend({ read_tiki_config: fail('bad json') });
    await switchTo('p1');
    expect(text('Failed to load config: bad json')).not.toBeNull();
    expect(screen.queryByRole('button', { name: 'Save' })).toBeNull();
  });

  it('a config that fails to load after a switch does not hide the new form', async () => {
    const slow = deferred<unknown>();
    backend({ read_tiki_config: ({ tikiPath }: { tikiPath: string }) => (tikiPath === '/p1/.tiki' ? slow.promise.then(fail('late')) : config('two')) });
    await show();
    await switchTo('p2');
    await act(async () => slow.resolve(null));
    expect(command().value).toBe('two');
    expect(text(/Failed to load/)).toBeNull();
  });

  it('answers without a warnings list mean no warnings', async () => {
    const bare = { config: config('npm test').config };
    backend({ read_tiki_config: bare, save_tiki_config: bare });
    await show();
    set('Test Command Override', 'x');
    await click('Save');
    expect(command().value).toBe('npm test');
    expect(text('custom')).toBeNull();
  });

  it('a save that ends after a switch does not replace the new form', async () => {
    const saving = deferred<unknown>();
    backend({ read_tiki_config: ({ tikiPath }: { tikiPath: string }) => config(tikiPath), save_tiki_config: () => saving.promise });
    await show();
    set('Test Command Override', 'edited');
    await click('Save');
    await switchTo('p2');
    await act(async () => saving.resolve(config('edited')));
    expect(command().value).toBe('/p2/.tiki');
  });
});

describe('DiagnosticsPanel', () => {
  const report = (extra = {}) => ({
    frameworkVersion: '1.1.3', stateValid: true, schemaVersion: 1, activeWorkCount: 2, releaseChecks: [], recentReleasesMissingJson: [],
    reconcilerHookInstalled: true, unresolvedScriptPaths: [], copyInstallDetected: true, unverifiedShippedCriteria: [], staleActivePlans: [],
    legacyArtifacts: { legacyCommandFiles: [], orphanedStateView: false }, workflowFindings: { total: 0, byKind: {}, recent: [] }, ...extra,
  });
  const show = async (r: unknown) => {
    backend({ tiki_doctor: r });
    await act(async () => void render(<DiagnosticsPanel />));
  };

  it('lists the findings and runs a fix, then checks again', async () => {
    await show(report({
      staleActivePlans: [{ issue: 5, planPath: '.tiki/plans/issue-5.json', newestTimestamp: '2026-01-01' }, { issue: 6, planPath: 'p6' }],
      unverifiedShippedCriteria: [{ issue: 7, id: 'SC1', description: 'x'.repeat(90) }, { issue: 7, id: 'SC2', description: 'short' }],
      workflowFindings: { total: 9, byKind: { 'dropped-step': 9 }, recent: [{ kind: 'dropped-step', ts: '2026-01-01T00:00:00Z', command: 'ship', workId: 'issue:5', step: 'SHIP', detail: 'm' }] },
    }));
    expect(text('warnings')).not.toBeNull();
    expect(text(/#5 — .*last touched 2026-01-01/)).not.toBeNull();
    expect(text(/x{80}…/)).not.toBeNull();
    expect(text(/newest 1 of 9/)).not.toBeNull();
    expect(text('2026-01-01 dropped-step issue:5 /tiki:ship SHIP — m')).not.toBeNull();
    backend({ tiki_doctor: report() });
    await click('Archive stale plans');
    expect(calls('archive_stale_plans')).toEqual([{ tikiPath: '/p1/.tiki' }]);
    expect(text('warnings')).toBeNull();
    expect(calls('tiki_doctor')).toHaveLength(2);
  });

  it('reports a failed fix, a failed check, and no project', async () => {
    await show(report({ staleActivePlans: [{ issue: 5, planPath: 'p' }] }));
    backend({ archive_stale_plans: fail('locked') });
    await click('Archive stale plans');
    expect(text(/locked/)).not.toBeNull();
    backend({ tiki_doctor: fail('no .tiki') });
    await click('Refresh');
    expect(text(/Failed to run diagnostics: no \.tiki/)).not.toBeNull();
    await switchTo(null);
    expect(text('Open a project to run diagnostics.')).not.toBeNull();
  });

  it('a fix that ends after a switch does not check the old project again', async () => {
    await show(report({ staleActivePlans: [{ issue: 5, planPath: 'p' }] }));
    const fixing = deferred<null>();
    backend({ archive_stale_plans: () => fixing.promise });
    await click('Archive stale plans');
    await switchTo('p2');
    const before = calls('tiki_doctor').length;
    await act(async () => fixing.resolve(null));
    expect(calls('tiki_doctor')).toHaveLength(before);
  });

  it('a check that fails after a switch does not hide the new report', async () => {
    const slow = deferred<unknown>();
    await show(({ tikiPath }: { tikiPath: string }) => (tikiPath === '/p1/.tiki' ? slow.promise.then(fail('late')) : report({ frameworkVersion: 'two' })));
    await switchTo('p2');
    await act(async () => slow.resolve(null));
    expect(text('two')).not.toBeNull();
    expect(text(/late/)).toBeNull();
  });

  it('starts checking when a project opens, and shows unknown versions as a dash', async () => {
    setProjects(null);
    await show(report({ frameworkVersion: null, schemaVersion: null }));
    expect(calls('tiki_doctor')).toEqual([]);
    await switchTo('p1');
    expect(screen.queryAllByText('—')).toHaveLength(2);
  });

  it('ignores a late report for the previous project', async () => {
    const slow = deferred<unknown>();
    await show(({ tikiPath }: { tikiPath: string }) => (tikiPath === '/p1/.tiki' ? slow.promise : report({ frameworkVersion: 'two' })));
    await switchTo('p2');
    await act(async () => slow.resolve(report({ frameworkVersion: 'one' })));
    expect(text('two')).not.toBeNull();
  });
});

describe('GreenfieldChecklist', () => {
  const readiness = (value: boolean, extra = {}) => ({ frameworkInstalled: value, stateSeeded: value, isGitRepo: value, hasRemote: value, ghAuthenticated: value, hasGitignore: value, ...extra });
  const row = (label: string) => screen.getByText(label).closest('li')!.querySelector('button')!;
  const fix = (label: string) => act(async () => void fireEvent.click(row(label)));
  const show = async (r: unknown) => {
    backend({ check_greenfield_readiness: r });
    await act(async () => void render(<><GreenfieldChecklist /><CreateRepoDialog /></>));
  };

  it('fixes each gap with its command and checks again', async () => {
    await show(readiness(false));
    for (const l of ['Tiki framework installed', 'State initialized', 'Git repository', '.gitignore present']) await fix(l);
    expect(['install_framework', 'init_tiki_project', 'git_init'].map((c) => calls(c).length)).toEqual([1, 2, 1]);
    expect(calls('check_greenfield_readiness')).toHaveLength(5);
    backend({ git_init: fail('no git') });
    await fix('Git repository');
    expect(toasts().at(-1)).toBe('Git repository — fix failed: no git');
    backend({ check_greenfield_readiness: readiness(true) });
    await click('Re-check');
    expect(text('ready')).not.toBeNull();
  });

  it('hands sign-in to the terminal, and signs in before creating a remote', async () => {
    await show(readiness(false));
    await fix('GitHub CLI authenticated');
    expect(toasts()).toEqual(['Open a terminal first']);
    act(() => void openTerminal());
    await fix('GitHub remote');
    expect(toasts()).toContain('Authenticate with GitHub first');
    expect(calls('write_terminal')).toEqual([{ id: 'term-1', data: 'gh auth login\n' }]);
    expect(useLayoutStore.getState().activeView).toBe('terminal');
  });

  it('asks for the visibility before creating a remote; cancelling does nothing', async () => {
    openTerminal();
    await show(readiness(false, { ghAuthenticated: true }));
    await fix('GitHub remote');
    await click('Cancel');
    expect(calls('write_terminal')).toEqual([]);
    await fix('GitHub remote');
    await act(async () => void fireEvent.click(screen.getByText('Public')));
    await waitFor(() => expect(calls('write_terminal')).toEqual([{ id: 'term-1', data: 'gh repo create --source=. --remote=origin --public\n' }]));
  });

  it('a terminal that cannot be written to counts as none', async () => {
    openTerminal();
    backend({ write_terminal: fail('closed') });
    await show(readiness(false));
    await fix('GitHub CLI authenticated');
    expect(toasts()).toEqual(['Open a terminal first']);
  });

  it('a check or fix that ends after a switch leaves the new project alone', async () => {
    const slow = deferred<unknown>();
    const broken = deferred<unknown>();
    backend({ git_init: () => slow.promise });
    await show(({ projectPath }: { projectPath: string }) => (projectPath === '/p1' ? readiness(false) : readiness(true)));
    await fix('Git repository');
    await switchTo('p2');
    const before = calls('check_greenfield_readiness').length;
    await act(async () => slow.resolve(null));
    expect(calls('check_greenfield_readiness')).toHaveLength(before);

    const late = deferred<unknown>();
    backend({ check_greenfield_readiness: ({ projectPath }: { projectPath: string }) => (projectPath === '/p1' ? late.promise : broken.promise.then(fail('late'))) });
    await switchTo('p1');
    await switchTo('p2');
    await act(async () => late.resolve(readiness(false)));
    expect(text('Checking readiness…')).not.toBeNull();
    backend({ check_greenfield_readiness: readiness(true) });
    await switchTo('p1');
    await act(async () => broken.resolve(null));
    expect(text('ready')).not.toBeNull();
  });

  it('shows a failed check and no project', async () => {
    await show(fail('denied'));
    expect(text(/Failed to run readiness check: denied/)).not.toBeNull();
    await switchTo(null);
    expect(text('Open a project to run the readiness check.')).not.toBeNull();
  });
});
