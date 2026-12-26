import { useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import type { WorkContext } from "../work/WorkCard";
import {
  useProjectsStore,
  useDetailStore,
  useTerminalStore,
  useLayoutStore,
  useToastStore,
  EMPTY_TABS,
} from "../../stores";
import { resolveWorkTerminal, terminalFocusRegistry } from "../../stores/terminalStore";
import { formatDuration, calculatePhaseDuration, calculateTotalDuration } from "../../utils/duration";
import type { WorkCardView } from "../../utils/workDisplay";
import type { PlanPhaseRecord } from "../../hooks/useActiveWorkSources";
import { useElapsedTimer } from "../../hooks/useElapsedTimer";
import { workActionBlockReasonFor, type WorkAction } from "../../utils/workActions";
import "./WorkProgressCard.css";
import { tikiPathFor } from "../../utils/tikiPath";

interface WorkProgressCardProps {
  work: WorkContext;
  workId: string;
  /**
   * Derived view (#310): status chip, anomaly + Fix, resume action and EXECUTE
   * progress all come from utils/workDisplay (deriveDisplayStatus with history
   * + GitHub, N/M from the plan file). This component never reads the raw
   * work status.
   */
  view: WorkCardView;
  /** Plan phases (for durations and the live timer); undefined when no plan. */
  planPhases?: PlanPhaseRecord[];
  /** GitHub URL of the issue, when known (the anomaly Fix may open it). */
  githubUrl?: string;
  isStale: boolean;
}

const NO_PHASES: PlanPhaseRecord[] = [];

export function WorkProgressCard({ work, workId, view, planPhases = NO_PHASES, githubUrl, isStale }: WorkProgressCardProps) {
  const isIssue = work.type === "issue";
  const [showConfirmRemove, setShowConfirmRemove] = useState(false);
  const activeProject = useProjectsStore((state) => state.getActiveProject());
  const activeProjectId = useProjectsStore((state) => state.activeProjectId) ?? "default";
  const setSelectedIssue = useDetailStore((s) => s.setSelectedIssue);
  // E7 Resume button — mirrors the IssueDetail "Jump to terminal" selectors
  // so the same terminal-association data backs both affordances.
  const projectTabs = useTerminalStore((s) => s.tabsByProject[activeProjectId] ?? EMPTY_TABS);
  const workTerminalMap = useTerminalStore(
    (s) => s.terminalByWorkIdByProject[activeProjectId]
  );

  // Extract issue-specific fields with proper type narrowing
  const issueNumber = work.type === "issue" ? work.issue.number : undefined;
  const issueTitle = work.type === "issue" ? work.issue.title : undefined;

  // Clicking the card opens the issue (or release) in the detail panel.
  // Action buttons inside stop propagation so they don't trigger this.
  const handleCardClick = () => {
    if (isIssue && issueNumber !== undefined) {
      setSelectedIssue(issueNumber);
    }
  };

  // Stale work timestamp - use direct ternary to preserve discriminated union narrowing
  const activityTimestamp = work.type === 'issue' ? (work.lastActivity ?? work.createdAt) : work.createdAt;
  const staleHours = Math.floor((Date.now() - new Date(activityTimestamp).getTime()) / 3_600_000);

  // Pause / Reset are checked against the canonical transition table; the
  // backend enforces the same table and refuses illegal moves (#311).
  const pauseBlocked = workActionBlockReasonFor(work, 'pause');
  const resetBlocked = workActionBlockReasonFor(work, 'reset');

  async function handleAction(action: WorkAction) {
    const tikiPath = tikiPathFor(activeProject);
    try {
      await invoke('update_work_status', { workId, action, tikiPath });
    } catch (e) {
      console.error('update_work_status failed:', e);
      useToastStore.getState().addToast(`Could not ${action} ${workId}: ${String(e)}`, "error", 6000);
    }
  }

  const { display, progress, resumeAction, fix } = view;
  // Disable while a phase is actively running — re-sending the command mid-phase
  // would queue a duplicate /tiki:execute behind the live one.
  const resumeDisabled = resumeAction === null || view.isActivelyRunning;

  // Send a command to the issue's terminal (Resume, or an anomaly Fix).
  const sendToIssueTerminal = async (command: string, label: string) => {
    if (issueNumber === undefined) return;

    // Switch view to Terminal regardless of association state.
    useLayoutStore.getState().setActiveView("terminal");

    const jumpTarget = resolveWorkTerminal(workTerminalMap, projectTabs, issueNumber);
    if (jumpTarget === null) {
      // No terminal associated yet — create a tab, record the association,
      // surface a toast. Skip the write this click: the PTY won't be ready
      // synchronously, and trying to time it adds fragility. Second click
      // resolves cleanly via the now-recorded association.
      const newTabId = useTerminalStore.getState().addTab();
      const newTab = useTerminalStore
        .getState()
        .tabsByProject[activeProjectId]?.find((t) => t.id === newTabId);
      const newTerminalId = newTab?.activeTerminalId;
      if (newTerminalId) {
        useTerminalStore.getState().associateWorkTerminal(issueNumber, newTerminalId);
      }
      useToastStore.getState().addToast(
        `Opened a new terminal for issue #${issueNumber}. Click ${label} again to send the command.`,
        "info",
        5000,
      );
      return;
    }

    // Terminal already associated — activate the tab and write the command immediately.
    useTerminalStore.getState().setActiveTab(jumpTarget.tabId);
    try {
      await invoke("write_terminal", {
        id: jumpTarget.terminalId,
        data: `${command}\r`,
      });
    } catch (err) {
      console.error("write_terminal failed:", err);
    }
    terminalFocusRegistry.focus(jumpTarget.terminalId);
  };

  const handleFix = (e: React.MouseEvent) => {
    e.stopPropagation();
    if (!fix) return;
    if (fix.kind === "command") {
      void sendToIssueTerminal(fix.command, fix.label);
    } else if (githubUrl && githubUrl.startsWith("http")) {
      window.open(githubUrl, "_blank");
    } else {
      // URL not known yet: open the detail panel, which has "Open in GitHub".
      handleCardClick();
    }
  };

  const handleResume = (e: React.MouseEvent) => {
    e.stopPropagation();
    if (resumeDisabled || !resumeAction) return;
    void sendToIssueTerminal(resumeAction.command, resumeAction.label);
  };

  // Parallel execution info — present only when a multi-phase group is in flight
  const parallelExecution = isIssue ? work.parallelExecution : undefined;
  const isParallel = !!parallelExecution && parallelExecution.phases.length > 1;

  // Find executing phase's startedAt for live timer
  const executingPhase = planPhases.find((p) => p.status === "executing");
  const liveTimer = useElapsedTimer(executingPhase?.startedAt ?? null);
  const totalDuration = planPhases.length > 0 ? calculateTotalDuration(planPhases) : 0;

  return (
    <div
      className={`work-progress-card status-${view.statusClass}${isStale ? ' stale' : ''}${isIssue ? ' clickable' : ''}`}
      onClick={isIssue ? handleCardClick : undefined}
      role={isIssue ? 'button' : undefined}
      tabIndex={isIssue ? 0 : undefined}
      onKeyDown={isIssue ? (e) => {
        if (e.target === e.currentTarget && (e.key === 'Enter' || e.key === ' ')) {
          e.preventDefault();
          handleCardClick();
        }
      } : undefined}
    >
      <div className="work-progress-header">
        <span className="work-progress-type">{isIssue ? "Issue" : "Release"}</span>
        {isStale && (
          <span className="work-progress-stale-icon" title="Stale: no recent activity">
            &#9888;
          </span>
        )}
        <span className={`work-progress-status ${view.statusClass}`}>
          {view.statusText}
        </span>
      </div>

      {/* Stale already has its own icon + timestamp above. */}
      {display.anomaly && display.anomalyKind !== "stale" && (
        <div className="work-progress-anomaly" title={display.anomaly}>
          <span className="work-progress-anomaly-text">&#9888; {display.anomaly}</span>
          {fix && (
            <button
              type="button"
              className="work-action-btn work-progress-anomaly-fix"
              onClick={handleFix}
              title={fix.title}
            >
              {fix.label}
            </button>
          )}
        </div>
      )}

      {isStale && (
        <div className="work-progress-stale-timestamp">last activity {staleHours}h ago</div>
      )}

      <div className="work-progress-title">
        {isIssue ? (
          <>
            <span className="work-progress-number">#{issueNumber}</span>
            <span className="work-progress-name">{issueTitle || `Issue #${issueNumber}`}</span>
          </>
        ) : (
          <span className="work-progress-version">{work.release.version}</span>
        )}
      </div>

      {/* Phase progress: N/M from the plan file (#246), state pointer only as fallback */}
      {progress && (
        <div className="work-progress-phases">
          <div className="phase-segments">
            {progress.segments.map((segmentStatus, index) => {
              const phaseNum = index + 1;
              const planPhase = planPhases.find((p) => p.number === phaseNum);
              const duration = planPhase
                ? calculatePhaseDuration(planPhase.startedAt ?? null, planPhase.completedAt ?? null)
                : null;
              const durationStr = duration !== null ? ` (${formatDuration(duration)})` : "";
              return (
                <div
                  key={phaseNum}
                  className={`phase-segment segment-${segmentStatus}`}
                  title={`Phase ${phaseNum}: ${segmentStatus}${durationStr}`}
                />
              );
            })}
          </div>
          <span
            className="work-progress-text"
            title={progress.source === "plan" ? "Phases done, from the plan file" : "Phase pointer from state.json (no plan file)"}
          >
            {progress.done}/{progress.total} phases
            {isParallel && parallelExecution && (
              <span
                className="parallel-badge"
                title={`Phases ${parallelExecution.phases.join(", ")} running in parallel`}
              >
                parallel: {parallelExecution.phases.length}
              </span>
            )}
            {liveTimer && <span className="work-progress-timer"> {liveTimer}</span>}
            {!liveTimer && totalDuration > 0 && (
              <span className="work-progress-total-duration"> ({formatDuration(totalDuration)})</span>
            )}
          </span>
        </div>
      )}

      {!isIssue && (
        <div className="work-progress-release">
          <span>
            {work.release.completedIssues?.length ?? 0} / {work.release.issues.length} issues
          </span>
          {work.release.currentIssue && (
            <span className="work-progress-current">
              Working on #{work.release.currentIssue}
            </span>
          )}
        </div>
      )}

      {isIssue && !showConfirmRemove && (
        <div className="work-progress-actions">
          {resumeAction !== null && (
            <button
              type="button"
              className="work-action-btn work-action-btn--primary"
              onClick={handleResume}
              disabled={resumeDisabled}
              title={`Sends "${resumeAction.command}" to the issue's terminal`}
            >
              {resumeAction.label}
            </button>
          )}
          <button
            className="work-action-btn"
            onClick={(e) => {
              e.stopPropagation();
              if (pauseBlocked === null) handleAction('pause');
            }}
            disabled={pauseBlocked !== null}
            title={pauseBlocked ?? "Pause this work item"}
          >
            Pause
          </button>
          <button
            className="work-action-btn"
            onClick={(e) => {
              e.stopPropagation();
              if (resetBlocked === null) handleAction('reset');
            }}
            disabled={resetBlocked !== null}
            title={resetBlocked ?? "Reset to pending"}
          >
            Reset
          </button>
          <button
            className="work-action-btn work-action-btn--danger"
            onClick={(e) => {
              e.stopPropagation();
              setShowConfirmRemove(true);
            }}
            title="Remove this work item"
          >
            Remove
          </button>
        </div>
      )}

      {showConfirmRemove && (
        <div className="work-progress-confirm-remove">
          <span>Remove this item?</span>
          <button
            onClick={(e) => {
              e.stopPropagation();
              handleAction('remove');
              setShowConfirmRemove(false);
            }}
          >
            Confirm
          </button>
          <button
            onClick={(e) => {
              e.stopPropagation();
              setShowConfirmRemove(false);
            }}
          >
            Cancel
          </button>
        </div>
      )}
    </div>
  );
}
