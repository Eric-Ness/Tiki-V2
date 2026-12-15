import { create } from 'zustand';

/**
 * An `activeWork` entry the backend could not parse (#309). Returned by
 * `get_state` in `invalidWork` so the sidebar can show an error card for it
 * while every other entry still renders.
 */
export interface InvalidWorkEntry {
  key: string;
  error: string;
  workType?: string;
  issueNumber?: number;
  title?: string;
  version?: string;
  status?: string;
}

/** Which `.tiki` read failed. */
export type SyncChannel = 'state' | 'releases' | 'research';

interface TikiSyncStatusState {
  /** Last error per channel whose most recent reload failed. Empty = fresh. */
  failures: Partial<Record<SyncChannel, string>>;
  invalidWork: InvalidWorkEntry[];
  warnings: string[];
}

interface TikiSyncStatusActions {
  setFailure: (channel: SyncChannel, error: string) => void;
  clearFailure: (channel: SyncChannel) => void;
  setInvalidWork: (invalidWork: InvalidWorkEntry[], warnings: string[]) => void;
  reset: () => void;
}

// Stable empties: selectors returning these never hand React a fresh ref.
export const EMPTY_INVALID_WORK: InvalidWorkEntry[] = [];
export const EMPTY_WARNINGS: string[] = [];

const initialState: TikiSyncStatusState = {
  failures: {},
  invalidWork: EMPTY_INVALID_WORK,
  warnings: EMPTY_WARNINGS,
};

/**
 * Freshness of the `.tiki` read path (#309): which reloads are failing (the
 * "stale" marker) and which activeWork entries didn't parse.
 */
export const useTikiSyncStatusStore = create<TikiSyncStatusState & TikiSyncStatusActions>()((set) => ({
  ...initialState,

  setFailure: (channel, error) =>
    set((s) => ({ failures: { ...s.failures, [channel]: error } })),

  clearFailure: (channel) =>
    set((s) => {
      if (!(channel in s.failures)) return s;
      const next = { ...s.failures };
      delete next[channel];
      return { failures: next };
    }),

  setInvalidWork: (invalidWork, warnings) =>
    set({
      invalidWork: invalidWork.length > 0 ? invalidWork : EMPTY_INVALID_WORK,
      warnings: warnings.length > 0 ? warnings : EMPTY_WARNINGS,
    }),

  reset: () => set(initialState),
}));

/** True when any `.tiki` reload is currently failing. */
export function isTikiDataStale(state: { failures: Partial<Record<SyncChannel, string>> }): boolean {
  return Object.keys(state.failures).length > 0;
}
