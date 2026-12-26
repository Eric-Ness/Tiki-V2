import { Fragment, useLayoutEffect, useRef } from 'react';
import { Panel, Group, Separator, type Layout } from 'react-resizable-panels';
import { useTerminalStore, useProjectsStore, EMPTY_TABS, type SplitTreeNode, type SplitDirection } from '../../stores';

interface TerminalSplitProps {
  tabId: string;
  node: SplitTreeNode;
  /** The element a terminal is rendered into (see TerminalPane). */
  hostFor: (terminalId: string) => HTMLElement;
}

/** Shows a terminal by placing its host element here. Moving it keeps it running. */
function TerminalSlot({ host }: { host: HTMLElement }) {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    ref.current?.appendChild(host);
  }, [host]);
  return <div ref={ref} className="terminal-slot" />;
}

interface SplitControlsProps {
  tabId: string;
  terminalId: string;
  showClose: boolean;
}

function SplitControls({ tabId, terminalId, showClose }: SplitControlsProps) {
  const { splitTerminal, closeSplit } = useTerminalStore();

  const handleSplit = (direction: SplitDirection) => (e: React.MouseEvent) => {
    e.stopPropagation();
    splitTerminal(tabId, terminalId, direction);
  };

  const handleClose = (e: React.MouseEvent) => {
    e.stopPropagation();
    closeSplit(tabId, terminalId);
  };

  return (
    <div className="terminal-split-controls">
      <button
        className="terminal-split-btn"
        onClick={handleSplit('horizontal')}
        title="Split horizontally (Ctrl+Shift+H)"
      >
        ⬓
      </button>
      <button
        className="terminal-split-btn"
        onClick={handleSplit('vertical')}
        title="Split vertically (Ctrl+Shift+\)"
      >
        ⬒
      </button>
      {showClose && (
        <button
          className="terminal-split-btn terminal-split-close"
          onClick={handleClose}
          title="Close split"
        >
          ×
        </button>
      )}
    </div>
  );
}

// Helper to count terminals in the tree
const countTerminals = (node: SplitTreeNode): number => {
  if (node.type === 'terminal') return 1;
  return node.children.reduce((sum, child) => sum + countTerminals(child), 0);
};

/** The layout of one tab: panes, handles and controls. TerminalPane owns the terminals. */
export function TerminalSplit({ tabId, node, hostFor }: TerminalSplitProps) {
  const projectId = useProjectsStore((s) => s.activeProjectId) ?? 'default';
  const tabs = useTerminalStore((s) => s.tabsByProject[projectId] ?? EMPTY_TABS);
  const updateSplitSizes = useTerminalStore((s) => s.updateSplitSizes);
  const tab = tabs.find((t) => t.id === tabId);
  const totalTerminals = tab ? countTerminals(tab.splitRoot) : 1;

  if (node.type === 'terminal') {
    const isActive = tab?.activeTerminalId === node.terminalId;
    return (
      <div className={`terminal-split-leaf ${isActive ? 'terminal-split-active' : ''}`}>
        <SplitControls
          tabId={tabId}
          terminalId={node.terminalId}
          showClose={totalTerminals > 1}
        />
        <TerminalSlot host={hostFor(node.terminalId)} />
      </div>
    );
  }

  // A panel is named by its place in the split, not by what it shows. Splitting
  // a pane swaps a terminal for a nested split in the same place, and
  // react-resizable-panels throws ("Previous layout not found") when a panel is
  // replaced by one with another id; React keys that follow the content cause the
  // same error. A split always has two children (closing one collapses it), so no
  // pane ever moves to another place. The Group is keyed, because closing a pane
  // can put a different split in this position.
  const getPanelId = (index: number) => `${node.id}-${index}`;

  const handleLayoutChange = (layout: Layout) => {
    // Convert layout map to sizes array in the same order as children
    const sizes = node.children.map((_, index) => layout[getPanelId(index)] ?? 50);
    updateSplitSizes(tabId, node.id, sizes);
  };

  return (
    <Group
      key={node.id}
      orientation={node.direction}
      onLayoutChange={handleLayoutChange}
      className="terminal-split-group"
    >
      {node.children.map((child, index) => {
        const panelId = getPanelId(index);
        return (
          <Fragment key={panelId}>
            <Panel
              id={panelId}
              defaultSize={node.sizes[index]}
              minSize={10}
              className="terminal-split-panel"
            >
              <TerminalSplit tabId={tabId} node={child} hostFor={hostFor} />
            </Panel>
            {index < node.children.length - 1 && (
              <Separator className="terminal-split-handle" />
            )}
          </Fragment>
        );
      })}
    </Group>
  );
}
