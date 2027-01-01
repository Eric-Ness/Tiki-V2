import { beforeEach, describe, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({
  check: vi.fn(), ask: vi.fn(), message: vi.fn(), relaunch: vi.fn(),
  addToast: vi.fn(() => 'toast-1'), updateToast: vi.fn(),
}));
vi.mock('@tauri-apps/plugin-updater', () => ({ check: m.check }));
vi.mock('@tauri-apps/plugin-dialog', () => ({ ask: m.ask, message: m.message }));
vi.mock('@tauri-apps/plugin-process', () => ({ relaunch: m.relaunch }));
vi.mock('../../stores', () => ({
  useToastStore: { getState: () => ({ addToast: m.addToast, updateToast: m.updateToast }) },
}));

import { checkForAppUpdates } from '../updater';

type Event = { event: string; data: { contentLength?: number; chunkLength?: number } };
const update = (events: Event[] = []) => ({
  version: '2.0.0',
  body: 'notes',
  downloadAndInstall: vi.fn(async (cb: (e: Event) => void) => events.forEach(cb)),
});

beforeEach(() => vi.clearAllMocks());

describe('checkForAppUpdates', () => {
  it('says "latest version" only when the user asked', async () => {
    m.check.mockResolvedValue(null);
    await checkForAppUpdates(false);
    expect(m.message).not.toHaveBeenCalled();
    await checkForAppUpdates(true);
    expect(m.message).toHaveBeenCalledOnce();
  });

  it('"Later" installs nothing', async () => {
    const u = update();
    m.check.mockResolvedValue(u);
    m.ask.mockResolvedValue(false);
    await checkForAppUpdates(false);
    expect(u.downloadAndInstall).not.toHaveBeenCalled();
    expect(m.relaunch).not.toHaveBeenCalled();
  });

  it('asks without notes when the release has none', async () => {
    m.check.mockResolvedValue({ ...update(), body: undefined });
    m.ask.mockResolvedValue(false);
    await checkForAppUpdates(false);
    expect(m.ask.mock.calls[0][0]).toBe('Version 2.0.0 is available!\n\n');
  });

  it('reports download progress, then relaunches', async () => {
    m.check.mockResolvedValue(
      update([
        { event: 'Started', data: { contentLength: 200 } },
        { event: 'Progress', data: { chunkLength: 50 } },
        { event: 'Progress', data: { chunkLength: 150 } },
        { event: 'Finished', data: {} },
      ]),
    );
    m.ask.mockResolvedValue(true);
    await checkForAppUpdates(false);
    expect(m.updateToast.mock.calls.map((c) => c[1])).toEqual([
      'Downloading update v2.0.0... 25%',
      'Downloading update v2.0.0... 100%',
      'Installing update v2.0.0...',
    ]);
    expect(m.relaunch).toHaveBeenCalledOnce();
  });

  it('shows no percentage when the size is unknown', async () => {
    m.check.mockResolvedValue(update([{ event: 'Started', data: {} }, { event: 'Progress', data: { chunkLength: 5 } }]));
    m.ask.mockResolvedValue(true);
    await checkForAppUpdates(false);
    expect(m.updateToast).not.toHaveBeenCalled();
  });

  it('a failed check shows an error toast instead of throwing', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    m.check.mockRejectedValue(new Error('offline'));
    await checkForAppUpdates(false);
    expect(m.addToast).toHaveBeenCalledWith('Update failed: Error: offline', 'error', 8000);
  });
});
