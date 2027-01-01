// @vitest-environment jsdom
import { act, fireEvent, render, screen } from '@testing-library/react';
import type { ReactFlowProps } from '@xyflow/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@tauri-apps/api/core', async () => ({ invoke: (await import('./dom')).invoke }));

// jsdom has no layout, so React Flow draws no edges; read the ones it is given.
let flow: ReactFlowProps;
const drawn: ReactFlowProps[] = [];
vi.mock('@xyflow/react', async (original) => {
  const real = await original<typeof import('@xyflow/react')>();
  return { ...real, ReactFlow: (props: ReactFlowProps) => ((flow = props), drawn.push(props), (<real.ReactFlow {...props} />)) };
});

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

describe('DependencyGraph details', () => {
  const edge = (id: string) => flow.edges!.find((e) => e.id === id)!;
  const select = () => document.querySelector<HTMLSelectElement>('.dependency-graph-select')!;
  const pick = (version: string) => act(async () => void fireEvent.change(select(), { target: { value: version } }));
  const work = (number: number, status: string) => ({ type: 'issue', issue: { number }, status, createdAt: '' });

  it('follows a hovered node through shared and indirect links, and styles the edges', async () => {
    bodies[3] = 'Depends on #1 and related to #2';
    await show();
    fireEvent.click(screen.getByText('Critical Path'));
    expect(edge('e1-2')).toMatchObject({ animated: true, style: { strokeWidth: 3 } });
    expect(edge('e1-3')).toMatchObject({ animated: false, style: { opacity: 0.3 } });
    expect(edge('e2-3').style!.strokeDasharray).toBe('6 4');
    const hover = (n: number, on: boolean) => {
      fireEvent[on ? 'mouseEnter' : 'mouseLeave'](node(n));
      fireEvent[on ? 'mouseOver' : 'mouseOut'](node(n));
    };
    hover(1, true);
    expect(classes()).toEqual(['lineage-node', 'lineage-node', 'lineage-node']);
    hover(1, false);
    hover(2, true);
    expect(edge('e1-2').style).toMatchObject({ opacity: 1 });
    expect(edge('e1-3').style).toMatchObject({ opacity: 0.15 });
    delete bodies[3];
  });

  it('lists active releases first and keeps the order otherwise', async () => {
    backend({
      load_tiki_releases: [
        release('v4', [], { status: 'shipped' }), release('v3', [1]), release('v2', [], { status: 'shipped' }), release('v1', [2]), release('v0', [3]),
      ],
    });
    await show();
    expect([...select().options].map((o) => o.value)).toEqual(['v3', 'v1', 'v0', 'v4', 'v2']);
  });

  it('shows every status, colours each band by its most urgent one, and sizes nodes by phases', async () => {
    const phases = (n: number) => ({ phases: Array.from({ length: n }, (_, i) => ({ number: i + 1, status: 'pending' })) });
    useTikiStateStore.setState({
      activeWork: { 'issue:1': work(1, 'failed'), 'issue:2': work(2, 'planning') } as never,
      recentIssues: [{ number: 3, title: '', completedAt: '' }] as never,
    });
    delete bodies[2];
    backend({
      load_tiki_releases: [release('v1.0', [1, 2, 3, 4])],
      fetch_github_issue_by_number: ({ number }: { number: number }) =>
        issue(number, { state: number > 2 ? 'CLOSED' : 'OPEN', title: number === 1 ? 'A title that is far too long for one node' : 'T', labels: undefined as never }),
      get_plan: ({ issueNumber }: { issueNumber: number }) => phases([1, 1, 5, 9][issueNumber - 1]),
    });
    await show();
    expect([1, 2, 3, 4].map((n) => node(n).querySelector('.issue-node-status')!.textContent)).toEqual(['Failed', 'Pending', 'Completed', 'Closed']);
    expect([1, 2, 3, 4].map((n) => node(n).querySelector<HTMLElement>('.issue-node')!.style.minHeight)).toEqual(['50px', '50px', '75px', '90px']);
    expect(node(1).textContent).toContain('A title that is far too long...');
    const bands = [...document.querySelectorAll('.dependency-graph-swimlane')].map((b) => b.className);
    expect(bands.some((b) => b.includes('swimlane-failed'))).toBe(true);
    expect(bands.some((b) => b.includes('swimlane-pending'))).toBe(false);
  });

  it('animates the edge from finished work to running work', async () => {
    useTikiStateStore.setState({
      activeWork: { 'issue:2': { ...work(2, 'executing'), pipelineStep: 'EXECUTE' } } as never,
    });
    backend({ fetch_github_issue_by_number: ({ number }: { number: number }) => issue(number, { body: bodies[number], state: number === 1 ? 'CLOSED' : 'OPEN' }) });
    await show();
    expect(edge('e1-2').animated).toBe(true);
  });

  it('a plan with only some of its fields still opens its panel', async () => {
    const long = 'A title that does not fit in the panel header because it goes on';
    backend({
      fetch_github_issue_by_number: ({ number }: { number: number }) => issue(number, { title: long }),
      get_plan: ({ issueNumber }: { issueNumber: number }) =>
        issueNumber === 1 ? { successCriteria: [{ id: 'SC1', description: 'Alone' }] } : { coverageMatrix: {} },
    });
    await show();
    fireEvent.click(node(1));
    expect(text('Alone')).not.toBeNull();
    expect(document.querySelector('.graph-node-panel__title')!.textContent).toBe(`${long.slice(0, 46)}…`);
    fireEvent.click(node(2));
    expect(text('No success criteria for this issue.')).not.toBeNull();
  });

  it('a live plan change updates only its own node, and an unreadable plan keeps the last one', async () => {
    await show();
    const bump = (...n: number[]) => act(async () => n.forEach((x) => useTikiStateStore.getState().bumpPlanNonce(x)));
    const reads = calls('get_plan').length;
    await bump(77);
    expect(calls('get_plan')).toHaveLength(reads);
    backend({ get_plan: { phases: [{ number: 1, status: 'completed' }, { number: 2, status: 'completed' }, { number: 3, status: 'pending' }] } });
    await bump(1);
    expect(node(1).textContent).toContain('2/3');
    expect(node(3).textContent).not.toContain('/3');
    backend({ get_plan: fail('half written') });
    await bump(1);
    expect(node(1).textContent).toContain('2/3');
  });

  it('an older plan read that answers late is dropped', async () => {
    await show();
    const slow = deferred<unknown>();
    const plan = (done: string) => ({ phases: [{ number: 1, status: done }] });
    backend({ get_plan: () => slow.promise });
    await act(async () => useTikiStateStore.getState().bumpPlanNonce(1));
    backend({ get_plan: plan('completed') });
    await act(async () => useTikiStateStore.getState().bumpPlanNonce(1));
    await act(async () => slow.resolve(plan('pending')));
    expect(node(1).textContent).toContain('1/1');
  });

  it('a plan change without any release reads nothing', async () => {
    backend({ load_tiki_releases: [] });
    await show();
    await act(async () => useTikiStateStore.getState().bumpPlanNonce(1));
    expect(calls('get_plan')).toEqual([]);
  });

  it('shows a damaged plan as an error, but not for a release that was left', async () => {
    const damaged = { phases: [null] };
    backend({ load_tiki_releases: [release('v1.0', [1]), release('v2.0', [2])], get_plan: damaged });
    await show();
    expect(text(/^Error: /)).not.toBeNull();
    const slow = deferred<unknown>();
    backend({ get_plan: ({ issueNumber }: { issueNumber: number }) => (issueNumber === 2 ? slow.promise : null) });
    await pick('v2.0');
    await pick('v1.0');
    await act(async () => slow.resolve(damaged));
    expect(text(/^Error: /)).toBeNull();
    expect(node(1)).not.toBeNull();
  });

  it('an open panel keeps its number, without a title, when its issue leaves the release', async () => {
    await show();
    fireEvent.click(node(1));
    expect(document.querySelector('.graph-node-panel__title')!.textContent).toBe('Issue 1');
    backend({ load_tiki_releases: [release('v1.0', [2, 3])] });
    await act(async () => useTikiReleasesStore.setState({ releases: [] }));
    expect(document.querySelector('.graph-node-panel__issue')!.textContent).toBe('#1');
    expect(document.querySelector('.graph-node-panel__title')!.textContent).toBe('');
  });

  it('switching releases never draws an edge to an issue that is not loaded yet', async () => {
    bodies[1] = 'Depends on #5';
    backend({ load_tiki_releases: [release('v1.0', [1, 2]), release('v2.0', [5, 1])] });
    await show();
    fireEvent.click(screen.getByText('Critical Path'));
    drawn.length = 0;
    await pick('v2.0');
    delete bodies[1];
    expect(edge('e5-1')).toBeDefined();
    for (const { nodes, edges } of drawn) {
      const ids = nodes!.map((n) => n.id);
      for (const e of edges!) expect(ids).toEqual(expect.arrayContaining([e.source, e.target]));
    }
  });

  it('a slow release list of the previous project is ignored', async () => {
    const slow = deferred<unknown>();
    backend({ load_tiki_releases: ({ tikiPath }: { tikiPath: string }) => (tikiPath === '/p1/.tiki' ? slow.promise : [release('v7.0', [3])]) });
    await show();
    await act(async () => useProjectsStore.getState().setActiveProject('p2'));
    await act(async () => slow.resolve([release('v1.0', [1])]));
    expect(select().value).toBe('v7.0');
  });

  it('asks GitHub without a path when no project is open', async () => {
    setProjects(null, []);
    await show();
    expect(calls('fetch_github_issue_by_number')[0]).toEqual({ number: 1, projectPath: null });
  });
});
