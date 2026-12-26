import { create } from 'zustand';
import { persist } from 'zustand/middleware';
import { useProjectsStore } from './projectsStore';
import {
  createLeaf,
  firstLeafId,
  getTerminalIds,
  findLeafByTerminalId,
  regenerateLeafIds,
  removeFromTree,
  replaceInTree,
  updateLeafByTerminalId,
  type SplitDirection,
  type SplitNode,
  type SplitTreeNode,
  type TerminalLeaf,
} from './splitTree';

export type TerminalStatus = 'starting' | 'ready' | 'busy' | 'idle' | 'exited';

// Re-export split-tree types for legacy consumers.
export type { SplitDirection, TerminalLeaf, SplitNode, SplitTreeNode };

export interface TerminalTab {
  id: string;
  title: string;
  status: TerminalStatus;
  cwd?: string;
  splitRoot: SplitTreeNode;
  activeTerminalId: string;
  /** When true, tab was created in background and hasn't been viewed yet */
  backgroundMode?: boolean;
}

// Stable empty fallback for `tabsByProject[projectId] ?? EMPTY_TABS` selectors.
// MUST be a single module-level reference: inline `?? []` allocates a fresh
// array on every selector call, which makes useSyncExternalStore see a "new"
// snapshot and re-render forever (React 19 "Maximum update depth exceeded").
export const EMPTY_TABS: TerminalTab[] = [];

interface TerminalState {
  tabsByProject: Record<string, TerminalTab[]>;
  activeTabByProject: Record<string, string | null>;
  /**
   * issueNumber (as string) -> terminalId, per project. Records which terminal
   * an issue-scoped command was last dispatched to, so the detail panel can
   * offer a "Jump to terminal" action. Session-only: NOT persisted, because
   * partialize() regenerates every leaf's terminalId on reload, which would
   * make persisted associations point at dead IDs.
   */
  terminalByWorkIdByProject: Record<string, Record<string, string>>;
}

/**
 * Resolves an issue's recorded terminal association to a *live* terminal.
 * Returns null when there is no association OR the associated terminal no
 * longer exists in any tab (closed split / removed tab) — callers hide the
 * Jump-to-terminal affordance in both cases. Pure; exported for testing.
 */
export function resolveWorkTerminal(
  workMap: Record<string, string> | undefined,
  tabs: TerminalTab[],
  issueNumber: number,
): { tabId: string; terminalId: string } | null {
  const terminalId = workMap?.[String(issueNumber)];
  if (!terminalId) return null;
  for (const tab of tabs) {
    if (getTerminalIds(tab.splitRoot).includes(terminalId)) {
      return { tabId: tab.id, terminalId };
    }
  }
  return null;
}

interface TerminalActions {
  addTab: () => string;
  /** Creates a tab in the background without making it active (won't steal focus) */
  addTabInBackground: () => string;
  removeTab: (id: string) => void;
  setActiveTab: (id: string) => void;
  setActiveTerminal: (tabId: string, terminalId: string) => void;
  updateTabStatus: (id: string, status: TerminalStatus) => void;
  updateTabTitle: (id: string, title: string) => void;
  updateTabCwd: (id: string, cwd: string) => void;
  splitTerminal: (tabId: string, terminalId: string, direction: SplitDirection) => void;
  closeSplit: (tabId: string, terminalId: string) => void;
  updateSplitSizes: (tabId: string, nodeId: string, sizes: number[]) => void;
  setLastCommand: (terminalId: string, command: string) => void;
  /** Records that an issue-scoped command was dispatched to a terminal. */
  associateWorkTerminal: (issueNumber: number, terminalId: string) => void;
  cleanupProject: (projectId: string) => void;
}

type TerminalStore = TerminalState & TerminalActions;

// Counter for generating sequential terminal names
let tabCounter = 1;

const getProjectId = (): string => {
  return useProjectsStore.getState().activeProjectId ?? 'default';
};

const generateId = (): string => {
  return `terminal-${Date.now()}-${Math.random().toString(36).substring(2, 9)}`;
};

const generateSplitId = (): string => {
  return `split-${Date.now()}-${Math.random().toString(36).substring(2, 9)}`;
};

const generateTitle = (): string => {
  return `Terminal ${tabCounter++}`;
};

// Terminal focus function registry (not persisted, not reactive)
const terminalFocusFns = new Map<string, () => void>();

export const terminalFocusRegistry = {
  register: (terminalId: string, focusFn: () => void) => {
    terminalFocusFns.set(terminalId, focusFn);
  },
  unregister: (terminalId: string) => {
    terminalFocusFns.delete(terminalId);
  },
  focus: (terminalId: string) => {
    terminalFocusFns.get(terminalId)?.();
  },
};

// Terminal action function registry — out-of-band per-terminal actions
// that need to reach the xterm instance directly (e.g. clear scrollback).
// Mirrors terminalFocusRegistry: not persisted, not reactive, keyed by terminalId.
const terminalActionFns = new Map<string, { clear: () => void }>();

export const terminalActionsRegistry = {
  register: (terminalId: string, actions: { clear: () => void }) => {
    terminalActionFns.set(terminalId, actions);
  },
  unregister: (terminalId: string) => {
    terminalActionFns.delete(terminalId);
  },
  clear: (terminalId: string) => {
    terminalActionFns.get(terminalId)?.clear();
  },
};

const initialState: TerminalState = {
  tabsByProject: {},
  activeTabByProject: {},
  terminalByWorkIdByProject: {},
};

export const useTerminalStore = create<TerminalStore>()(
  persist(
    (set, _get) => ({
      ...initialState,

      addTab: () => {
        const projectId = getProjectId();
        const tabId = generateId();
        const terminalId = generateId();
        const projectPath = useProjectsStore.getState().getActiveProject()?.path;
        const newTab: TerminalTab = {
          id: tabId,
          title: generateTitle(),
          status: 'starting',
          cwd: projectPath,
          splitRoot: createLeaf(terminalId),
          activeTerminalId: terminalId,
        };
        set((state) => ({
          tabsByProject: {
            ...state.tabsByProject,
            [projectId]: [...(state.tabsByProject[projectId] ?? []), newTab],
          },
          activeTabByProject: {
            ...state.activeTabByProject,
            [projectId]: tabId,
          },
        }));
        return tabId;
      },

      addTabInBackground: () => {
        const projectId = getProjectId();
        const tabId = generateId();
        const terminalId = generateId();
        const projectPath = useProjectsStore.getState().getActiveProject()?.path;
        const newTab: TerminalTab = {
          id: tabId,
          title: generateTitle(),
          status: 'starting',
          cwd: projectPath,
          splitRoot: createLeaf(terminalId),
          activeTerminalId: terminalId,
          backgroundMode: true,
        };
        set((state) => ({
          tabsByProject: {
            ...state.tabsByProject,
            [projectId]: [...(state.tabsByProject[projectId] ?? []), newTab],
          },
          // Don't change activeTabByProject - keep current tab focused
        }));
        return tabId;
      },

      removeTab: (id) =>
        set((state) => {
          const projectId = getProjectId();
          const tabs = state.tabsByProject[projectId] ?? [];
          const activeTabId = state.activeTabByProject[projectId] ?? null;
          const newTabs = tabs.filter((t) => t.id !== id);

          // If removing the last tab, create a new one
          if (newTabs.length === 0) {
            const newTabId = generateId();
            const newTerminalId = generateId();
            const projectPath = useProjectsStore.getState().getActiveProject()?.path;
            const newTab: TerminalTab = {
              id: newTabId,
              title: generateTitle(),
              status: 'starting',
              cwd: projectPath,
              splitRoot: createLeaf(newTerminalId),
              activeTerminalId: newTerminalId,
            };
            return {
              tabsByProject: {
                ...state.tabsByProject,
                [projectId]: [newTab],
              },
              activeTabByProject: {
                ...state.activeTabByProject,
                [projectId]: newTabId,
              },
            };
          }

          // If removing the active tab, select the previous tab or the first one
          let newActiveId = activeTabId;
          if (activeTabId === id) {
            const removedIndex = tabs.findIndex((t) => t.id === id);
            const newIndex = Math.max(0, removedIndex - 1);
            newActiveId = newTabs[newIndex]?.id ?? newTabs[0]?.id ?? null;
          }

          return {
            tabsByProject: {
              ...state.tabsByProject,
              [projectId]: newTabs,
            },
            activeTabByProject: {
              ...state.activeTabByProject,
              [projectId]: newActiveId,
            },
          };
        }),

      setActiveTab: (id) =>
        set((state) => {
          const projectId = getProjectId();
          const tabs = state.tabsByProject[projectId] ?? [];
          return {
            activeTabByProject: {
              ...state.activeTabByProject,
              [projectId]: id,
            },
            // Clear backgroundMode when user views the tab
            tabsByProject: {
              ...state.tabsByProject,
              [projectId]: tabs.map((t) =>
                t.id === id && t.backgroundMode ? { ...t, backgroundMode: false } : t
              ),
            },
          };
        }),

      setActiveTerminal: (tabId, terminalId) =>
        set((state) => {
          const projectId = getProjectId();
          const tabs = state.tabsByProject[projectId] ?? [];
          return {
            tabsByProject: {
              ...state.tabsByProject,
              [projectId]: tabs.map((t) =>
                t.id === tabId ? { ...t, activeTerminalId: terminalId } : t
              ),
            },
          };
        }),

      updateTabStatus: (id, status) =>
        // Search every project: terminals of the hidden ones keep running (#296).
        set((state) => {
          const owner = Object.entries(state.tabsByProject).find(([, tabs]) => tabs.some((t) => t.id === id));
          if (!owner) return state;
          const [projectId, tabs] = owner;
          return {
            tabsByProject: {
              ...state.tabsByProject,
              [projectId]: tabs.map((t) => (t.id === id ? { ...t, status } : t)),
            },
          };
        }),

      updateTabTitle: (id, title) =>
        set((state) => {
          const projectId = getProjectId();
          const tabs = state.tabsByProject[projectId] ?? [];
          return {
            tabsByProject: {
              ...state.tabsByProject,
              [projectId]: tabs.map((t) =>
                t.id === id ? { ...t, title } : t
              ),
            },
          };
        }),

      updateTabCwd: (id, cwd) =>
        set((state) => {
          const projectId = getProjectId();
          const tabs = state.tabsByProject[projectId] ?? [];
          return {
            tabsByProject: {
              ...state.tabsByProject,
              [projectId]: tabs.map((t) =>
                t.id === id ? { ...t, cwd } : t
              ),
            },
          };
        }),

      splitTerminal: (tabId, terminalId, direction) =>
        set((state) => {
          const projectId = getProjectId();
          const tabs = state.tabsByProject[projectId] ?? [];
          const tab = tabs.find((t) => t.id === tabId);
          if (!tab) return state;

          const newTerminalId = generateId();
          const splitNode: SplitNode = {
            type: 'split',
            id: generateSplitId(),
            direction,
            // Keep the leaf itself: it holds the command to resume after a restart.
            children: [
              findLeafByTerminalId(tab.splitRoot, terminalId) ?? createLeaf(terminalId),
              createLeaf(newTerminalId),
            ],
            sizes: [50, 50],
          };

          const newSplitRoot = replaceInTree(tab.splitRoot, terminalId, splitNode);

          return {
            tabsByProject: {
              ...state.tabsByProject,
              [projectId]: tabs.map((t) =>
                t.id === tabId
                  ? { ...t, splitRoot: newSplitRoot, activeTerminalId: newTerminalId }
                  : t
              ),
            },
          };
        }),

      closeSplit: (tabId, terminalId) =>
        set((state) => {
          const projectId = getProjectId();
          const tabs = state.tabsByProject[projectId] ?? [];
          const tab = tabs.find((t) => t.id === tabId);
          if (!tab) return state;

          const newSplitRoot = removeFromTree(tab.splitRoot, terminalId);

          // If the tree is now empty (shouldn't happen), create a new terminal
          if (newSplitRoot === null) {
            const newTerminalId = generateId();
            return {
              tabsByProject: {
                ...state.tabsByProject,
                [projectId]: tabs.map((t) =>
                  t.id === tabId
                    ? {
                        ...t,
                        splitRoot: createLeaf(newTerminalId),
                        activeTerminalId: newTerminalId,
                      }
                    : t
                ),
              },
            };
          }

          // Update active terminal if we closed it
          let newActiveTerminalId = tab.activeTerminalId;
          if (tab.activeTerminalId === terminalId) {
            const remainingTerminals = getTerminalIds(newSplitRoot);
            newActiveTerminalId = remainingTerminals[0] ?? tab.activeTerminalId;
          }

          return {
            tabsByProject: {
              ...state.tabsByProject,
              [projectId]: tabs.map((t) =>
                t.id === tabId
                  ? { ...t, splitRoot: newSplitRoot, activeTerminalId: newActiveTerminalId }
                  : t
              ),
            },
          };
        }),

      updateSplitSizes: (tabId, nodeId, sizes) =>
        set((state) => {
          const projectId = getProjectId();
          const tabs = state.tabsByProject[projectId] ?? [];
          const tab = tabs.find((t) => t.id === tabId);
          if (!tab) return state;

          const updateSizes = (node: SplitTreeNode): SplitTreeNode => {
            if (node.type === 'terminal') return node;
            if (node.id === nodeId) {
              return { ...node, sizes };
            }
            return {
              ...node,
              children: node.children.map(updateSizes),
            };
          };

          return {
            tabsByProject: {
              ...state.tabsByProject,
              [projectId]: tabs.map((t) =>
                t.id === tabId ? { ...t, splitRoot: updateSizes(t.splitRoot) } : t
              ),
            },
          };
        }),

      setLastCommand: (terminalId, command) =>
        set((state) => {
          const newTabsByProject: Record<string, TerminalTab[]> = {};
          let anyChanged = false;
          for (const [projectId, tabs] of Object.entries(state.tabsByProject)) {
            newTabsByProject[projectId] = tabs.map((tab) => {
              const newSplitRoot = updateLeafByTerminalId(
                tab.splitRoot,
                terminalId,
                (leaf) => ({ ...leaf, lastCommand: command })
              );
              if (newSplitRoot !== tab.splitRoot) {
                anyChanged = true;
                return { ...tab, splitRoot: newSplitRoot };
              }
              return tab;
            });
          }
          return anyChanged ? { tabsByProject: newTabsByProject } : {};
        }),

      associateWorkTerminal: (issueNumber, terminalId) =>
        set((state) => {
          const projectId = getProjectId();
          return {
            terminalByWorkIdByProject: {
              ...state.terminalByWorkIdByProject,
              [projectId]: {
                ...(state.terminalByWorkIdByProject[projectId] ?? {}),
                [String(issueNumber)]: terminalId,
              },
            },
          };
        }),

      cleanupProject: (projectId) =>
        set((state) => {
          const { [projectId]: _removedTabs, ...remainingTabs } = state.tabsByProject;
          const { [projectId]: _removedActive, ...remainingActive } = state.activeTabByProject;
          const { [projectId]: _removedWorkMap, ...remainingWorkMap } =
            state.terminalByWorkIdByProject;
          return {
            tabsByProject: remainingTabs,
            activeTabByProject: remainingActive,
            terminalByWorkIdByProject: remainingWorkMap,
          };
        }),
    }),
    {
      name: 'tiki-terminals',
      version: 2,
      // Only persist tab metadata, not connection state.
      // Regenerate every leaf's terminalId on persist so the next load starts
      // with fresh IDs that can never collide with anything in the Rust
      // TerminalManager (PTY sessions don't survive process restart).
      partialize: (state) => {
        const serialized: Record<string, TerminalTab[]> = {};
        for (const [projectId, tabs] of Object.entries(state.tabsByProject)) {
          serialized[projectId] = tabs.map((t) => {
            const splitRoot = regenerateLeafIds(t.splitRoot, generateId);
            return {
              ...t,
              splitRoot,
              activeTerminalId: firstLeafId(splitRoot),
              status: 'starting' as TerminalStatus, // Reset status on reload
            };
          });
        }
        return {
          tabsByProject: serialized,
          activeTabByProject: state.activeTabByProject,
        };
      },
      migrate: (persistedState: unknown, version: number) => {
        if (version === 0 || version === 1) {
          // Migrate from flat {tabs, activeTabId} to project-keyed maps
          const old = persistedState as { tabs?: TerminalTab[]; activeTabId?: string | null };
          const projectId = useProjectsStore.getState().activeProjectId ?? 'default';
          const tabs = (old.tabs ?? []).map((tab) => ({
            ...tab,
            splitRoot: tab.splitRoot ?? createLeaf(tab.activeTerminalId || generateId()),
            activeTerminalId: tab.activeTerminalId || (tab.splitRoot?.type === 'terminal' ? tab.splitRoot.terminalId : generateId()),
          }));
          return {
            tabsByProject: { [projectId]: tabs },
            activeTabByProject: { [projectId]: old.activeTabId ?? null },
          };
        }
        return persistedState as TerminalState;
      },
    }
  )
);
