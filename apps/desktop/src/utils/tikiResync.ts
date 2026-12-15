// Watcher-independent resync for the .tiki read path (#309).
//
// The Rust watcher is the fast path, but a missed event used to leave the
// display wrong until that file changed again. This driver re-reads on its own:
//
// - every `intervalMs` (15 s) it asks the backend for a cheap fingerprint of
//   .tiki (names/sizes/mtimes, plus a content hash of state.json) and reloads
//   only the parts whose fingerprint moved;
// - on window focus and when the document becomes visible it re-reads state
//   and releases unconditionally;
// - while a reload is failing (the stale marker), every poll retries it.
//
// Fingerprint responses carry a sequence number so a slow, older response can
// never overwrite the baseline set by a newer one.

export interface TikiFingerprint {
  exists: boolean;
  state: string;
  plans: string;
  releases: string;
  research: string;
}

export interface FingerprintDiff {
  state: boolean;
  plans: boolean;
  releases: boolean;
  research: boolean;
}

export const RESYNC_INTERVAL_MS = 15_000;

/** Which parts changed between two fingerprints. No baseline = everything. */
export function diffFingerprints(prev: TikiFingerprint | null, next: TikiFingerprint): FingerprintDiff {
  if (!prev || prev.exists !== next.exists) {
    return { state: true, plans: true, releases: true, research: true };
  }
  return {
    state: prev.state !== next.state,
    plans: prev.plans !== next.plans,
    releases: prev.releases !== next.releases,
    research: prev.research !== next.research,
  };
}

export function anyChanged(diff: FingerprintDiff): boolean {
  return diff.state || diff.plans || diff.releases || diff.research;
}

export type ResyncReason = "poll" | "focus" | "visibility";

export interface TikiResyncDeps {
  fetchFingerprint: () => Promise<TikiFingerprint>;
  /** Reload the parts flagged in `diff`. */
  reload: (diff: FingerprintDiff, reason: ResyncReason) => Promise<void> | void;
  /** Channels whose last reload failed; they are retried on every poll. */
  isStale: () => { state: boolean; releases: boolean; research: boolean };
}

/** The slice of `window` / `document` the driver needs (injectable for tests). */
export interface ResyncEnvironment {
  setInterval: (fn: () => void, ms: number) => unknown;
  clearInterval: (handle: unknown) => void;
  focusTarget?: Pick<EventTarget, "addEventListener" | "removeEventListener">;
  visibilityTarget?: Pick<EventTarget, "addEventListener" | "removeEventListener"> & {
    visibilityState?: string;
  };
}

export interface TikiResync {
  /** Run one check now. Resolves when any triggered reload has finished. */
  check: (reason: ResyncReason) => Promise<void>;
  stop: () => void;
}

export function startTikiResync(
  deps: TikiResyncDeps,
  env: ResyncEnvironment,
  intervalMs: number = RESYNC_INTERVAL_MS,
): TikiResync {
  let baseline: TikiFingerprint | null = null;
  let seq = 0;
  let appliedSeq = 0;
  let stopped = false;

  const check = async (reason: ResyncReason): Promise<void> => {
    if (stopped) return;
    const mySeq = ++seq;
    let next: TikiFingerprint;
    try {
      next = await deps.fetchFingerprint();
    } catch (e) {
      console.warn("tiki resync: fingerprint failed", e);
      // Can't tell what changed; on focus still re-read the essentials.
      if (reason !== "poll" && !stopped) {
        await deps.reload({ state: true, plans: false, releases: true, research: false }, reason);
      }
      return;
    }
    // A newer check already set the baseline: this response is stale.
    if (stopped || mySeq < appliedSeq) return;
    appliedSeq = mySeq;

    const diff = diffFingerprints(baseline, next);
    baseline = next;

    // Focus / visibility: always re-read state + releases (#309 fix 1).
    if (reason !== "poll") {
      diff.state = true;
      diff.releases = true;
    }
    // Retry whatever is currently failing.
    const stale = deps.isStale();
    if (stale.state) diff.state = true;
    if (stale.releases) diff.releases = true;
    if (stale.research) diff.research = true;

    if (anyChanged(diff)) {
      await deps.reload(diff, reason);
    }
  };

  const onFocus = () => {
    void check("focus");
  };
  const onVisibility = () => {
    if (env.visibilityTarget?.visibilityState === undefined || env.visibilityTarget.visibilityState === "visible") {
      void check("visibility");
    }
  };

  env.focusTarget?.addEventListener("focus", onFocus);
  env.visibilityTarget?.addEventListener("visibilitychange", onVisibility);
  const timer = env.setInterval(() => {
    void check("poll");
  }, intervalMs);
  // Establish the baseline right away (and catch anything that changed
  // between the initial load and now).
  void check("poll");

  return {
    check,
    stop: () => {
      stopped = true;
      env.clearInterval(timer);
      env.focusTarget?.removeEventListener("focus", onFocus);
      env.visibilityTarget?.removeEventListener("visibilitychange", onVisibility);
    },
  };
}
