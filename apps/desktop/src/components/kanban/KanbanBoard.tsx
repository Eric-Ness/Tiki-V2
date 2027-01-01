import { useMemo, useState, useCallback } from 'react';
import { invoke } from '@tauri-apps/api/core';
import {
  DndContext,
  DragOverlay,
  closestCorners,
  KeyboardSensor,
  PointerSensor,
  useSensor,
  useSensors,
  type DragStartEvent,
  type DragEndEvent,
} from '@dnd-kit/core';
import { arrayMove } from '@dnd-kit/sortable';
import { useIssuesStore, useKanbanStore, useTikiReleasesStore, useTerminalStore, useProjectsStore, useLayoutStore, useTikiStateStore, filterIssuesBySearch, EMPTY_TABS, EMPTY_COLUMN_ORDER } from '../../stores';
import { applyColumnOrder } from '../../stores/kanbanStore';
import type { GitHubIssue } from '../../stores';
import { KanbanColumn } from './KanbanColumn';
import { KanbanCard, type WorkItem } from './KanbanCard';
import { KanbanFilters } from './KanbanFilters';
import { getExecuteCommand } from './executeCommand';
import { classifyKanbanMove, type ColumnId } from './kanbanMoves';
import { useToastStore } from '../../stores/toastStore';
import { type DisplayColumn } from '../../utils/deriveDisplayStatus';
import {
  boardColumnOf,
  buildBoardColumns,
  deriveExecuteProgress,
  unionActiveWorkIssues,
  workStatusForRouting,
} from '../../utils/workDisplay';
import { useActiveWorkSources, useActiveWorkSourcesStore } from '../../hooks/useActiveWorkSources';
import './kanban.css';

/**
 * Side-effect handlers a cross-column kanban drag may invoke. Injected so the
 * dispatch decision (which action runs for which classified move) is unit-
 * testable without rendering the board or driving a dnd-kit event (#280).
 */
export interface KanbanMoveDispatchers {
  triggerExecution: (issueNumber: number, fromColumn: string) => void;
  requestShip: (issueNumber: number) => void;
  toast: (message: string) => void;
}

/**
 * Build the toast message for a cross-column drag that the board can't dispatch.
 * Terminal-state sources (completed) have no terminal-driven recovery, so they
 * get a generic line; everything else points the user at the terminal command.
 */
function undispatchableMoveMessage(issueNumber: number, sourceColumn: ColumnId): string {
  if (sourceColumn === 'completed') {
    return "This move isn't available from the board.";
  }
  return `Moving work backward from the board isn't supported — drive it from the terminal (e.g. /tiki:execute ${issueNumber}).`;
}

/**
 * Pure routing of a classified cross-column move to a side effect (#280). The
 * same-column 'reorder' case is handled earlier in handleDragEnd, so it is a
 * no-op here. Every cross-column move resolves to a dispatch or a toast — there
 * is no silent snap-back.
 */
export function dispatchKanbanMove(
  source: ColumnId,
  target: ColumnId,
  issueNumber: number,
  d: KanbanMoveDispatchers
): void {
  switch (classifyKanbanMove(source, target)) {
    case 'dispatch-execute':
      d.triggerExecution(issueNumber, source);
      break;
    case 'dispatch-ship':
      d.requestShip(issueNumber);
      break;
    case 'toast':
      d.toast(undispatchableMoveMessage(issueNumber, source));
      break;
    case 'reorder':
      // Handled by the same-column early-return in handleDragEnd; no-op here.
      break;
  }
}

// Column configuration mapping to Tiki work statuses
const COLUMN_CONFIG = [
  { id: 'open', title: 'Open', statuses: [] },
  { id: 'review', title: 'Review', statuses: ['pending', 'reviewing'] },
  { id: 'plan', title: 'Plan', statuses: ['planning'] },
  { id: 'execute', title: 'Execute', statuses: ['executing'] },
  { id: 'shipping', title: 'Shipping', statuses: ['shipping'] },
  { id: 'completed', title: 'Completed', statuses: ['completed'] },
] as const;

interface ColumnData {
  id: string;
  title: string;
  statuses: readonly string[];
  issues: GitHubIssue[];
}

export function KanbanBoard() {
  const issues = useIssuesStore((s) => s.issues);
  const searchQuery = useIssuesStore((s) => s.searchQuery);
  const projectId = useProjectsStore((s) => s.activeProjectId) ?? 'default';
  const releaseFilter = useKanbanStore((s) => s.releaseFilterByProject[projectId] ?? null);
  const orderByColumn = useKanbanStore((s) => s.orderByColumnByProject[projectId] ?? EMPTY_COLUMN_ORDER);
  const tikiReleases = useTikiReleasesStore((s) => s.releases);
  const tabs = useTerminalStore((s) => s.tabsByProject[projectId] ?? EMPTY_TABS);
  const activeTabId = useTerminalStore((s) => s.activeTabByProject[projectId] ?? null);
  const setActiveView = useLayoutStore((s) => s.setActiveView);
  const activeWork = useTikiStateStore((s) => s.activeWork);
  const recentIssues = useTikiStateStore((s) => s.recentIssues);
  const recentReleases = useTikiStateStore((s) => s.recentReleases);
  // activeWork issues the fetched (open-only, capped) list lacks are fetched by
  // number and unioned into the board (#310), plus plan phases for N/M (#246).
  useActiveWorkSources();
  const backfill = useActiveWorkSourcesStore((s) => s.issues);
  const plans = useActiveWorkSourcesStore((s) => s.plans);
  const [activeId, setActiveId] = useState<number | null>(null);
  const [shipConfirmation, setShipConfirmation] = useState<{ issueNumber: number; title: string } | null>(null);

  // Configure DnD sensors
  const sensors = useSensors(
    useSensor(PointerSensor, {
      activationConstraint: { distance: 8 },
    }),
    useSensor(KeyboardSensor)
  );

  // Get active terminal ID
  const getActiveTerminalId = useCallback((): string | null => {
    const activeTab = tabs.find((t) => t.id === activeTabId);
    return activeTab?.activeTerminalId || null;
  }, [tabs, activeTabId]);

  // Execute a command in the terminal
  const executeInTerminal = useCallback(async (command: string) => {
    const terminalId = getActiveTerminalId();
    if (!terminalId) {
      console.error('No active terminal found');
      return false;
    }
    try {
      await invoke('write_terminal', { id: terminalId, data: command + '\n' });
      return true;
    } catch (error) {
      console.error('Failed to write to terminal:', error);
      return false;
    }
  }, [getActiveTerminalId]);

  // Trigger execution for an issue
  const triggerExecution = useCallback(async (issueNumber: number, fromColumn: string) => {
    const command = getExecuteCommand(
      issueNumber,
      fromColumn,
      workStatusForRouting(activeWork[`issue:${issueNumber}`]),
    );

    // Record which terminal this issue's work is running in, so the detail
    // panel can offer a "Jump to terminal" action (#175).
    const terminalId = getActiveTerminalId();
    if (terminalId) {
      useTerminalStore.getState().associateWorkTerminal(issueNumber, terminalId);
    }

    // Switch to terminal view
    setActiveView('terminal');

    // Send command to terminal
    const success = await executeInTerminal(command);
    if (success) {
      console.log(`Started execution: ${command}`);
    }
  }, [activeWork, setActiveView, executeInTerminal, getActiveTerminalId]);

  // The fetched list plus unfetched activeWork issues (#310).
  const boardIssues = useMemo(
    () => unionActiveWorkIssues(issues, activeWork, backfill),
    [issues, activeWork, backfill],
  );

  // Show ship confirmation dialog
  const requestShipConfirmation = useCallback((issueNumber: number) => {
    // Only tracked cards can ship, and those are always on the board.
    const issue = boardIssues.find((i) => i.number === issueNumber)!;
    setShipConfirmation({ issueNumber, title: issue.title });
  }, [boardIssues]);

  // Actually trigger the ship command
  const confirmShip = useCallback(async (issueNumber: number) => {
    const command = `/tiki:ship ${issueNumber}`;

    // Record the terminal association for the "Jump to terminal" action (#175).
    const terminalId = getActiveTerminalId();
    if (terminalId) {
      useTerminalStore.getState().associateWorkTerminal(issueNumber, terminalId);
    }

    // Switch to terminal view
    setActiveView('terminal');

    // Send command to terminal
    const success = await executeInTerminal(command);
    if (success) {
      console.log(`Started shipping: ${command}`);
    }

    // Close the confirmation dialog
    setShipConfirmation(null);
  }, [setActiveView, executeInTerminal, getActiveTerminalId]);

  // Cancel ship operation
  const cancelShip = useCallback(() => {
    setShipConfirmation(null);
  }, []);

  // Open issue in GitHub (for context menu)
  const handleOpenInGitHub = useCallback((issue: GitHubIssue) => {
    window.open(issue.url, '_blank');
  }, []);

  const handleDragStart = (event: DragStartEvent) => {
    const id = event.active.id as number;
    setActiveId(id);
  };

  const handleDragEnd = (event: DragEndEvent) => {
    const { active, over } = event;
    setActiveId(null);

    if (!over) return;

    const issueNumber = active.id as number;
    const sourceColumn = getIssueColumn(issueNumber);
    if (!sourceColumn) return;

    // dnd-kit's `over.id` is either a column id (when dropping on empty space)
    // or another issue's number (when hovering over a sibling card).
    const overId = over.id;
    let targetColumn: string;
    if (typeof overId === 'string') {
      targetColumn = overId;
    } else {
      const overIssueColumn = getIssueColumn(overId as number);
      if (!overIssueColumn) return;
      targetColumn = overIssueColumn;
    }

    // Within-column reorder.
    if (sourceColumn === targetColumn) {
      const column = columns.find((c) => c.id === sourceColumn)!;
      const ids = column.issues.map((i) => i.number);
      const fromIdx = ids.indexOf(issueNumber);
      const toIdx = typeof overId === 'number' ? ids.indexOf(overId) : ids.length - 1;
      if (fromIdx === -1 || toIdx === -1 || fromIdx === toIdx) return;
      const reordered = arrayMove(ids, fromIdx, toIdx);
      useKanbanStore.getState().setColumnOrder(sourceColumn, reordered);
      return;
    }

    // Cross-column move: dispatch the two command-backed actions, or surface a
    // toast for any unsupported (backward/lateral/invalid) drag instead of
    // silently snapping back (#267/#280). The card still visually snaps back
    // (dnd-kit) but the user now gets feedback.
    dispatchKanbanMove(sourceColumn as ColumnId, targetColumn as ColumnId, issueNumber, {
      triggerExecution,
      requestShip: requestShipConfirmation,
      toast: (message) => useToastStore.getState().addToast(message, 'info'),
    });
  };

  // Get the issue being dragged for the overlay
  const activeIssue = activeId ? boardIssues.find((i) => i.number === activeId) : null;

  // Get all issue numbers that are assigned to any release
  const assignedIssueNumbers = useMemo(() => {
    const assigned = new Set<number>();
    tikiReleases.forEach((release) => {
      release.issues.forEach((i) => assigned.add(i.number));
    });
    return assigned;
  }, [tikiReleases]);

  // Release filter + search for in-flight cards; Completed cards are
  // search-filtered only (as before).
  const matchesSearch = useCallback(
    (issue: GitHubIssue) => filterIssuesBySearch([issue], searchQuery).length === 1,
    [searchQuery],
  );
  const includeInFlight = useCallback((issue: GitHubIssue) => {
    if (releaseFilter === 'unassigned') {
      if (assignedIssueNumbers.has(issue.number)) return false;
    } else if (releaseFilter) {
      const release = tikiReleases.find((r) => r.version === releaseFilter);
      if (release && !release.issues.some((i) => i.number === issue.number)) return false;
    }
    return matchesSearch(issue);
  }, [releaseFilter, tikiReleases, assignedIssueNumbers, matchesSearch]);

  // Every card, placed through deriveDisplayStatus (#222). Unions unfetched
  // activeWork issues (closed on GitHub while in flight keeps its card, with an
  // anomaly badge) and renders completed-status entries missing from history
  // (#310). History-only numbers stay out of in-flight columns (#219) unless
  // an in-flight entry outranks history (#304).
  const board = useMemo(() => buildBoardColumns({
    issues,
    activeWork,
    history: { recentIssues, recentReleases },
    backfill,
    completedCap: 50,
    include: includeInFlight,
    includeCompleted: matchesSearch,
  }), [issues, activeWork, recentIssues, recentReleases, backfill, includeInFlight, matchesSearch]);

  // Column of a card on the board. Placement is computed once, through the
  // single selector (#222, #310), in buildBoardColumns above. The drag
  // handlers read it only when called, after render.
  const getIssueColumn = useCallback((issueNumber: number): string | null => {
    return boardColumnOf(board, issueNumber);
  }, [board]);

  // Per-card view data: the derived display plus plan-derived N/M (#246).
  const workItemsMap: Map<number, WorkItem> = useMemo(() => {
    const map = new Map<number, WorkItem>();
    for (const cards of Object.values(board)) {
      for (const { issue, display } of cards) {
        const work = activeWork[`issue:${issue.number}`];
        const progress = work && work.type === 'issue'
          ? deriveExecuteProgress(plans[issue.number] ?? null, work.phase ?? null)
          : null;
        map.set(issue.number, {
          display,
          currentPhase: progress?.done,
          totalPhases: progress?.total,
        });
      }
    }
    return map;
  }, [board, activeWork, plans]);

  // Organize cards into the configured columns.
  const columns: ColumnData[] = useMemo(() => {
    return COLUMN_CONFIG.map((col) => ({
      ...col,
      issues: applyColumnOrder(board[col.id as DisplayColumn].map((c) => c.issue), orderByColumn[col.id]),
    }));
  }, [board, orderByColumn]);

  return (
    <DndContext
      sensors={sensors}
      collisionDetection={closestCorners}
      onDragStart={handleDragStart}
      onDragEnd={handleDragEnd}
      onDragCancel={() => setActiveId(null)}
    >
      <div className="kanban-board">
        <KanbanFilters />
        {issues.length === 0 && (
          <div className="kanban-no-issues-hint">
            No issues loaded. Click "Issues" in the sidebar to fetch from GitHub.
          </div>
        )}
        <div className="kanban-columns">
          {columns.map((column) => {
            const hasFailed = column.issues.some(
              (issue) => workItemsMap.get(issue.number)?.display.label === 'Failed'
            );
            return (
              <KanbanColumn
                key={column.id}
                id={column.id}
                title={column.title}
                issues={column.issues}
                workItems={workItemsMap}
                activeId={activeId}
                hasFailed={hasFailed}
                onExecute={(issueNumber) => triggerExecution(issueNumber, column.id)}
                onShip={requestShipConfirmation}
                onOpenInGitHub={handleOpenInGitHub}
              />
            );
          })}
        </div>
      </div>

      <DragOverlay>
        {activeIssue ? (
          <KanbanCard
            issue={activeIssue}
            workItem={workItemsMap.get(activeIssue.number)}
            isDragging
            columnId="drag-overlay"
            surfaceIssueNumbers={[]}
          />
        ) : null}
      </DragOverlay>

      {/* Ship Confirmation Dialog */}
      {shipConfirmation && (
        <div className="kanban-dialog-overlay" onClick={cancelShip}>
          <div className="kanban-dialog" onClick={(e) => e.stopPropagation()}>
            <h3 className="kanban-dialog-title">Ship Issue #{shipConfirmation.issueNumber}?</h3>
            <p className="kanban-dialog-message">
              This will commit changes, push to remote, and close the issue:
            </p>
            <p className="kanban-dialog-issue-title">{shipConfirmation.title}</p>
            <div className="kanban-dialog-actions">
              <button className="kanban-dialog-btn kanban-dialog-btn--cancel" onClick={cancelShip}>
                Cancel
              </button>
              <button className="kanban-dialog-btn kanban-dialog-btn--confirm" onClick={() => void confirmShip(shipConfirmation.issueNumber)}>
                Ship
              </button>
            </div>
          </div>
        </div>
      )}
    </DndContext>
  );
}
