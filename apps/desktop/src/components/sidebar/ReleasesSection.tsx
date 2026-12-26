import { useEffect, useCallback, useMemo } from "react";
import { invoke } from "@tauri-apps/api/core";
import { useLatestRequest } from "../../hooks/useLatestRequest";
import { compareSemver } from "@tiki/shared";
import { CollapsibleSection } from "../ui/CollapsibleSection";
import { ReleaseDialog } from "../releases";
import { useContextMenu, ContextMenu, type ContextMenuEntry } from "../ui/ContextMenu";
import {
  useReleasesStore,
  useDetailStore,
  useToastStore,
  useTikiReleasesStore,
  useProjectsStore,
  useReleaseDialogStore,
  type GitHubRelease,
  type TikiRelease,
  type TikiReleaseStatus,
} from "../../stores";
import { isReleaseCompleted } from "../../utils/releaseDisplayStatus";
import "./ReleasesSection.css";
import { tikiPathFor } from "../../utils/tikiPath";

/** Merged release combining GitHub + local tiki data */
interface MergedRelease {
  version: string;
  name?: string;
  status?: TikiReleaseStatus;
  /** Badge text rendered in the sidebar; collapses 'shipped' and GitHub-published to 'completed'. */
  displayStatus?: "active" | "completed" | "not_planned";
  issueCount?: number;
  isDraft?: boolean;
  isPrerelease?: boolean;
  publishedAt?: string;
  url?: string;
  hasGitHub: boolean;
  hasTiki: boolean;
}

/** Inner component for a release card with its own context menu */
function ReleaseCardWithMenu({
  release,
  isSelected,
  onClick,
  onEdit,
  onDelete,
}: {
  release: MergedRelease;
  isSelected: boolean;
  onClick: () => void;
  onEdit?: () => void;
  onDelete?: () => void;
}) {
  const contextMenu = useContextMenu();

  const menuItems: ContextMenuEntry[] = [];

  if (release.hasGitHub && release.url) {
    menuItems.push({
      key: "open-github",
      label: "View on GitHub",
      icon: (
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
          <path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6" />
          <polyline points="15 3 21 3 21 9" />
          <line x1="10" y1="14" x2="21" y2="3" />
        </svg>
      ),
      onClick: () => window.open(release.url, "_blank"),
    });
  }

  if (onEdit) {
    menuItems.push({
      key: "edit",
      label: "Edit Release",
      icon: (
        <svg width="14" height="14" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" strokeLinejoin="round">
          <path d="M8.5 1.5L10.5 3.5L4 10H2V8L8.5 1.5Z" />
        </svg>
      ),
      onClick: onEdit,
      disabled: !release.hasTiki,
    });
  }

  if (onDelete) {
    if (menuItems.length > 0) {
      menuItems.push({ key: "sep-1", separator: true });
    }
    menuItems.push({
      key: "delete",
      label: "Delete Release",
      icon: (
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
          <polyline points="3 6 5 6 21 6" />
          <path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2" />
        </svg>
      ),
      onClick: onDelete,
      danger: true,
      disabled: !release.hasTiki,
    });
  }

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      onClick();
    }
    contextMenu.handleKeyDown(e);
  };

  return (
    <>
      <div
        className={`releases-section-tiki-card${isSelected ? " selected" : ""}`}
        onClick={onClick}
        onContextMenu={contextMenu.handleContextMenu}
        onKeyDown={handleKeyDown}
        tabIndex={0}
        role="button"
      >
        <div className="releases-section-tiki-header">
          <span className="releases-section-tiki-version">{release.version}</span>
          <div className="releases-section-badges">
            {release.displayStatus && (
              <span className={`releases-section-tiki-status ${release.displayStatus}`}>
                {release.displayStatus}
              </span>
            )}
            {release.isDraft && (
              <span className="releases-section-tiki-status">draft</span>
            )}
            {release.isPrerelease && (
              <span className="releases-section-tiki-status">pre-release</span>
            )}
          </div>
        </div>
        {release.issueCount !== undefined && (
          <div className="releases-section-tiki-issues">
            {release.issueCount} issue{release.issueCount !== 1 ? "s" : ""}
          </div>
        )}
      </div>
      {menuItems.length > 0 && (
        <ContextMenu
          isOpen={contextMenu.isOpen}
          position={contextMenu.position}
          items={menuItems}
          onClose={contextMenu.close}
        />
      )}
    </>
  );
}

export function ReleasesSection() {
  const releases = useReleasesStore((state) => state.releases);
  const isLoading = useReleasesStore((state) => state.isLoading);
  const error = useReleasesStore((state) => state.error);
  const setReleases = useReleasesStore((state) => state.setReleases);
  const setLoading = useReleasesStore((state) => state.setLoading);
  const setError = useReleasesStore((state) => state.setError);
  const clearError = useReleasesStore((state) => state.clearError);
  const setLastFetched = useReleasesStore((state) => state.setLastFetched);
  const refetchCounter = useReleasesStore((state) => state.refetchCounter);

  // Tiki releases store
  const tikiReleases = useTikiReleasesStore((state) => state.releases);
  const setTikiReleases = useTikiReleasesStore((state) => state.setReleases);
  const addTikiRelease = useTikiReleasesStore((state) => state.addRelease);
  const updateTikiRelease = useTikiReleasesStore((state) => state.updateRelease);

  // Projects store
  const activeProject = useProjectsStore((state) =>
    state.projects.find((p) => p.id === state.activeProjectId)
  );

  // Dialog state (from store for global access)
  const isDialogOpen = useReleaseDialogStore((state) => state.isOpen);
  const editingRelease = useReleaseDialogStore((state) => state.editingRelease);
  const initialIssues = useReleaseDialogStore((state) => state.initialIssues);
  const openDialog = useReleaseDialogStore((state) => state.openDialog);
  const closeDialog = useReleaseDialogStore((state) => state.closeDialog);

  const beginGitHubRequest = useLatestRequest(activeProject?.path);
  const beginTikiRequest = useLatestRequest(activeProject?.path);

  // Load Tiki releases from disk on mount
  const loadTikiReleases = useCallback(async () => {
    const isCurrent = beginTikiRequest();
    if (!isCurrent()) return;
    try {
      const tikiPath = tikiPathFor(activeProject);
      // includeArchived:true so SHIPPED releases (whose def file was moved to
      // releases/archive/ on ship) stay visible and route to the rich
      // TikiReleaseDetail instead of the near-empty GitHub view (#255). This also
      // closes the vanish-gap between ship-archive and the CI GitHub-release publish.
      const loadedReleases = await invoke<TikiRelease[]>("load_tiki_releases", {
        tikiPath,
        includeArchived: true,
      });
      if (isCurrent()) setTikiReleases(loadedReleases);
    } catch (err) {
      console.error("Failed to load Tiki releases:", err);
    }
  }, [setTikiReleases, activeProject, beginTikiRequest]);

  // Save a release to disk. The file is named after the version, so a rename
  // writes a new file and then removes the old one. False when nothing changed.
  const saveTikiRelease = useCallback(async (release: TikiRelease, oldVersion?: string): Promise<boolean> => {
    const toast = (message: string) => useToastStore.getState().addToast(message, "error", 6000);
    if (release.version !== oldVersion && tikiReleases.some((r) => r.version === release.version)) {
      toast(`Release ${release.version} already exists`);
      return false;
    }
    const tikiPath = tikiPathFor(activeProject);
    try {
      await invoke("save_tiki_release", { release, tikiPath });
    } catch (err) {
      toast(`Could not save release ${release.version}: ${String(err)}`);
      return false;
    }
    if (oldVersion && oldVersion !== release.version) {
      try {
        await invoke("delete_tiki_release", { version: oldVersion, tikiPath });
      } catch (err) {
        toast(`Could not remove the old release ${oldVersion}: ${String(err)}`);
      }
    }
    return true;
  }, [activeProject, tikiReleases]);

  const fetchReleases = useCallback(async () => {
    const isCurrent = beginGitHubRequest();
    if (!isCurrent()) return;
    // Don't fetch GitHub releases if no project is selected
    if (!activeProject) {
      setReleases([]);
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
        setReleases([]);
        return;
      }

      // Fetch releases with project path
      const fetchedReleases = await invoke<GitHubRelease[]>("fetch_github_releases", {
        limit: 20,
        projectPath: activeProject.path,
      });

      if (!isCurrent()) return;
      setReleases(fetchedReleases);
      setLastFetched(new Date().toISOString());
    } catch (err) {
      if (!isCurrent()) return;
      const errorMessage = String(err);
      setError(errorMessage);
      setReleases([]);
    } finally {
      if (isCurrent()) setLoading(false);
    }
  }, [activeProject, setReleases, setLoading, setError, clearError, setLastFetched, refetchCounter, beginGitHubRequest]);

  const setSelectedRelease = useDetailStore((state) => state.setSelectedRelease);
  const projectId = useProjectsStore((state) => state.activeProjectId) ?? 'default';
  const selectedRelease = useDetailStore((state) => state.selectionByProject[projectId]?.selectedRelease ?? null);
  const setSelectedTikiRelease = useDetailStore((state) => state.setSelectedTikiRelease);
  const selectedTikiRelease = useDetailStore((state) => state.selectionByProject[projectId]?.selectedTikiRelease ?? null);

  // Fetch releases on mount
  useEffect(() => {
    fetchReleases();
    loadTikiReleases();
  }, [fetchReleases, loadTikiReleases]);

  // Merge GitHub + Tiki releases into a single deduplicated list
  const mergedReleases = useMemo(() => {
    const map = new Map<string, MergedRelease>();

    // Add GitHub releases first. A GitHub release that's neither draft nor
    // pre-release is effectively "completed" from the user's perspective —
    // the local Tiki record may have been archived (#142) so we synthesize
    // the badge here so the sidebar stays consistent.
    for (const gh of releases) {
      const isGhPublished = !gh.isDraft && !gh.isPrerelease;
      map.set(gh.tagName, {
        version: gh.tagName,
        name: gh.name,
        displayStatus: isGhPublished ? "completed" : undefined,
        isDraft: gh.isDraft,
        isPrerelease: gh.isPrerelease,
        publishedAt: gh.publishedAt,
        url: gh.url,
        hasGitHub: true,
        hasTiki: false,
      });
    }

    // Overlay tiki data (or add tiki-only releases). 'shipped'/'completed' and
    // any archived record collapse to 'completed' for display. Archived is the
    // reliable completed-signal because the ship teardown moves the def file to
    // archive/ without flipping its status (so an archived file can still say
    // 'active') — see TikiRelease.archived.
    for (const tiki of tikiReleases) {
      // 'shipped'/'completed'/archived collapse to 'completed' (displayStatus has
      // no 'shipped'); the only non-completed statuses that reach here are
      // 'active'/'not_planned'. Mapped explicitly so tsc -b stays happy without
      // narrowing through the isReleaseCompleted() boolean.
      const tikiDisplay: MergedRelease["displayStatus"] = isReleaseCompleted(tiki)
        ? "completed"
        : tiki.status === "not_planned"
          ? "not_planned"
          : "active";
      const existing = map.get(tiki.version);
      if (existing) {
        existing.status = tiki.status;
        existing.displayStatus = tikiDisplay;
        existing.issueCount = tiki.issues.length;
        existing.hasTiki = true;
      } else {
        map.set(tiki.version, {
          version: tiki.version,
          name: tiki.name,
          status: tiki.status,
          displayStatus: tikiDisplay,
          issueCount: tiki.issues.length,
          hasGitHub: false,
          hasTiki: true,
        });
      }
    }

    // Sort by version descending (semver-aware)
    return Array.from(map.values()).sort((a, b) => compareSemver(a.version, b.version));
  }, [releases, tikiReleases]);

  const handleReleaseClick = (merged: MergedRelease) => {
    // Prefer tiki detail if local data exists, otherwise GitHub detail
    if (merged.hasTiki) {
      setSelectedTikiRelease(merged.version);
    } else {
      setSelectedRelease(merged.version);
    }
  };

  const handleEditRelease = useCallback((version: string) => {
    const tikiRelease = tikiReleases.find((r) => r.version === version);
    if (tikiRelease) {
      openDialog(tikiRelease);
    }
  }, [tikiReleases, openDialog]);

  const handleDeleteRelease = useCallback(async (version: string) => {
    try {
      const tikiPath = tikiPathFor(activeProject);
      await invoke("delete_tiki_release", { version, tikiPath });
      useTikiReleasesStore.getState().deleteRelease(version);
    } catch (err) {
      console.error("Failed to delete Tiki release:", err);
      // Still remove from UI store even if disk delete fails
      useTikiReleasesStore.getState().deleteRelease(version);
    }
  }, [activeProject]);

  const handleAddClick = () => {
    openDialog(undefined);
  };

  const handleDialogClose = () => {
    closeDialog();
  };

  const handleDialogSave = async (release: Omit<TikiRelease, "createdAt" | "updatedAt">) => {
    if (editingRelease) {
      // Update existing release
      const updatedRelease: TikiRelease = {
        ...editingRelease,
        ...release,
        updatedAt: new Date().toISOString(),
      };
      if (!(await saveTikiRelease(updatedRelease, editingRelease.version))) return;
      updateTikiRelease(editingRelease.version, updatedRelease);
    } else {
      // Add new release
      const newRelease: TikiRelease = {
        ...release,
        createdAt: new Date().toISOString(),
      };
      if (!(await saveTikiRelease(newRelease))) return;
      addTikiRelease(newRelease);
    }
    handleDialogClose();
  };

  const releaseIcon = (
    <svg
      width="16"
      height="16"
      viewBox="0 0 16 16"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
    >
      <path
        d="M2 4L8 1L14 4V12L8 15L2 12V4Z"
        stroke="currentColor"
        strokeWidth="1.2"
        strokeLinejoin="round"
      />
      <path
        d="M8 7V15"
        stroke="currentColor"
        strokeWidth="1.2"
      />
      <path
        d="M2 4L8 7L14 4"
        stroke="currentColor"
        strokeWidth="1.2"
      />
    </svg>
  );

  const hasProject = !!activeProject;

  const headerActions = (
    <div className="releases-section-actions" onClick={(e) => e.stopPropagation()}>
      <button
        className="releases-section-add"
        onClick={handleAddClick}
        type="button"
        aria-label="Add release"
        title="Add release"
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
        className="releases-section-refresh"
        onClick={fetchReleases}
        disabled={isLoading || !hasProject}
        type="button"
        aria-label="Refresh releases"
        title={hasProject ? "Refresh releases" : "Select a project first"}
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

  // Compute suggested next version by incrementing the patch of the highest existing version
  const suggestedVersion = useMemo(() => {
    const versions = mergedReleases.map((r) => r.version);
    if (versions.length === 0) return "v0.1.0";
    const sorted = [...versions].sort(compareSemver);
    const latest = sorted[0].replace(/-.*$/, ""); // strip pre-release suffix
    const parts = latest.replace(/^v/, "").split(".").map(Number);
    parts[2] = (parts[2] || 0) + 1;
    return `v${parts.join(".")}`;
  }, [mergedReleases]);

  const totalCount = mergedReleases.length;

  return (
    <>
      <CollapsibleSection
        title="Releases"
        icon={releaseIcon}
        badge={totalCount > 0 ? totalCount : undefined}
        className="releases-section"
      >
        <div className="releases-section-content">
          {headerActions}

          {error && (
            <div className="releases-section-error">
              <span>{error}</span>
              <button
                className="releases-section-error-dismiss"
                onClick={clearError}
                type="button"
                aria-label="Dismiss error"
              >
                &times;
              </button>
            </div>
          )}

          {isLoading && mergedReleases.length === 0 && (
            <div className="releases-section-loading">
              <span className="releases-section-spinner" />
              Loading releases...
            </div>
          )}

          {mergedReleases.length > 0 && (
            <div className="releases-section-list">
              {mergedReleases.map((release) => {
                const isSelected = release.hasTiki
                  ? selectedTikiRelease === release.version
                  : selectedRelease === release.version;
                return (
                  <ReleaseCardWithMenu
                    key={release.version}
                    release={release}
                    isSelected={isSelected}
                    onClick={() => handleReleaseClick(release)}
                    onEdit={() => handleEditRelease(release.version)}
                    onDelete={() => handleDeleteRelease(release.version)}
                  />
                );
              })}
            </div>
          )}

          {!hasProject && mergedReleases.length === 0 && (
            <div className="releases-section-empty">
              Select a project to view GitHub releases
            </div>
          )}

          {hasProject && !isLoading && !error && mergedReleases.length === 0 && (
            <div className="releases-section-empty">
              No releases found. Click + to create one.
            </div>
          )}
        </div>
      </CollapsibleSection>

      <ReleaseDialog
        isOpen={isDialogOpen}
        onClose={handleDialogClose}
        onSave={handleDialogSave}
        editingRelease={editingRelease}
        suggestedVersion={suggestedVersion}
        projectPath={activeProject?.path}
        initialIssues={initialIssues}
      />
    </>
  );
}
