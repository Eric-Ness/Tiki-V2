// @vitest-environment jsdom
import { act, renderHook } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@tauri-apps/api/core', async () => ({ invoke: (await import('../../components/__tests__/dom')).invoke }));

import { backend, setProjects } from '../../components/__tests__/dom';
import type { WorkContext } from '../../components/work';
import { useLayoutStore, useTerminalStore, useToastStore } from '../../stores';
import { useCommandActions } from '../useCommandActions';
import { useElapsedTimer } from '../useElapsedTimer';
import { useLoadTimeDoctor } from '../useLoadTimeDoctor';
import { useStaleWorkDetection } from '../useStaleWorkDetection';

const toasts = () => useToastStore.getState().toasts.map((t) => t.message);
const NOW = new Date('2026-01-02T12:00:00Z');
const work = (createdAt: string, lastActivity?: string) =>
  ({ 'issue:1': { type: 'issue', issue: { number: 1 }, status: 'executing', createdAt, lastActivity } }) as Record<string, WorkContext>;

beforeEach(() => useToastStore.getState().clearAll());

it('useElapsedTimer ticks every second and clears without a start', () => {
  vi.useFakeTimers({ now: NOW });
  const { result, rerender } = renderHook(({ at }) => useElapsedTimer(at), {
    initialProps: { at: '2026-01-02T11:59:50Z' as string | null },
  });
  const first = result.current;
  act(() => void vi.advanceTimersByTime(5000));
  expect([first, result.current]).toEqual(['10s', '15s']);
  rerender({ at: null });
  expect(result.current).toBeNull();
});

describe('useStaleWorkDetection', () => {
  const OLD = '2026-01-01T00:00:00Z';
  const WARNING = 'Issue #1 has been executing for 36h with no activity';

  it.each([
    ['recovers', work(OLD, NOW.toISOString())],
    ['is removed', {}],
  ])('warns again when an issue that %s goes stale a second time', (_name, between) => {
    vi.useFakeTimers({ now: NOW });
    const stale = work(OLD);
    const { result, rerender } = renderHook(({ w }) => useStaleWorkDetection(w, 24), { initialProps: { w: stale } });
    expect(toasts()).toEqual([WARNING]);
    expect(result.current).toEqual({ 'issue:1': true });
    rerender({ w: between });
    rerender({ w: { ...stale } });
    expect(toasts()).toEqual([WARNING, WARNING]);
  });
});

describe('useLoadTimeDoctor', () => {
  it('a finding becomes a toast whose action opens the settings', async () => {
    backend({
      tiki_doctor: { releaseChecks: [], staleActivePlans: [{ issue: 42, planPath: 'x', newestTimestamp: null }] },
    });
    useLayoutStore.setState({ activeView: 'terminal' });
    await act(async () => void renderHook(() => useLoadTimeDoctor('/p1/.tiki')));
    const [toast] = useToastStore.getState().toasts;
    expect(toast.message).toContain('#42');
    expect(toast.action!.label).toBe('Open Diagnostics');
    toast.action!.onClick();
    expect(useLayoutStore.getState().activeView).toBe('settings');
  });
});

describe('useCommandActions', () => {
  it('works without a project: navigation, and typing into the default terminal', async () => {
    setProjects(null, []);
    useTerminalStore.setState({ tabsByProject: {}, activeTabByProject: {} });
    useTerminalStore.getState().addTab();
    const typed = vi.fn();
    backend({ write_terminal: typed });
    const { result } = renderHook(() => useCommandActions());
    const run = (id: string) => act(async () => void result.current.find((a) => a.id === id)!.execute());
    useLayoutStore.setState({ activeView: 'kanban' });
    await run('nav:terminal');
    expect(useLayoutStore.getState().activeView).toBe('terminal');
    await run('cmd:tiki-get');
    const id = useTerminalStore.getState().tabsByProject.default[0].activeTerminalId;
    expect(typed).toHaveBeenCalledWith(expect.objectContaining({ id }));
  });
});
