import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  useResearchStore,
  useTikiReleasesStore,
  useTikiStateStore,
  useTikiSyncStatusStore,
  useToastStore,
  isTikiDataStale,
  type TikiRelease,
} from '../../stores';
import type { WorkContext } from '../../components/work';
import {
  EMPTY_ACTIVE_WORK,
  bumpAllPlanNonces,
  resetTikiRequestTracking,
  runGuardedLoad,
  switchTikiProject,
  syncTikiStateStore,
  type TikiState,
} from '../tikiStateSync';
import {
  RESYNC_INTERVAL_MS,
  diffFingerprints,
  startTikiResync,
  type FingerprintDiff,
  type TikiFingerprint,
} from '../tikiResync';
import { invalidWorkLabel } from '../../components/sidebar/TikiSyncStatus';

// Desktop read-path recovery (#309): store clearing on project switch, per-entry
// error cards, request sequencing, stale marker, and the watcher-independent
// fingerprint poll / focus re-read.

const issue = (number: number): WorkContext => ({
  type: 'issue',
  issue: { number, title: `Issue ${number}` },
  status: 'executing',
  createdAt: '2026-12-01T00:00:00Z',
});

const stateWith = (...numbers: number[]): TikiState => ({
  schemaVersion: 1,
  activeWork: Object.fromEntries(numbers.map((n) => [`issue:${n}`, issue(n)])),
});

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const activeKeys = () => Object.keys(useTikiStateStore.getState().activeWork).sort();

beforeEach(() => {
  resetTikiRequestTracking();
  useTikiStateStore.setState({ activeWork: {}, recentIssues: [], recentReleases: [], planNonces: {} });
  useTikiSyncStatusStore.getState().reset();
  useTikiReleasesStore.getState().setReleases([]);
  useResearchStore.getState().setDocs([]);
  useToastStore.setState({ toasts: [] });
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('clearing the board', () => {
  it('a null state (no state.json) clears activeWork instead of keeping the old entries', () => {
    syncTikiStateStore(stateWith(1, 2));
    expect(activeKeys()).toEqual(['issue:1', 'issue:2']);
    syncTikiStateStore(null);
    expect(useTikiStateStore.getState().activeWork).toBe(EMPTY_ACTIVE_WORK);
  });

  it('switching to a project without state clears the board, releases and research', async () => {
    switchTikiProject('/proj/a');
    await runGuardedLoad('state', '/proj/a', async () => stateWith(1, 2), syncTikiStateStore);
    useTikiReleasesStore.getState().setReleases([{ version: 'v1' } as TikiRelease]);
    useResearchStore.getState().setDocs([{ filename: 'x.md' } as never]);
    expect(activeKeys()).toEqual(['issue:1', 'issue:2']);

    expect(switchTikiProject('/proj/b')).toBe(true);
    // Cleared immediately, before project B's read even returns...
    expect(activeKeys()).toEqual([]);
    expect(useTikiReleasesStore.getState().releases).toEqual([]);
    expect(useResearchStore.getState().docs).toEqual([]);
    // ...and B has no state.json.
    await runGuardedLoad('state', '/proj/b', async () => null, syncTikiStateStore);
    expect(activeKeys()).toEqual([]);
  });

  it('a slow read for the previous project cannot repopulate the board after a switch', async () => {
    switchTikiProject('/proj/a');
    const slowA = deferred<TikiState | null>();
    const pendingA = runGuardedLoad('state', '/proj/a', () => slowA.promise, syncTikiStateStore);

    switchTikiProject('/proj/b');
    await runGuardedLoad('state', '/proj/b', async () => null, syncTikiStateStore);

    slowA.resolve(stateWith(1));
    expect(await pendingA).toBe('discarded');
    expect(activeKeys()).toEqual([]);
  });

  it('re-announcing the same project (framework-version stamp) does not wipe the board', async () => {
    switchTikiProject('/proj/a');
    await runGuardedLoad('state', '/proj/a', async () => stateWith(1), syncTikiStateStore);
    expect(switchTikiProject('/proj/a')).toBe(false);
    expect(activeKeys()).toEqual(['issue:1']);
  });
});

describe('one malformed entry does not hide the others', () => {
  it('good entries reach the board and the bad one becomes an error card', () => {
    syncTikiStateStore({
      ...stateWith(1, 3),
      invalidWork: [
        { key: 'issue:2', error: 'unknown variant `exploding`', issueNumber: 2, title: 'Broken', status: 'exploding' },
        { key: 'release:v9', error: 'unknown variant `galaxy`', version: 'v9', workType: 'galaxy' },
      ],
    });
    expect(activeKeys()).toEqual(['issue:1', 'issue:3']);
    const invalid = useTikiSyncStatusStore.getState().invalidWork;
    expect(invalid.map((e) => e.key)).toEqual(['issue:2', 'release:v9']);
    expect(invalidWorkLabel(invalid[0])).toBe('#2 Broken');
    expect(invalidWorkLabel(invalid[1])).toBe('Release v9');
  });

  it('a clean reload clears the error cards', () => {
    syncTikiStateStore({ ...stateWith(1), invalidWork: [{ key: 'issue:2', error: 'bad' }] });
    syncTikiStateStore(stateWith(1, 2));
    expect(useTikiSyncStatusStore.getState().invalidWork).toEqual([]);
  });
});

describe('request sequencing', () => {
  it('an older response that resolves last is discarded', async () => {
    switchTikiProject('/p');
    const older = deferred<TikiState | null>();
    const newer = deferred<TikiState | null>();
    const first = runGuardedLoad('state', '/p', () => older.promise, syncTikiStateStore);
    const second = runGuardedLoad('state', '/p', () => newer.promise, syncTikiStateStore);

    newer.resolve(stateWith(2));
    expect(await second).toBe('applied');
    older.resolve(stateWith(1));
    expect(await first).toBe('discarded');
    expect(activeKeys()).toEqual(['issue:2']);
  });

  it('channels are sequenced independently', async () => {
    switchTikiProject('/p');
    const state = deferred<TikiState | null>();
    const pendingState = runGuardedLoad('state', '/p', () => state.promise, syncTikiStateStore);
    await runGuardedLoad('releases', '/p', async () => [] as TikiRelease[], () => {});
    state.resolve(stateWith(5));
    expect(await pendingState).toBe('applied');
  });
});

describe('reload failure: toast + stale marker', () => {
  it('marks the data stale and toasts once per failure streak, then clears on success', async () => {
    switchTikiProject('/p');
    await runGuardedLoad('state', '/p', async () => stateWith(1), syncTikiStateStore);

    const fail = () => Promise.reject(new Error('EBUSY: file held by another process'));
    expect(await runGuardedLoad('state', '/p', fail, syncTikiStateStore)).toBe('failed');
    expect(await runGuardedLoad('state', '/p', fail, syncTikiStateStore)).toBe('failed');

    const status = useTikiSyncStatusStore.getState();
    expect(isTikiDataStale(status)).toBe(true);
    expect(status.failures.state).toContain('EBUSY');
    const toasts = useToastStore.getState().toasts;
    expect(toasts).toHaveLength(1);
    expect(toasts[0].type).toBe('warning');
    // The last good data stays visible while stale.
    expect(activeKeys()).toEqual(['issue:1']);

    await runGuardedLoad('state', '/p', async () => stateWith(1, 2), syncTikiStateStore);
    expect(isTikiDataStale(useTikiSyncStatusStore.getState())).toBe(false);
    expect(activeKeys()).toEqual(['issue:1', 'issue:2']);
  });

  it('calls the caller error hook (recovery dialog) only for the latest request', async () => {
    switchTikiProject('/p');
    const onError = vi.fn();
    const older = deferred<TikiState | null>();
    const first = runGuardedLoad('state', '/p', () => older.promise, syncTikiStateStore, onError);
    await runGuardedLoad('state', '/p', async () => stateWith(1), syncTikiStateStore);
    older.reject(new Error('late failure'));
    expect(await first).toBe('discarded');
    expect(onError).not.toHaveBeenCalled();
    expect(isTikiDataStale(useTikiSyncStatusStore.getState())).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Resync driver
// ---------------------------------------------------------------------------

const fp = (over: Partial<TikiFingerprint> = {}): TikiFingerprint => ({
  exists: true,
  state: 's0',
  plans: 'p0',
  releases: 'r0',
  research: 'd0',
  ...over,
});

function fakeEnv() {
  const focus = new EventTarget();
  const visibility = Object.assign(new EventTarget(), { visibilityState: 'visible' });
  return {
    focus,
    visibility,
    env: {
      setInterval: (fn: () => void, ms: number) => setInterval(fn, ms),
      clearInterval: (h: unknown) => clearInterval(h as ReturnType<typeof setInterval>),
      focusTarget: focus,
      visibilityTarget: visibility,
    },
  };
}

const noStale = () => ({ state: false, releases: false, research: false });

describe('diffFingerprints', () => {
  it('flags only the parts that moved; no baseline or a vanished .tiki flags everything', () => {
    expect(diffFingerprints(fp(), fp({ plans: 'p1' }))).toEqual({
      state: false,
      plans: true,
      releases: false,
      research: false,
    });
    const all = { state: true, plans: true, releases: true, research: true };
    expect(diffFingerprints(null, fp())).toEqual(all);
    expect(diffFingerprints(fp(), { exists: false, state: '', plans: '', releases: '', research: '' })).toEqual(all);
  });
});

describe('fingerprint poll (watcher stopped)', () => {
  it('an edit to state.json made while the watcher is stopped is picked up within the poll interval', async () => {
    vi.useFakeTimers();
    // A "backend" with no watcher at all: the only way the frontend can see
    // the edit is the poll.
    let disk = { fingerprint: fp(), state: stateWith(1) };
    switchTikiProject('/p');
    const reloads: FingerprintDiff[] = [];
    const { env } = fakeEnv();
    const resync = startTikiResync(
      {
        fetchFingerprint: async () => disk.fingerprint,
        reload: async (diff) => {
          reloads.push(diff);
          if (diff.state) await runGuardedLoad('state', '/p', async () => disk.state, syncTikiStateStore);
        },
        isStale: noStale,
      },
      env,
    );
    await vi.advanceTimersByTimeAsync(0); // baseline check
    expect(activeKeys()).toEqual(['issue:1']);
    reloads.length = 0;

    // Nothing changed: a poll reads nothing.
    await vi.advanceTimersByTimeAsync(RESYNC_INTERVAL_MS);
    expect(reloads).toEqual([]);

    // Edit on disk, no watcher event.
    disk = { fingerprint: fp({ state: 's1' }), state: stateWith(1, 2) };
    await vi.advanceTimersByTimeAsync(RESYNC_INTERVAL_MS);
    expect(reloads).toEqual([{ state: true, plans: false, releases: false, research: false }]);
    expect(activeKeys()).toEqual(['issue:1', 'issue:2']);
    resync.stop();
  });

  it('a failing reload is retried on every poll until it succeeds', async () => {
    vi.useFakeTimers();
    switchTikiProject('/p');
    let broken = true;
    const { env } = fakeEnv();
    const resync = startTikiResync(
      {
        fetchFingerprint: async () => fp(),
        reload: async (diff) => {
          if (diff.state) {
            await runGuardedLoad(
              'state',
              '/p',
              () => (broken ? Promise.reject(new Error('locked')) : Promise.resolve(stateWith(7))),
              syncTikiStateStore,
            );
          }
        },
        isStale: () => ({
          state: 'state' in useTikiSyncStatusStore.getState().failures,
          releases: false,
          research: false,
        }),
      },
      env,
    );
    await vi.advanceTimersByTimeAsync(0);
    expect(isTikiDataStale(useTikiSyncStatusStore.getState())).toBe(true);

    broken = false;
    // Fingerprint unchanged, but the stale channel is retried anyway.
    await vi.advanceTimersByTimeAsync(RESYNC_INTERVAL_MS);
    expect(isTikiDataStale(useTikiSyncStatusStore.getState())).toBe(false);
    expect(activeKeys()).toEqual(['issue:7']);
    resync.stop();
  });

  it('focus and visibility re-read state and releases; a hidden document does not', async () => {
    vi.useFakeTimers();
    const reloads: Array<[FingerprintDiff, string]> = [];
    const { env, focus, visibility } = fakeEnv();
    const resync = startTikiResync(
      { fetchFingerprint: async () => fp(), reload: (d, r) => void reloads.push([d, r]), isStale: noStale },
      env,
    );
    await vi.advanceTimersByTimeAsync(0);
    reloads.length = 0;

    focus.dispatchEvent(new Event('focus'));
    await vi.advanceTimersByTimeAsync(0);
    expect(reloads).toEqual([[{ state: true, plans: false, releases: true, research: false }, 'focus']]);

    visibility.visibilityState = 'hidden';
    visibility.dispatchEvent(new Event('visibilitychange'));
    await vi.advanceTimersByTimeAsync(0);
    expect(reloads).toHaveLength(1);

    visibility.visibilityState = 'visible';
    visibility.dispatchEvent(new Event('visibilitychange'));
    await vi.advanceTimersByTimeAsync(0);
    expect(reloads.map(([, r]) => r)).toEqual(['focus', 'visibility']);

    resync.stop();
    focus.dispatchEvent(new Event('focus'));
    await vi.advanceTimersByTimeAsync(RESYNC_INTERVAL_MS * 2);
    expect(reloads).toHaveLength(2);
  });

  it('an older fingerprint response cannot overwrite a newer baseline', async () => {
    const answers = [deferred<TikiFingerprint>(), deferred<TikiFingerprint>(), deferred<TikiFingerprint>()];
    let call = 0;
    const reloads: FingerprintDiff[] = [];
    const { env } = fakeEnv();
    const resync = startTikiResync(
      {
        fetchFingerprint: () => answers[call++].promise,
        reload: (d) => void reloads.push(d),
        isStale: noStale,
      },
      { ...env, setInterval: () => 0, clearInterval: () => {} },
    );
    // call 0 = the baseline check started by startTikiResync.
    answers[0].resolve(fp());
    await new Promise((r) => setTimeout(r, 0)); // let the baseline settle
    reloads.length = 0;

    const older = resync.check('poll'); // call 1
    const newer = resync.check('poll'); // call 2
    answers[2].resolve(fp({ state: 's2' }));
    await newer;
    answers[1].resolve(fp({ state: 's1' }));
    await older;
    // Only the newer change was acted on; the older answer was dropped.
    expect(reloads).toEqual([{ state: true, plans: false, releases: false, research: false }]);
    resync.stop();
  });
});

describe('resync trouble', () => {
  const start = async (deps: Partial<Parameters<typeof startTikiResync>[0]>) => {
    vi.useFakeTimers();
    const reloads: Array<[FingerprintDiff, string]> = [];
    const { env } = fakeEnv();
    const resync = startTikiResync(
      { fetchFingerprint: async () => fp(), reload: (d, r) => void reloads.push([d, r]), isStale: noStale, ...deps },
      env,
    );
    await vi.advanceTimersByTimeAsync(0);
    reloads.length = 0;
    return { resync, reloads };
  };

  it('when the fingerprint fails, a poll reads nothing but focus still re-reads the essentials', async () => {
    const { resync, reloads } = await start({ fetchFingerprint: async () => Promise.reject(new Error('busy')) });
    await resync.check('poll');
    expect(reloads).toEqual([]);
    await resync.check('focus');
    expect(reloads).toEqual([[{ state: true, plans: false, releases: true, research: false }, 'focus']]);
    resync.stop();
    await resync.check('focus');
    expect(reloads).toHaveLength(1);
  });

  it('retries releases and research while they are stale', async () => {
    const { resync, reloads } = await start({ isStale: () => ({ state: false, releases: true, research: true }) });
    await resync.check('poll');
    expect(reloads).toEqual([[{ state: false, plans: false, releases: true, research: true }, 'poll']]);
    resync.stop();
  });
});

describe('bumpAllPlanNonces', () => {
  it('re-derives every tracked issue and every issue with a plan, but no release', () => {
    useTikiStateStore.setState({
      activeWork: { 'issue:1': issue(1), 'release:v1': { type: 'release', release: { version: 'v1' } } as unknown as WorkContext },
      planNonces: { 2: 4 },
    });
    bumpAllPlanNonces();
    expect(useTikiStateStore.getState().planNonces).toEqual({ 1: 1, 2: 5 });
  });
});

it('reads without a project are sequenced under their own key', async () => {
  switchTikiProject(null);
  await runGuardedLoad('state', null, async () => stateWith(6), syncTikiStateStore);
  expect(activeKeys()).toEqual(['issue:6']);
});
