/**
 * Helpers for tests that mount components in jsdom. A file that uses them needs
 * `// @vitest-environment jsdom` on its first line and:
 *
 *   vi.mock('@tauri-apps/api/core', async () => ({ invoke: (await import('./dom')).invoke }));
 */
import { cleanup, configure } from '@testing-library/react';
import { afterEach, beforeEach, vi } from 'vitest';
import {
  useProjectsStore,
  useTerminalStore,
  type GitHubIssue,
  type GitHubPullRequest,
  type TerminalTab,
} from '../../stores';

// The default wait of 1 s is too short on a busy machine; a passing wait ends at once.
configure({ asyncUtilTimeout: 10_000 });

type Handler = (args: Record<string, unknown>) => unknown;
let handlers: Record<string, unknown> = {};

/** Fake backend. An unhandled command resolves to null, as a Rust `()` does. */
export const invoke = vi.fn(async (cmd: string, args: Record<string, unknown> = {}) => {
  const h = handlers[cmd];
  return typeof h === 'function' ? (h as Handler)(args) : (h ?? null);
});

/** Set answers per command: a value, or a function of the arguments (throw to fail). */
export const backend = (answers: Record<string, unknown>) => {
  handlers = { ...handlers, ...answers };
};

/** Arguments of every call to one command. */
export const calls = (cmd: string) => invoke.mock.calls.filter(([c]) => c === cmd).map(([, a]) => a);

export const fail = (message: string) => () => {
  throw message;
};

/** A promise the test settles itself, for "still loading" and out-of-order answers. */
export function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}

export const issue = (number: number, extra: Partial<GitHubIssue> = {}): GitHubIssue => ({
  number, title: `Issue ${number}`, state: 'OPEN', labels: [], url: `https://gh/i/${number}`,
  createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z', ...extra,
});

export const pr = (number: number, extra: Partial<GitHubPullRequest> = {}): GitHubPullRequest =>
  ({
    number, title: `PR ${number}`, state: 'OPEN', labels: [], url: `https://gh/p/${number}`, isDraft: false,
    author: { login: 'ann' }, headRefName: 'feat', baseRefName: 'main', additions: 3, deletions: 1,
    createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z', ...extra,
  }) as GitHubPullRequest;

/** Make projects `p1`, `p2`… at `/p1`, `/p2`… and select one. */
export function setProjects(active: string | null = 'p1', ids = ['p1', 'p2']) {
  useProjectsStore.setState({
    projects: ids.map((id) => ({ id, name: `Project ${id}`, path: `/${id}`, createdAt: '' })) as never,
    activeProjectId: active,
  });
}

export function openTerminal(projectId = 'p1', id = 'term-1') {
  const tab = {
    id: `tab-${id}`, title: `Tab ${id}`, status: 'ready', activeTerminalId: id,
    splitRoot: { type: 'terminal', id: `leaf-${id}`, terminalId: id, status: 'ready' },
  } as unknown as TerminalTab;
  useTerminalStore.setState({
    tabsByProject: { [projectId]: [tab] },
    activeTabByProject: { [projectId]: tab.id },
  });
  return tab;
}

class NoopObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}

beforeEach(() => {
  handlers = {};
  invoke.mockClear();
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  // Browser APIs jsdom does not have.
  vi.stubGlobal('ResizeObserver', NoopObserver);
  vi.stubGlobal('IntersectionObserver', NoopObserver);
  Element.prototype.scrollIntoView = vi.fn();
  window.matchMedia = vi.fn((query: string) => ({
    matches: false, media: query, onchange: null, addEventListener() {}, removeEventListener() {},
    addListener() {}, removeListener() {}, dispatchEvent: () => false,
  })) as never;
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true, value: { writeText: vi.fn(async () => {}), readText: vi.fn(async () => '') },
  });
  window.open = vi.fn();
  window.confirm = vi.fn(() => true);
  // Components log every fetch and every handled failure.
  for (const level of ['log', 'warn', 'error'] as const) vi.spyOn(console, level).mockImplementation(() => {});
});

afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.useRealTimers();
});
