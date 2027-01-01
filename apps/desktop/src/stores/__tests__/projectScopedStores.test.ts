import { beforeEach, describe, expect, it, vi } from 'vitest';

const storage = vi.hoisted(() => {
  const map = new Map<string, string>();
  const localStorage = {
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => void map.set(k, v),
    removeItem: (k: string) => void map.delete(k),
  };
  vi.stubGlobal('window', { localStorage });
  return map;
});

import { useDetailStore } from '../detailStore';
import { useKanbanStore } from '../kanbanStore';
import { useProjectsStore } from '../projectsStore';

beforeEach(() => {
  storage.clear();
  useProjectsStore.setState({ projects: [], activeProjectId: null });
  useDetailStore.setState({ selectionByProject: {} });
  useKanbanStore.setState({ releaseFilterByProject: {}, orderByColumnByProject: {}, draggedCardId: null });
});

const use = (id: string | null) => useProjectsStore.setState({ activeProjectId: id });

describe('projectsStore', () => {
  const s = () => useProjectsStore.getState();

  it('selects the first project added and keeps it when more are added', () => {
    s().addProject('C:/a', 'A');
    s().addProject('C:/b', 'B');
    expect(s().projects.map((p) => p.name)).toEqual(['A', 'B']);
    expect(s().getActiveProject()?.path).toBe('C:/a');
  });

  it('removing the active project falls back to the first left, then to none', () => {
    s().addProject('C:/a', 'A');
    s().addProject('C:/b', 'B');
    const [a, b] = s().projects;
    s().removeProject(a.id);
    expect(s().activeProjectId).toBe(b.id);
    s().removeProject(b.id);
    expect(s().activeProjectId).toBeNull();
    expect(s().getActiveProject()).toBeUndefined();
  });

  it('removing another project keeps the selection', () => {
    s().addProject('C:/a', 'A');
    s().addProject('C:/b', 'B');
    const [a, b] = s().projects;
    s().removeProject(b.id);
    expect(s().activeProjectId).toBe(a.id);
  });

  it('stamps the framework version on one project only', () => {
    s().addProject('C:/a', 'A');
    s().addProject('C:/b', 'B');
    const [a, b] = s().projects;
    s().setProjectFrameworkVersion(b.id, '1.0.0', true);
    expect(s().projects[1]).toMatchObject({ frameworkVersion: '1.0.0', frameworkOutdated: true });
    expect(s().projects[0]).toEqual(a);
  });
});

describe('detailStore: one thing selected at a time, per project', () => {
  const s = () => useDetailStore.getState();
  const selected = (p: string) =>
    Object.entries(s().selectionByProject[p] ?? {}).filter(([, v]) => v !== null);

  it('each selection replaces the previous kind', () => {
    use('p1');
    s().setSelectedIssue(1);
    expect(selected('p1')).toEqual([['selectedIssue', 1]]);
    s().setSelectedPr(2);
    expect(selected('p1')).toEqual([['selectedPr', 2]]);
    s().setSelectedRelease('v1');
    expect(selected('p1')).toEqual([['selectedRelease', 'v1']]);
    s().setSelectedTikiRelease('v2');
    expect(selected('p1')).toEqual([['selectedTikiRelease', 'v2']]);
    s().setSelectedResearchDoc('a.md');
    expect(selected('p1')).toEqual([['selectedResearchDoc', 'a.md']]);
    s().clearSelection();
    expect(selected('p1')).toEqual([]);
  });

  it('projects keep separate selections; cleanup removes one', () => {
    use('p1');
    s().setSelectedIssue(1);
    use('p2');
    s().setSelectedIssue(2);
    s().cleanupProject('p1');
    expect(s().selectionByProject.p1).toBeUndefined();
    expect(selected('p2')).toEqual([['selectedIssue', 2]]);
  });
});

describe('kanbanStore', () => {
  const s = () => useKanbanStore.getState();

  it('uses the "default" project when none is open', () => {
    s().setReleaseFilter('v1');
    useDetailStore.getState().setSelectedIssue(3);
    expect(s().releaseFilterByProject).toEqual({ default: 'v1' });
    expect(useDetailStore.getState().selectionByProject.default.selectedIssue).toBe(3);
  });

  it('migrates old data with missing fields, and takes newer data as it is', async () => {
    const load = async (version: number, state: unknown) => {
      storage.set('tiki-kanban', JSON.stringify({ version, state }));
      await useKanbanStore.persist.rehydrate();
    };
    await load(1, {});
    expect(s().releaseFilterByProject).toEqual({ default: null });
    await load(2, {});
    expect(s().releaseFilterByProject).toEqual({});
    await load(99, { releaseFilterByProject: { p1: 'v9' }, orderByColumnByProject: { p1: { open: [4] } } });
    expect(s().orderByColumnByProject).toEqual({ p1: { open: [4] } });
  });

  it('filters and column orders are per project', () => {
    use('p1');
    s().setReleaseFilter('v1');
    s().setColumnOrder('open', [3, 1]);
    use('p2');
    s().setColumnOrder('open', [9]);
    expect(s().releaseFilterByProject).toEqual({ p1: 'v1' });
    expect(s().orderByColumnByProject).toEqual({ p1: { open: [3, 1] }, p2: { open: [9] } });
  });

  it('clearColumnOrder clears one column and is a no-op for an unordered one', () => {
    use('p1');
    s().setColumnOrder('open', [1]);
    s().setColumnOrder('plan', [2]);
    s().clearColumnOrder('open');
    expect(s().orderByColumnByProject.p1).toEqual({ plan: [2] });
    const before = s().orderByColumnByProject;
    s().clearColumnOrder('open');
    expect(s().orderByColumnByProject).toBe(before);
  });

  it('clearAllColumnOrders and cleanupProject leave other projects alone', () => {
    use('p1');
    s().setColumnOrder('open', [1]);
    s().setReleaseFilter('v1');
    use('p2');
    s().setColumnOrder('open', [2]);
    s().clearAllColumnOrders();
    expect(s().orderByColumnByProject).toEqual({ p1: { open: [1] } });
    s().cleanupProject('p1');
    expect(s().orderByColumnByProject).toEqual({});
    expect(s().releaseFilterByProject).toEqual({});
  });

  it('does not save the card being dragged', () => {
    s().setDraggedCard(7);
    expect(s().draggedCardId).toBe(7);
    expect(JSON.parse(storage.get('tiki-kanban')!).state).not.toHaveProperty('draggedCardId');
  });

  it('migrates v1 (one filter) and v2 (filters per project)', async () => {
    use('p1');
    storage.set('tiki-kanban', JSON.stringify({ version: 1, state: { releaseFilter: 'v0.9' } }));
    await useKanbanStore.persist.rehydrate();
    expect(s().releaseFilterByProject).toEqual({ p1: 'v0.9' });
    storage.set('tiki-kanban', JSON.stringify({ version: 2, state: { releaseFilterByProject: { p2: 'v2' } } }));
    await useKanbanStore.persist.rehydrate();
    expect(s().releaseFilterByProject).toEqual({ p2: 'v2' });
    expect(s().orderByColumnByProject).toEqual({});
  });
});
