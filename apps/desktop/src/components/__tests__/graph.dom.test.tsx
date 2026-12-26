// @vitest-environment jsdom
import { act, fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@tauri-apps/api/core', async () => ({ invoke: (await import('./dom')).invoke }));

import { backend, calls, deferred, fail, issue, setProjects } from './dom';
import { DependencyGraph } from '../dependencies/DependencyGraph';
import { useProjectsStore, useTikiReleasesStore, useTikiStateStore } from '../../stores';

const text = (t: string | RegExp) => screen.queryByText(t);
const release = (version: string, numbers: number[], extra = {}) => ({ version, status: 'active', issues: numbers.map((number) => ({ number, title: `Issue ${number}` })), createdAt: '', ...extra });
const node = (n: number) => document.querySelector<HTMLElement>(`.react-flow__node[data-id="${n}"]`)!;
const classes = () => [1, 2, 3].map((n) => /critical-path-node|lineage-node|dimmed-node/.exec(node(n).className)?.[0] ?? null);
const show = async () => {
  await act(async () => void render(<DependencyGraph />));
};
const bodies: Record<number, string> = { 2: 'Depends on #1' };

beforeEach(() => {
  setProjects();
  useTikiReleasesStore.setState({ releases: [] });
  useTikiStateStore.setState({ activeWork: {}, recentIssues: [], recentReleases: [], planNonces: {} });
  bodies[2] = 'Depends on #1';
  delete bodies[1];
  backend({
    load_tiki_releases: [release('v0.9', [], { status: 'shipped' }), release('v1.0', [1, 2, 3])],
    fetch_github_issue_by_number: ({ number }: { number: number }) =>
      issue(number, { body: bodies[number], labels: number === 1 ? ['a', 'b', 'c', 'd', 'e'].map((name, id) => ({ id, name, color: '000000' })) as never : [] }),
    get_plan: ({ issueNumber }: { issueNumber: number }) =>
      issueNumber === 1 ? { phases: [{ number: 1, status: 'completed' }, { number: 2, status: 'pending' }], coverageMatrix: { SC1: [1] }, successCriteria: [{ id: 'SC1', description: 'It works' }] } : null,
  });
});

describe('DependencyGraph', () => {
  it('draws the active release with status, progress and labels', async () => {
    useTikiStateStore.setState({
      activeWork: { 'issue:2': { type: 'issue', issue: { number: 2 }, status: 'executing', pipelineStep: 'EXECUTE', createdAt: '', phase: { current: 1, total: 3, status: 'executing' } } } as never,
    });
    await show();
    expect(document.querySelector<HTMLSelectElement>('.dependency-graph-select')!.value).toBe('v1.0');
    expect(node(1).textContent).toContain('1/2');
    expect(node(1).textContent).toContain('+1');
    expect(node(2).textContent).toContain('In Progress');
    expect(node(2).textContent).toContain('1/3');
    expect(node(3).textContent).toContain('Open');
  });

  it('highlights the critical path, and the lineage of a hovered node', async () => {
    await show();
    fireEvent.click(screen.getByText('Fit View'));
    expect(classes()).toEqual([null, null, null]);
    fireEvent.click(screen.getByText('Critical Path'));
    expect(classes()).toEqual(['critical-path-node', 'critical-path-node', 'dimmed-node']);
    fireEvent.mouseEnter(node(3));
    fireEvent.mouseOver(node(3));
    expect(classes()).toEqual(['dimmed-node', 'dimmed-node', 'lineage-node']);
    fireEvent.mouseLeave(node(3));
    fireEvent.mouseOut(node(3));
    expect(classes()[0]).toBe('critical-path-node');
  });

  it('warns about a cycle', async () => {
    bodies[1] = 'Depends on #2';
    await show();
    fireEvent.click(screen.getByText('Critical Path'));
    expect(text(/Circular dependency detected/)).not.toBeNull();
  });

  it('opens the criteria of a clicked node and refreshes them when the plan changes', async () => {
    await show();
    fireEvent.click(node(1));
    expect(text('It works')).not.toBeNull();
    backend({ get_plan: { phases: [], successCriteria: [{ id: 'SC1', description: 'Changed' }] } });
    await act(async () => useTikiStateStore.getState().bumpPlanNonce(1));
    expect(text('Changed')).not.toBeNull();
    fireEvent.click(node(3));
    expect(text('No success criteria for this issue.')).not.toBeNull();
    fireEvent.click(screen.getByLabelText('Close panel'));
    expect(document.querySelector('.graph-node-panel')).toBeNull();
  });

  it('an empty release never stays on "Loading", even when picked mid-load', async () => {
    const slow = deferred<unknown>();
    backend({ fetch_github_issue_by_number: () => slow.promise });
    await show();
    expect(text('Loading issue data...')).not.toBeNull();
    await act(async () => void fireEvent.change(document.querySelector('.dependency-graph-select')!, { target: { value: 'v0.9' } }));
    expect(text('Loading issue data...')).toBeNull();
    expect(text('No Issues')).not.toBeNull();
  });

  it('picks a release of the new project after a switch', async () => {
    await show();
    backend({ load_tiki_releases: [release('v7.0', [3])] });
    await act(async () => useProjectsStore.getState().setActiveProject('p2'));
    expect(document.querySelector<HTMLSelectElement>('.dependency-graph-select')!.value).toBe('v7.0');
    expect(node(3)).not.toBeNull();
    expect(text(/No dependency relationships/)).not.toBeNull();
  });

  it('still draws issues that GitHub or the plan file cannot provide, and shows an empty project', async () => {
    backend({ fetch_github_issue_by_number: fail('offline'), get_plan: fail('bad json') });
    await show();
    expect(node(1).textContent).toContain('Issue 1');
    backend({ load_tiki_releases: fail('x') });
    await act(async () => useTikiReleasesStore.setState({ releases: [] }));
    expect(node(1)).not.toBeNull();
    backend({ load_tiki_releases: [] });
    await act(async () => useProjectsStore.getState().setActiveProject('p2'));
    expect(text('No Releases')).not.toBeNull();
    expect(calls('load_tiki_releases').at(-1)).toEqual({ tikiPath: '/p2/.tiki', includeArchived: true });
  });
});
