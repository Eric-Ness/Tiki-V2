import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('@tauri-apps/api/core', () => ({
  invoke: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('../../stores/projectsStore', () => ({
  useProjectsStore: { getState: () => ({ activeProjectId: 'p1' }) },
}));

import { invoke } from '@tauri-apps/api/core';
import { useBulkYoloStore } from '../../stores/bulkYoloStore';
import { dispatchNextBulkYolo } from '../bulkYoloDispatch';

beforeEach(() => {
  useBulkYoloStore.setState({ runByProject: {} });
  vi.mocked(invoke).mockClear();
});

describe('dispatchNextBulkYolo', () => {
  it('writes /tiki:yolo {N} to the run terminal when running', async () => {
    useBulkYoloStore.getState().startRun([42, 43], 'term-A');
    await dispatchNextBulkYolo('p1');
    expect(invoke).toHaveBeenCalledWith('write_terminal', {
      id: 'term-A',
      data: '/tiki:yolo 42\r',
    });
  });

  it('no-ops when no run exists', async () => {
    await dispatchNextBulkYolo('p1');
    expect(invoke).not.toHaveBeenCalled();
  });

  it('no-ops when status is paused', async () => {
    useBulkYoloStore.getState().startRun([1], 'term-A');
    useBulkYoloStore.getState().pause();
    await dispatchNextBulkYolo('p1');
    expect(invoke).not.toHaveBeenCalled();
  });
});

describe('dispatchNextBulkYolo: trouble', () => {
  it('sends nothing when the run has no terminal or nothing left', async () => {
    useBulkYoloStore.getState().startRun([1], '');
    await dispatchNextBulkYolo('p1');
    expect(invoke).not.toHaveBeenCalled();
  });

  it('marks the run failed when its terminal is gone', async () => {
    useBulkYoloStore.getState().startRun([7], 'term-A');
    vi.mocked(invoke).mockRejectedValueOnce('no such terminal');
    await dispatchNextBulkYolo('p1');
    const run = useBulkYoloStore.getState().runByProject.p1;
    expect(run?.status).toBe('failed');
    expect(run?.failures[0]).toMatchObject({ issueNumber: 7, reason: 'Failed to write to terminal term-A: no such terminal' });
  });
});
