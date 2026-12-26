/**
 * Newer Node versions define their own `localStorage`, undefined unless Node was
 * started with a file for it. Vitest keeps globals that already exist, so it
 * hides jsdom's, and the persisted stores take theirs at import time. Runs
 * before each test file; does nothing outside jsdom.
 */
const { jsdom } = globalThis as { jsdom?: { window: Window } };
if (jsdom) {
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: jsdom.window.localStorage });
}

export {};
