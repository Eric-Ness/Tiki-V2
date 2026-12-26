import { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useTerminalStore, useProjectsStore, EMPTY_TABS } from '../../stores';
import { getTerminalIds } from '../../stores/splitTree';
import { Terminal } from './Terminal';
import { TerminalSplit } from './TerminalSplit';
import { TerminalTabs } from './TerminalTabs';
import './Terminal.css';

export function TerminalPane() {
  const projectId = useProjectsStore((s) => s.activeProjectId) ?? 'default';
  // #296: read the FULL maps, not just the active project's slice, so every
  // VISITED project's terminal instances stay mounted across project switches
  // (scrollback / scroll position / running session view persist). Both are
  // stable references from the store, safe to select directly.
  const tabsByProject = useTerminalStore((s) => s.tabsByProject);
  const activeTabByProject = useTerminalStore((s) => s.activeTabByProject);
  const { addTab, removeTab, setActiveTab, splitTerminal, setActiveTerminal, updateTabStatus } = useTerminalStore();
  const activeProject = useProjectsStore((s) => s.getActiveProject());
  const hasInitialized = useRef(false);

  // Active project's tabs / active tab — drives the keyboard handler and the
  // "create initial tab if none" effect. The full maps above own rendering.
  const tabs = tabsByProject[projectId] ?? EMPTY_TABS;
  const activeTabId = activeTabByProject[projectId] ?? null;

  // Every terminal is rendered into an element of its own, which the split layout
  // puts in the right pane. Unmounting a Terminal ends its shell, and changing a
  // split remounts the panes, so a Terminal must not be a child of its pane.
  const [hosts] = useState(() => new Map<string, HTMLElement>());
  const hostFor = useCallback((terminalId: string) => {
    let host = hosts.get(terminalId);
    if (!host) {
      host = document.createElement('div');
      host.className = 'terminal-host';
      hosts.set(terminalId, host);
    }
    return host;
  }, [hosts]);
  const terminals = Object.values(tabsByProject).flatMap((projectTabs) =>
    projectTabs.flatMap((tab) => getTerminalIds(tab.splitRoot).map((terminalId) => ({ tabId: tab.id, terminalId })))
  );
  useEffect(() => {
    const live = new Set(terminals.map((t) => t.terminalId));
    for (const id of hosts.keys()) if (!live.has(id)) hosts.delete(id);
  });

  // Create initial tab for the ACTIVE project if it has none (so a freshly
  // activated project gets a terminal) without disturbing other projects' tabs.
  useEffect(() => {
    if (!hasInitialized.current && tabs.length === 0) {
      hasInitialized.current = true;
      addTab();
    }
  }, [tabs.length, addTab]);

  // Reset initialization flag when project changes so new projects get a tab
  useEffect(() => {
    hasInitialized.current = false;
  }, [projectId]);

  // Keyboard shortcuts
  const handleKeyDown = useCallback((e: KeyboardEvent) => {
    const isMac = navigator.platform.toUpperCase().indexOf('MAC') >= 0;
    const modifier = isMac ? e.metaKey : e.ctrlKey;

    if (!modifier) return;

    // Ctrl/Cmd + Shift + T: New tab.
    // Ctrl+T (no shift) is left untouched — bash readline binds it to transpose-chars.
    if (e.shiftKey && (e.key === 't' || e.key === 'T')) {
      e.preventDefault();
      addTab();
      return;
    }

    // Ctrl/Cmd + W: Close current tab — but ONLY when an xterm doesn't have focus.
    // In bash/zsh readline, Ctrl+W is unix-word-rubout (delete word backward).
    // Without this gate, typing Ctrl+W in the shell would kill the entire terminal.
    if (e.key === 'w' || e.key === 'W') {
      const target = e.target as HTMLElement | null;
      if (target?.closest('.xterm')) return;
      if (activeTabId) {
        e.preventDefault();
        removeTab(activeTabId);
      }
      return;
    }

    // Ctrl + Tab: Next tab
    if (e.key === 'Tab' && !e.shiftKey) {
      e.preventDefault();
      const currentIndex = tabs.findIndex(t => t.id === activeTabId);
      const nextIndex = (currentIndex + 1) % tabs.length;
      if (tabs[nextIndex]) {
        setActiveTab(tabs[nextIndex].id);
      }
      return;
    }

    // Ctrl + Shift + Tab: Previous tab
    if (e.key === 'Tab' && e.shiftKey) {
      e.preventDefault();
      const currentIndex = tabs.findIndex(t => t.id === activeTabId);
      const prevIndex = currentIndex <= 0 ? tabs.length - 1 : currentIndex - 1;
      if (tabs[prevIndex]) {
        setActiveTab(tabs[prevIndex].id);
      }
      return;
    }

    // Ctrl + Shift + H: Split horizontal
    if ((e.key === 'h' || e.key === 'H') && e.shiftKey) {
      e.preventDefault();
      const activeTab = tabs.find(t => t.id === activeTabId);
      if (activeTab && activeTabId) {
        splitTerminal(activeTabId, activeTab.activeTerminalId, 'horizontal');
      }
      return;
    }

    // Ctrl + Shift + \: Split vertical (was Ctrl+Shift+V, changed to avoid conflict with paste)
    if (e.key === '|' && e.shiftKey) {
      e.preventDefault();
      const activeTab = tabs.find(t => t.id === activeTabId);
      if (activeTab && activeTabId) {
        splitTerminal(activeTabId, activeTab.activeTerminalId, 'vertical');
      }
      return;
    }
  }, [activeTabId, addTab, removeTab, setActiveTab, splitTerminal, tabs]);

  useEffect(() => {
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [handleKeyDown]);

  return (
    <div className="terminal-pane">
      <TerminalTabs />
      <div className="terminal-instances">
        {/*
          #296: one group per VISITED project (a project only appears in
          tabsByProject once it has been activated, so never-opened projects
          render nothing and spawn no PTY — lazy mount for free). Each group is
          shown only when its project is active, the rest hidden via display:none
          so their xterm instances stay mounted and keep their scrollback. The
          Terminal's ResizeObserver refits when a hidden group becomes visible
          again, so a project switch re-sizes correctly with no extra wiring.
        */}
        {Object.entries(tabsByProject).map(([groupProjectId, groupTabs]) => {
          const groupActiveTabId = activeTabByProject[groupProjectId] ?? null;
          return (
            <div
              key={groupProjectId}
              className="terminal-project-group"
              style={{
                display: groupProjectId === projectId ? 'block' : 'none',
                position: 'absolute',
                inset: 0,
              }}
            >
              {groupTabs.map((tab) => (
                <div
                  key={tab.id}
                  className="terminal-instance"
                  style={{ display: tab.id === groupActiveTabId ? 'flex' : 'none' }}
                >
                  <TerminalSplit tabId={tab.id} node={tab.splitRoot} hostFor={hostFor} />
                </div>
              ))}
            </div>
          );
        })}
      </div>
      {terminals.map(({ tabId, terminalId }) =>
        createPortal(
          <div className="terminal-host" onClick={() => setActiveTerminal(tabId, terminalId)}>
            <Terminal
              terminalId={terminalId}
              cwd={activeProject?.path}
              onStatusChange={(status) => updateTabStatus(tabId, status)}
            />
          </div>,
          hostFor(terminalId),
          terminalId
        )
      )}
    </div>
  );
}
