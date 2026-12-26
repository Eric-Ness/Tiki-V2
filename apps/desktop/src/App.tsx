import { useCallback, useEffect, useRef, useState, lazy, Suspense } from "react";
import { invoke } from "@tauri-apps/api/core";
import { getVersion } from "@tauri-apps/api/app";
import { Panel, Separator, Group } from "react-resizable-panels";
import { MotionConfig } from "framer-motion";
import { checkForAppUpdates } from "./utils/updater";
import { ProjectsSection } from "./components/sidebar/ProjectsSection";
import { IssuesSection } from "./components/sidebar/IssuesSection";
import { PullRequestsSection } from "./components/sidebar/PullRequestsSection";
import { ReleasesSection } from "./components/sidebar/ReleasesSection";
import { ResearchSection } from "./components/sidebar/ResearchSection";
import { StateSection } from "./components/sidebar/StateSection";
import { ClaudeUsageSection } from "./components/sidebar/ClaudeUsageSection";
import { TikiSyncStatus } from "./components/sidebar/TikiSyncStatus";
import { TerminalPane } from "./components/terminal";
// DetailEmptyState stays eager (tiny, shown instantly when nothing is selected).
// The real detail panels are lazy (#263): they pull MarkdownRenderer → react-markdown
// + highlight.js (the 'markdown' chunk), deferred until a detail is first opened.
import { DetailEmptyState } from "./components/detail";
const IssueDetail = lazy(() => import("./components/detail").then((m) => ({ default: m.IssueDetail })));
const PullRequestDetail = lazy(() => import("./components/detail").then((m) => ({ default: m.PullRequestDetail })));
const ReleaseDetail = lazy(() => import("./components/detail").then((m) => ({ default: m.ReleaseDetail })));
const TikiReleaseDetail = lazy(() => import("./components/detail").then((m) => ({ default: m.TikiReleaseDetail })));
const ResearchDetail = lazy(() => import("./components/detail").then((m) => ({ default: m.ResearchDetail })));
import { CenterTabs } from "./components/layout/CenterTabs";
// Lazy-loaded, first-visit-gated views (#263): their chunks (graph/dnd) load only
// when the user first navigates to them. TerminalPane stays eager — it's the default
// view and must stay mounted to keep PTYs alive.
const KanbanBoard = lazy(() => import("./components/kanban").then((m) => ({ default: m.KanbanBoard })));
const DependencyGraph = lazy(() =>
  import("./components/dependencies/DependencyGraph").then((m) => ({ default: m.DependencyGraph }))
);
const SettingsPage = lazy(() => import("./components/settings").then((m) => ({ default: m.SettingsPage })));
import { ToastContainer } from "./components/ui/ToastContainer";
import { BulkActionToolbar } from "./components/BulkActionToolbar";
import { BulkYoloDialog } from "./components/BulkYoloDialog";
import { CreateRepoDialog } from "./components/CreateRepoDialog";
import { CommandPalette, ErrorBoundary, KeyboardShortcuts } from "./components/ui";
import { useCommandActions, useStaleWorkDetection, useTikiFileSync, useGithubFreshness, useBulkYoloCascade } from "./hooks";
import { StateRecoveryDialog } from "./components/recovery";
import { useLoadTimeDoctor } from "./hooks/useLoadTimeDoctor";
import { useLayoutStore, useDetailStore, useIssuesStore, useReleasesStore, useProjectsStore, useTikiReleasesStore, useTikiStateStore, useTerminalStore, usePullRequestsStore, useCommandPaletteStore, useSettingsStore } from "./stores";
import type { GitHubIssue } from "./stores";
import { terminalFocusRegistry } from "./stores/terminalStore";
import { runGuardedLoad, switchTikiProject, syncTikiStateStore, type TikiState } from "./utils/tikiStateSync";
import { tikiPathFor } from "./utils/tikiPath";
import "./App.css";
import "./components/layout/layout.css";

function App() {
  const [state, setState] = useState<TikiState | null>(null);
  const [tikiPath, setTikiPath] = useState<string>("");
  const [error, setError] = useState<string>("");
  // Surfaces when `get_state` returns a terminal parse error (after
  // `read_json_resilient`'s 3 retries). Triggers the StateRecoveryDialog
  // so the user can pick a backup, edit manually, or start fresh — see
  // issue #146. Distinct from `error`: the sidebar `error` is the
  // historical fallback, the dialog is the new recovery UX.
  const [recoveryError, setRecoveryError] = useState<string | null>(null);
  const [appVersion, setAppVersion] = useState<string>("");
  const [showShortcuts, setShowShortcuts] = useState(false);
  const openShortcuts = useCallback(() => setShowShortcuts(true), []);
  const prevStateRef = useRef<TikiState | null>(null);
  const panelSizes = useLayoutStore((s) => s.panelSizes);
  const activeView = useLayoutStore((s) => s.activeView);
  const actions = useCommandActions({ onOpenShortcuts: openShortcuts });

  // First-visit gate for the lazy views (#263): a view's chunk loads only once the
  // user has navigated to it. Terminal is pre-seeded (it's the default + eager).
  // Once visited, the view stays mounted (toggled by the `hidden` class) so its
  // state survives view switches.
  const [visitedViews, setVisitedViews] = useState<Set<string>>(() => new Set(["terminal"]));
  useEffect(() => {
    setVisitedViews((prev) => (prev.has(activeView) ? prev : new Set(prev).add(activeView)));
  }, [activeView]);

  // Active project
  const activeProject = useProjectsStore((s) => s.getActiveProject());
  const activeProjectId = useProjectsStore((s) => s.activeProjectId) ?? 'default';

  // Apply theme from settings
  const theme = useSettingsStore((s) => s.appearance.theme);
  const stalenessThresholdHours = useSettingsStore((s) => s.workflow.stalenessThresholdHours);

  // Stale work detection: flags issues whose last activity exceeds the threshold
  // Single source of truth for activeWork (#223): every surface — sidebar,
  // kanban, detail, stale detection — reads tikiStateStore, so the React-local
  // App.state copy no longer competes with the store. The store seeds
  // activeWork to a stable {} ref, so no inline `?? {}` fallback is needed
  // (that inline-fresh-ref pattern is the #210/#212 render-loop crash class).
  const activeWork = useTikiStateStore((s) => s.activeWork);
  const staleFlags = useStaleWorkDetection(activeWork, stalenessThresholdHours);
  useEffect(() => {
    const applyTheme = (resolved: 'dark' | 'light') => {
      document.documentElement.setAttribute('data-theme', resolved);
    };

    if (theme === 'dark' || theme === 'light') {
      applyTheme(theme);
      return;
    }

    // theme === 'system'
    const mediaQuery = window.matchMedia('(prefers-color-scheme: dark)');
    applyTheme(mediaQuery.matches ? 'dark' : 'light');

    const handler = (e: MediaQueryListEvent) => {
      applyTheme(e.matches ? 'dark' : 'light');
    };
    mediaQuery.addEventListener('change', handler);
    return () => mediaQuery.removeEventListener('change', handler);
  }, [theme]);

  // Detail panel state (project-scoped)
  const selectedIssue = useDetailStore((s) => s.selectionByProject[activeProjectId]?.selectedIssue ?? null);
  const selectedRelease = useDetailStore((s) => s.selectionByProject[activeProjectId]?.selectedRelease ?? null);
  const selectedTikiRelease = useDetailStore((s) => s.selectionByProject[activeProjectId]?.selectedTikiRelease ?? null);
  const selectedPr = useDetailStore((s) => s.selectionByProject[activeProjectId]?.selectedPr ?? null);
  const selectedResearchDoc = useDetailStore((s) => s.selectionByProject[activeProjectId]?.selectedResearchDoc ?? null);
  const issues = useIssuesStore((s) => s.issues);
  const releases = useReleasesStore((s) => s.releases);
  const tikiReleases = useTikiReleasesStore((s) => s.releases);
  const prs = usePullRequestsStore((s) => s.prs);

  // Get the selected issue/release objects
  // Tagged with its project and number, so it is never shown for another selection.
  const [fetchedIssue, setFetchedIssue] = useState<{ projectId: string; issue: GitHubIssue } | null>(null);
  // Bumped on every state.json change so the on-demand issue fetch below
  // re-runs and the detail GitHub badge updates without a reselection (#220).
  const [detailRefreshNonce, setDetailRefreshNonce] = useState(0);
  // Stable bump for the detail nonce — passed to the file-sync and
  // github-freshness hooks so their effects don't re-subscribe each render (#234).
  const bumpDetailRefresh = useCallback(() => setDetailRefreshNonce((n) => n + 1), []);
  const issueFromStore = selectedIssue
    ? issues.find((i) => i.number === selectedIssue) ?? null
    : null;
  const selectedIssueData =
    issueFromStore ??
    (fetchedIssue?.projectId === activeProjectId && fetchedIssue.issue.number === selectedIssue
      ? fetchedIssue.issue
      : null);
  const selectedReleaseData = selectedRelease
    ? releases.find((r) => r.tagName === selectedRelease)
    : null;
  const selectedTikiReleaseData = selectedTikiRelease
    ? tikiReleases.find((r) => r.version === selectedTikiRelease)
    : null;
  const selectedPrData = selectedPr
    ? prs.find((p) => p.number === selectedPr) ?? null
    : null;

  // Fetch issue on demand when not found in store (e.g. completed/closed issues)
  useEffect(() => {
    if (!selectedIssue) {
      setFetchedIssue(null);
      return;
    }
    if (issueFromStore) {
      setFetchedIssue(null);
      return;
    }
    let cancelled = false;
    invoke<GitHubIssue>("fetch_github_issue_by_number", {
      number: selectedIssue,
      projectPath: activeProject?.path ?? null,
    })
      .then((issue) => { if (!cancelled) setFetchedIssue({ projectId: activeProjectId, issue }); })
      .catch((err) => { console.error("Failed to fetch issue:", err); });
    return () => { cancelled = true; };
  }, [selectedIssue, issueFromStore, activeProject?.path, activeProjectId, detailRefreshNonce]);

  // Get work context for selected issue
  const selectedIssueWork = selectedIssue
    ? activeWork[`issue:${selectedIssue}`] ?? null
    : null;

  // Hoisted into useCallback so the recovery dialog's `onRecovered` handler
  // can re-trigger it after a successful restore/start-fresh action.
  const loadState = useCallback(async () => {
    const projectPath = activeProject?.path ?? null;
    // A real project switch clears every .tiki-derived store first and
    // invalidates in-flight reads for the old project (#309), so a project
    // without state shows an empty board, never the previous project's.
    if (switchTikiProject(projectPath)) {
      prevStateRef.current = null;
      setState(null);
      setError("");
    }

    // No project, no state: the backend no longer falls back to its own
    // cwd when the path is missing (#313).
    const projectTikiPath = tikiPathFor(activeProject);
    setTikiPath(projectTikiPath ?? "");
    if (!projectTikiPath) {
      prevStateRef.current = null;
      setState(null);
      return;
    }

    await runGuardedLoad(
      "state",
      projectPath,
      () => invoke<TikiState | null>("get_state", { tikiPath: projectTikiPath }),
      (currentState) => {
        prevStateRef.current = currentState;
        setState(currentState);
        setError("");
        setRecoveryError(null);
        // Sync parsed state into tikiStateStore (Kanban / Completed column).
        syncTikiStateStore(currentState);
      },
      (e) => {
        setError(String(e));
        setRecoveryError(String(e));
      },
    );
  }, [activeProject]);

  // Load initial state when active project changes
  useEffect(() => {
    void loadState();
  }, [loadState]);

  // Watcher → frontend sync, GitHub freshness, and the bulk-YOLO cascade —
  // extracted from inline effects into hooks (#234). The cascade callback and
  // bumpDetailRefresh are stable, so these effects re-subscribe only on
  // activeProject / settings change, preserving the original behavior.
  const advanceBulkYolo = useBulkYoloCascade();
  useTikiFileSync({ activeProjectPath: activeProject?.path ?? null, prevStateRef, setState, bumpDetailRefresh, onStateChange: advanceBulkYolo });
  // #312: surface stale defs/plans (and tracked runtime state) on project load.
  useLoadTimeDoctor(tikiPath);
  useGithubFreshness(bumpDetailRefresh);

  const handleResetLayout = () => {
    useLayoutStore.getState().resetLayout();
  };

  // Keyboard shortcuts for view switching
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      // Command palette toggle (Ctrl+K / Cmd+K)
      if ((e.ctrlKey || e.metaKey) && e.key === 'k') {
        e.preventDefault();
        useCommandPaletteStore.getState().toggle();
        return;
      }

      // Keyboard shortcuts panel (Ctrl+/)
      if ((e.ctrlKey || e.metaKey) && e.key === '/') {
        e.preventDefault();
        setShowShortcuts((prev) => !prev);
        return;
      }

      if (e.ctrlKey && !e.shiftKey && !e.altKey) {
        if (e.key === '1') {
          e.preventDefault();
          useLayoutStore.getState().setActiveView('terminal');
        } else if (e.key === '2') {
          e.preventDefault();
          useLayoutStore.getState().setActiveView('kanban');
        } else if (e.key === '3') {
          e.preventDefault();
          useLayoutStore.getState().setActiveView('dependencies');
        } else if (e.key === ',') {
          e.preventDefault();
          useLayoutStore.getState().setActiveView('settings');
        }
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, []);

  // Fetch app version and check for updates on mount
  useEffect(() => {
    getVersion().then(setAppVersion).catch(() => {});
    checkForAppUpdates(false);
  }, []);

  return (
    // E52 — framer-motion respects the user's OS prefers-reduced-motion
    // setting for every motion.X / AnimatePresence under this provider.
    // Pairs with the CSS-layer override in index.css for non-framer animations.
    <MotionConfig reducedMotion="user">
    <div className="app">
      <header className="header">
        <div className="header-left">
          <h1>Tiki</h1>
          <span className="subtitle">GitHub Issue Workflow</span>
        </div>
        <div className="header-center">
          {activeProject && <span className="project-title">{activeProject.name}</span>}
        </div>
        <div className="header-right" />
      </header>

      <Group orientation="horizontal" className="app-layout">
        <Panel
          id="sidebar"
          defaultSize={panelSizes.sidebar}
          minSize={15}
          className="panel sidebar-panel"
        >
          <div className="sidebar-content">
            <div className="sidebar-sections">
              {/* Active Work at the top for visibility */}
              <TikiSyncStatus />
              {state && (
                <StateSection activeWork={activeWork} staleFlags={staleFlags} />
              )}

              {error && <div className="error">{error}</div>}

              {!state && !error && (
                <div className="empty-state">
                  <p>No .tiki directory found.</p>
                  <p className="hint">
                    Run <code>tiki:get #issue</code> in Claude Code to start
                    tracking an issue.
                  </p>
                </div>
              )}

              <ProjectsSection />
              <IssuesSection />
              <PullRequestsSection />
              <ReleasesSection />
              <ResearchSection />
              <ClaudeUsageSection />
            </div>
            <div className="sidebar-footer">
              <div className="sidebar-footer-actions">
              <button
                className="sidebar-settings-btn"
                onClick={() => setShowShortcuts(true)}
                title="Keyboard Shortcuts (Ctrl+/)"
              >
                <svg width="16" height="16" viewBox="0 0 16 16" fill="none" xmlns="http://www.w3.org/2000/svg">
                  <circle cx="8" cy="8" r="6.5" stroke="currentColor" strokeWidth="1.2"/>
                  <text x="8" y="11" textAnchor="middle" fill="currentColor" fontSize="9" fontWeight="600" fontFamily="inherit">?</text>
                </svg>
              </button>
              <button
                className="sidebar-settings-btn"
                onClick={() => useLayoutStore.getState().setActiveView('settings')}
                title="Settings (Ctrl+,)"
              >
                <svg width="16" height="16" viewBox="0 0 16 16" fill="none" xmlns="http://www.w3.org/2000/svg">
                  <path d="M6.5 1.5L6.8 3.1C6.1 3.4 5.5 3.8 5 4.3L3.5 3.7L2 6.3L3.3 7.3C3.2 7.5 3.2 7.7 3.2 8C3.2 8.3 3.2 8.5 3.3 8.7L2 9.7L3.5 12.3L5 11.7C5.5 12.2 6.1 12.6 6.8 12.9L6.5 14.5H9.5L9.2 12.9C9.9 12.6 10.5 12.2 11 11.7L12.5 12.3L14 9.7L12.7 8.7C12.8 8.5 12.8 8.3 12.8 8C12.8 7.7 12.8 7.5 12.7 7.3L14 6.3L12.5 3.7L11 4.3C10.5 3.8 9.9 3.4 9.2 3.1L9.5 1.5H6.5Z" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" strokeLinejoin="round"/>
                  <circle cx="8" cy="8" r="2" stroke="currentColor" strokeWidth="1.2"/>
                </svg>
              </button>
              <button
                className="start-claude-btn"
                onClick={async () => {
                  const projectId = useProjectsStore.getState().activeProjectId ?? 'default';
                  const termState = useTerminalStore.getState();
                  const tabs = termState.tabsByProject[projectId] ?? [];
                  const activeTabId = termState.activeTabByProject[projectId] ?? null;
                  const activeTab = tabs.find((t) => t.id === activeTabId);
                  if (!activeTab) return;
                  try {
                    await invoke("write_terminal", {
                      id: activeTab.activeTerminalId,
                      data: "claude --dangerously-skip-permissions\n",
                    });
                    // Focus the terminal so Enter doesn't re-trigger the button
                    terminalFocusRegistry.focus(activeTab.activeTerminalId);
                  } catch (err) {
                    console.error("Failed to write to terminal:", err);
                  }
                }}
                title="Paste 'claude --dangerously-skip-permissions' into the active terminal"
              >
                Start Claude
              </button>
              </div>
            </div>
          </div>
        </Panel>

        <Separator className="resize-handle" />

        <Panel
          id="main-content"
          defaultSize={panelSizes.main}
          minSize={30}
          className="panel main-content-panel"
        >
          <div className="main-content">
            <CenterTabs />
            <main className="main">
              <ErrorBoundary label="center-pane">
                <section className={`section terminal-section ${activeView !== 'terminal' ? 'hidden' : ''}`}>
                  <ErrorBoundary label="terminal-view">
                    <TerminalPane />
                  </ErrorBoundary>
                </section>
                <section className={`section terminal-section ${activeView !== 'kanban' ? 'hidden' : ''}`}>
                  <ErrorBoundary label="kanban-view">
                    {visitedViews.has('kanban') && (
                      <Suspense fallback={<div className="view-loading">Loading…</div>}>
                        <KanbanBoard />
                      </Suspense>
                    )}
                  </ErrorBoundary>
                </section>
                <section className={`section terminal-section ${activeView !== 'dependencies' ? 'hidden' : ''}`}>
                  <ErrorBoundary label="dependencies-view">
                    {visitedViews.has('dependencies') && (
                      <Suspense fallback={<div className="view-loading">Loading…</div>}>
                        <DependencyGraph />
                      </Suspense>
                    )}
                  </ErrorBoundary>
                </section>
                <section className={`section terminal-section ${activeView !== 'settings' ? 'hidden' : ''}`}>
                  <ErrorBoundary label="settings-view">
                    {visitedViews.has('settings') && (
                      <Suspense fallback={<div className="view-loading">Loading…</div>}>
                        <SettingsPage />
                      </Suspense>
                    )}
                  </ErrorBoundary>
                </section>
              </ErrorBoundary>
            </main>
          </div>
        </Panel>

        <Separator className="resize-handle" />

        <Panel
          id="detail-panel"
          defaultSize={panelSizes.detail}
          minSize={15}
          className="panel detail-panel"
        >
          <div className="detail-content">
            <Suspense fallback={<div className="view-loading">Loading…</div>}>
              {/* Keyed per item: "Confirm Close", an open plan editor or a typed
                  comment must not carry over to the next issue. */}
              {selectedIssueData ? (
                <IssueDetail
                  key={`${activeProjectId}:${selectedIssueData.number}`}
                  issue={selectedIssueData}
                  work={selectedIssueWork}
                  stale={staleFlags?.[`issue:${selectedIssue}`] ?? false}
                />
              ) : selectedPrData ? (
                <PullRequestDetail key={`${activeProjectId}:${selectedPrData.number}`} pr={selectedPrData} />
              ) : selectedReleaseData ? (
                <ReleaseDetail release={selectedReleaseData} />
              ) : selectedTikiReleaseData ? (
                <TikiReleaseDetail key={`${activeProjectId}:${selectedTikiReleaseData.version}`} release={selectedTikiReleaseData} />
              ) : selectedResearchDoc ? (
                <ResearchDetail filename={selectedResearchDoc} projectPath={activeProject?.path} />
              ) : (
                <DetailEmptyState />
              )}
            </Suspense>
          </div>
        </Panel>
      </Group>

      <footer className="footer">
        <span className="path">{tikiPath}</span>
        {appVersion && <span className="app-version">v{appVersion}</span>}
        <button
          className="reset-layout-btn"
          onClick={() => checkForAppUpdates(true)}
          title="Check for updates"
        >
          Check for Updates
        </button>
        <button
          className="reset-layout-btn"
          onClick={handleResetLayout}
          title="Reset layout to defaults"
        >
          Reset Layout
        </button>
      </footer>

      <ToastContainer />
      <BulkActionToolbar />
      <BulkYoloDialog />
      <CreateRepoDialog />
      <CommandPalette actions={actions} />
      <KeyboardShortcuts isOpen={showShortcuts} onClose={() => setShowShortcuts(false)} />

      {recoveryError && (
        <StateRecoveryDialog
          error={recoveryError}
          tikiPath={tikiPath}
          onRecovered={() => {
            setRecoveryError(null);
            setError("");
            void loadState();
          }}
          onDismiss={() => setRecoveryError(null)}
        />
      )}
    </div>
    </MotionConfig>
  );
}

export default App;
