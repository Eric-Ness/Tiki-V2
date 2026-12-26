import { useState, useEffect, useCallback, useMemo } from "react";
import { invoke } from "@tauri-apps/api/core";
import { useLatestRequest } from "../../hooks/useLatestRequest";
import { CollapsibleSection } from "../ui/CollapsibleSection";
import { IssueFormModal } from "../ui/IssueFormModal";
import { Skeleton } from "../ui/Skeleton";
import { IssueCard } from "./IssueCard";
import { useIssuesStore, useDetailStore, useProjectsStore, useTikiStateStore, useTerminalStore, useLayoutStore, useSettingsStore, useToastStore, filterIssuesBySearch, type GitHubIssue, type IssueFilter } from "../../stores";
import { terminalFocusRegistry } from "../../stores/terminalStore";
import { useActiveWorkSources, useActiveWorkSourcesStore } from "../../hooks/useActiveWorkSources";
import { deriveIssueListBadge } from "../../utils/workDisplay";
import type { WorkProgress } from "./IssueCard";
import "./IssuesSection.css";

export function IssuesSection() {
  const [editingIssue, setEditingIssue] = useState<GitHubIssue | null>(null);
  const [searchInput, setSearchInput] = useState('');

  const showCreateForm = useIssuesStore((state) => state.showCreateForm);
  const setShowCreateForm = useIssuesStore((state) => state.setShowCreateForm);
  const [localShowCreate, setLocalShowCreate] = useState(false);
  const showCreateModal = localShowCreate || showCreateForm;

  const issues = useIssuesStore((state) => state.issues);
  const searchQuery = useIssuesStore((state) => state.searchQuery);
  const setSearchQuery = useIssuesStore((state) => state.setSearchQuery);
  const filter = useIssuesStore((state) => state.filter);
  const isLoading = useIssuesStore((state) => state.isLoading);
  const error = useIssuesStore((state) => state.error);
  const setIssues = useIssuesStore((state) => state.setIssues);
  const setFilter = useIssuesStore((state) => state.setFilter);
  const setLoading = useIssuesStore((state) => state.setLoading);
  const setError = useIssuesStore((state) => state.setError);
  const clearError = useIssuesStore((state) => state.clearError);
  const setLastFetched = useIssuesStore((state) => state.setLastFetched);
  const refetchCounter = useIssuesStore((state) => state.refetchCounter);

  const activeProject = useProjectsStore((state) =>
    state.projects.find((p) => p.id === state.activeProjectId)
  );
  const activeWork = useTikiStateStore((state) => state.activeWork);
  const recentIssues = useTikiStateStore((state) => state.recentIssues);
  const recentReleases = useTikiStateStore((state) => state.recentReleases);
  // Plan phases for tracked issues, so N/M comes from the plan file (#246).
  useActiveWorkSources();
  const plans = useActiveWorkSourcesStore((state) => state.plans);

  // Debounce search input to store
  useEffect(() => {
    const timer = setTimeout(() => setSearchQuery(searchInput), 300);
    return () => clearTimeout(timer);
  }, [searchInput, setSearchQuery]);

  // Filter issues by search query
  const filteredIssues = useMemo(
    () => filterIssuesBySearch(issues, searchQuery),
    [issues, searchQuery]
  );

  // Tracked-work view per listed issue, through the same selector as the
  // board and the Active Work sidebar (#310).
  const workProgressByNumber = useMemo(() => {
    const history = { recentIssues, recentReleases };
    const map = new Map<number, WorkProgress>();
    for (const issue of filteredIssues) {
      const work = activeWork[`issue:${issue.number}`];
      if (!work || work.type !== "issue") continue;
      const badge = deriveIssueListBadge({
        issue,
        work,
        history,
        planPhases: plans[issue.number] ?? null,
      });
      map.set(issue.number, {
        label: badge.trackedLabel ?? badge.display.label,
        anomaly: badge.display.anomaly,
        currentPhase: badge.progress?.done,
        totalPhases: badge.progress?.total,
      });
    }
    return map;
  }, [filteredIssues, activeWork, recentIssues, recentReleases, plans]);

  // Debug: track activeProject changes
  useEffect(() => {
    console.log('[IssuesSection] activeProject changed:', activeProject?.name ?? 'NONE', activeProject?.id ?? 'no-id');
  }, [activeProject]);

  const beginRequest = useLatestRequest(activeProject?.path);

  const fetchIssues = useCallback(async () => {
    const isCurrent = beginRequest();
    if (!isCurrent()) return;
    console.log('[IssuesSection] fetchIssues called, activeProject:', activeProject?.name ?? 'NONE');
    // Don't fetch if no project is selected
    if (!activeProject) {
      console.log('[IssuesSection] No active project - clearing issues');
      setIssues([]);
      clearError();
      setLoading(false);
      return;
    }

    setLoading(true);
    clearError();

    try {
      // First check if gh is authenticated
      const isAuthenticated = await invoke<boolean>("check_gh_auth");
      if (!isCurrent()) return;

      if (!isAuthenticated) {
        setError("Not authenticated with GitHub. Run 'gh auth login' in your terminal.");
        setIssues([]);
        return;
      }

      // Fetch issues with current filter and project path
      console.log('[IssuesSection] Fetching issues for project:', activeProject.path);
      const fetchedIssues = await invoke<GitHubIssue[]>("fetch_github_issues", {
        state: filter,
        limit: useSettingsStore.getState().github.issueFetchLimit,
        projectPath: activeProject.path,
      });
      if (!isCurrent()) return;

      console.log('[IssuesSection] Fetched', fetchedIssues.length, 'issues:', fetchedIssues.map(i => i.number));
      setIssues(fetchedIssues);
      setLastFetched(new Date().toISOString());
    } catch (err) {
      if (!isCurrent()) return;
      const errorMessage = String(err);
      setError(errorMessage);
      setIssues([]);
    } finally {
      if (isCurrent()) setLoading(false);
    }
  }, [filter, activeProject, refetchCounter, beginRequest, setIssues, setLoading, setError, clearError, setLastFetched]);

  // Fetch issues on mount and when filter changes
  useEffect(() => {
    fetchIssues();
  }, [fetchIssues]);

  const setSelectedIssue = useDetailStore((state) => state.setSelectedIssue);
  const projectId = useProjectsStore((state) => state.activeProjectId) ?? 'default';
  const selectedIssue = useDetailStore((state) => state.selectionByProject[projectId]?.selectedIssue ?? null);

  const handleFilterChange = (newFilter: IssueFilter) => {
    setFilter(newFilter);
  };

  const handleIssueClick = (issue: GitHubIssue) => {
    // Set the selected issue to show in detail panel
    setSelectedIssue(issue.number);
  };

  const handleEditIssue = (issue: GitHubIssue) => {
    setEditingIssue(issue);
  };

  const handleOpenInGitHub = useCallback((issue: GitHubIssue) => {
    window.open(issue.url, "_blank");
  }, []);

  const handleCopyUrl = useCallback((issue: GitHubIssue) => {
    navigator.clipboard.writeText(issue.url).catch((err) => {
      console.error("Failed to copy URL:", err);
    });
  }, []);

  const handleRunYolo = useCallback((issue: GitHubIssue) => {
    const projectId = useProjectsStore.getState().activeProjectId ?? 'default';
    const termState = useTerminalStore.getState();
    const tabs = termState.tabsByProject[projectId] ?? [];
    const activeTabId = termState.activeTabByProject[projectId] ?? null;
    const activeTab = tabs.find((t) => t.id === activeTabId);
    if (!activeTab) return;

    // Record the terminal association for the detail panel's "Jump to
    // terminal" action (#175).
    termState.associateWorkTerminal(issue.number, activeTab.activeTerminalId);

    useLayoutStore.getState().setActiveView('terminal');
    invoke('write_terminal', {
      id: activeTab.activeTerminalId,
      data: `/tiki:yolo ${issue.number}\n`,
    }).then(() => {
      terminalFocusRegistry.focus(activeTab.activeTerminalId);
    }).catch((err) => {
      console.error('Failed to write to terminal:', err);
    });
  }, []);

  // Closes an open issue, reopens a closed one (the menu names which).
  const handleCloseIssue = useCallback(async (issue: GitHubIssue) => {
    const action = issue.state === "OPEN" ? "close" : "reopen";
    try {
      await invoke(action === "close" ? "close_github_issue" : "reopen_github_issue", {
        number: issue.number,
        projectPath: activeProject?.path,
      });
      fetchIssues();
    } catch (err) {
      useToastStore.getState().addToast(`Could not ${action} #${issue.number}: ${String(err)}`, "error", 6000);
    }
  }, [activeProject, fetchIssues]);

  const handleCloseModal = () => {
    setLocalShowCreate(false);
    setShowCreateForm(false);
    setEditingIssue(null);
  };

  const issueIcon = (
    <svg
      width="16"
      height="16"
      viewBox="0 0 16 16"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
    >
      <circle
        cx="8"
        cy="8"
        r="6"
        stroke="currentColor"
        strokeWidth="1.2"
      />
      <circle cx="8" cy="8" r="2" fill="currentColor" />
    </svg>
  );

  const hasProject = !!activeProject;

  const headerActions = (
    <div className="issues-section-actions" onClick={(e) => e.stopPropagation()}>
      <select
        className="issues-section-filter"
        value={filter}
        onChange={(e) => handleFilterChange(e.target.value as IssueFilter)}
        disabled={isLoading || !hasProject}
      >
        <option value="open">Open</option>
        <option value="closed">Closed</option>
        <option value="all">All</option>
      </select>
      <button
        className="issues-section-add"
        onClick={() => setLocalShowCreate(true)}
        type="button"
        aria-label="Create new issue"
        title={hasProject ? "Create new issue" : "Select a project first"}
        disabled={!hasProject}
      >
        <svg
          width="14"
          height="14"
          viewBox="0 0 14 14"
          fill="none"
          xmlns="http://www.w3.org/2000/svg"
        >
          <path
            d="M7 2V12M2 7H12"
            stroke="currentColor"
            strokeWidth="1.5"
            strokeLinecap="round"
          />
        </svg>
      </button>
      <button
        className="issues-section-refresh"
        onClick={fetchIssues}
        disabled={isLoading || !hasProject}
        type="button"
        aria-label="Refresh issues"
        title={hasProject ? "Refresh issues" : "Select a project first"}
      >
        <svg
          className={isLoading ? "spinning" : ""}
          width="14"
          height="14"
          viewBox="0 0 14 14"
          fill="none"
          xmlns="http://www.w3.org/2000/svg"
        >
          <path
            d="M1.5 7C1.5 4.23858 3.73858 2 6.5 2C8.5 2 10.2 3.2 11 5M12.5 7C12.5 9.76142 10.2614 12 7.5 12C5.5 12 3.8 10.8 3 9"
            stroke="currentColor"
            strokeWidth="1.2"
            strokeLinecap="round"
          />
          <path
            d="M11 2V5H8"
            stroke="currentColor"
            strokeWidth="1.2"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
          <path
            d="M3 12V9H6"
            stroke="currentColor"
            strokeWidth="1.2"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      </button>
    </div>
  );

  return (
    <>
      <CollapsibleSection
        title="Issues"
        icon={issueIcon}
        badge={issues.length > 0 ? issues.length : undefined}
        className="issues-section"
      >
        <div className="issues-section-content">
          {headerActions}

          {hasProject && (
            <div className="issues-section-search">
              <input
                type="text"
                className="issues-section-search-input"
                placeholder="Search issues..."
                value={searchInput}
                onChange={(e) => setSearchInput(e.target.value)}
              />
              {searchInput && (
                <button
                  className="issues-section-search-clear"
                  onClick={() => { setSearchInput(''); setSearchQuery(''); }}
                  type="button"
                  aria-label="Clear search"
                >
                  &times;
                </button>
              )}
              {searchQuery && (
                <span className="issues-section-search-count">
                  {filteredIssues.length} of {issues.length}
                </span>
              )}
            </div>
          )}

          {error && (
            <div className="issues-section-error">
              <span>{error}</span>
              <button
                className="issues-section-error-dismiss"
                onClick={clearError}
                type="button"
                aria-label="Dismiss error"
              >
                &times;
              </button>
            </div>
          )}

          {isLoading && issues.length === 0 && (
            <div className="issues-section-list" aria-busy="true">
              {Array.from({ length: 5 }, (_, i) => (
                <Skeleton.Card key={i} />
              ))}
            </div>
          )}

          {!hasProject && (
            <div className="issues-section-empty">
              Select a project to view issues
            </div>
          )}

          {hasProject && !isLoading && !error && issues.length === 0 && (
            <div className="issues-section-empty">
              No {filter === "all" ? "" : filter} issues found
            </div>
          )}

          {hasProject && !isLoading && !error && issues.length > 0 && filteredIssues.length === 0 && searchQuery && (
            <div className="issues-section-empty">
              No issues matching &ldquo;{searchQuery}&rdquo;
            </div>
          )}

          {filteredIssues.length > 0 && (
            <div className="issues-section-list">
              {(() => {
                const visibleIssueNumbers = filteredIssues.map((i) => i.number);
                return filteredIssues.map((issue) => {
                  const workProgress = workProgressByNumber.get(issue.number);
                  return (
                    <IssueCard
                      key={issue.number}
                      issue={issue}
                      work={workProgress}
                      isSelected={selectedIssue === issue.number}
                      surfaceIssueNumbers={visibleIssueNumbers}
                      onClick={() => handleIssueClick(issue)}
                      onEdit={handleEditIssue}
                      onOpenInGitHub={handleOpenInGitHub}
                      onCopyUrl={handleCopyUrl}
                      onRunYolo={handleRunYolo}
                      onCloseIssue={handleCloseIssue}
                    />
                  );
                });
              })()}
            </div>
          )}
        </div>
      </CollapsibleSection>

      <IssueFormModal
        isOpen={showCreateModal || editingIssue !== null}
        onClose={handleCloseModal}
        onSuccess={fetchIssues}
        editingIssue={editingIssue}
      />
    </>
  );
}
