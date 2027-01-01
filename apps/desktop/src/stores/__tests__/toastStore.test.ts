import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_NOTIFICATION_SETTINGS, useSettingsStore } from '../settingsStore';
import { useToastStore } from '../toastStore';

const s = () => useToastStore.getState();
const messages = () => s().toasts.map((t) => t.message);

beforeEach(() => {
  vi.useFakeTimers();
  s().clearAll();
  useSettingsStore.setState({ notifications: { ...DEFAULT_NOTIFICATION_SETTINGS, duration: 1000, maxVisible: 2 } });
});
afterEach(() => vi.useRealTimers());

describe('toastStore', () => {
  it('dismisses itself after its own duration, or the configured default', () => {
    s().addToast('default', 'info');
    s().addToast('long', 'error', 5000);
    vi.advanceTimersByTime(1000);
    expect(messages()).toEqual(['long']);
    vi.advanceTimersByTime(4000);
    expect(messages()).toEqual([]);
  });

  it('drops the oldest toast past the visible limit', () => {
    for (const m of ['a', 'b', 'c']) s().addToast(m, 'info');
    expect(messages()).toEqual(['b', 'c']);
    vi.advanceTimersByTime(1000);
    expect(messages()).toEqual([]);
  });

  it('shows nothing when notifications are off', () => {
    useSettingsStore.getState().updateNotifications({ enabled: false });
    expect(s().addToast('x', 'info')).toBe('');
    expect(messages()).toEqual([]);
  });

  it('updates in place, removes by id and keeps the action', () => {
    const onClick = vi.fn();
    const a = s().addToast('0%', 'info', 5000, { label: 'Undo', onClick });
    const b = s().addToast('other', 'info', 5000);
    s().updateToast(a, '50%');
    expect(messages()).toEqual(['50%', 'other']);
    expect(s().toasts[0].action?.label).toBe('Undo');
    s().removeToast(b);
    expect(messages()).toEqual(['50%']);
    s().removeToast('unknown');
    expect(messages()).toEqual(['50%']);
  });
});
