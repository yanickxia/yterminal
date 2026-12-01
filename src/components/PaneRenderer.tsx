import { memo, useRef } from "react";
import type { PaneTree } from "../lib/types";
import { PaneTerminal } from "./PaneTerminal";

interface RenderProps {
  node: PaneTree;
  activePaneId: string;
  onFocusPane: (paneId: string) => void;
  onResize: (splitId: string, sizes: number[]) => void;
  onExitPane: (paneId: string) => void;
}

// Memoized on the node's identity: the workspace projection preserves object
// identity for unchanged subtrees, so unrelated updates skip whole splits.
export const PaneRenderer = memo(function PaneRenderer(props: RenderProps) {
  const { node, activePaneId, onFocusPane, onResize, onExitPane } = props;

  if (node.type === "leaf") {
    return (
      <PaneTerminal
        paneId={node.id}
        cwd={node.cwd}
        active={node.id === activePaneId}
        onFocusPane={onFocusPane}
        onExit={onExitPane}
      />
    );
  }

  const isRow = node.direction === "row";
  return (
    <div className={"split " + (isRow ? "split-row" : "split-col")}>
      {node.children.map((child, i) => (
        <div
          className="split-cell"
          key={child.id}
          style={{ flexBasis: `${node.sizes[i]}%` }}
        >
          <PaneRenderer {...props} node={child} />
          {i < node.children.length - 1 && (
            <Divider
              direction={node.direction}
              sizes={node.sizes}
              index={i}
              onCommit={(sizes) => onResize(node.id, sizes)}
            />
          )}
        </div>
      ))}
    </div>
  );
});

/** Smallest share (percent) a pane may be dragged down to. */
const MIN_PANE_PERCENT = 8;

function Divider({
  direction,
  sizes,
  index,
  onCommit,
}: {
  direction: "row" | "column";
  sizes: number[];
  index: number;
  onCommit: (sizes: number[]) => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  // The window listeners outlive this render; read the newest props via refs.
  const latest = useRef({ sizes, onCommit });
  latest.current = { sizes, onCommit };

  function onMouseDown(e: React.MouseEvent) {
    e.preventDefault();
    const cell = ref.current?.parentElement; // .split-cell i
    const next = cell?.nextElementSibling as HTMLElement | null; // .split-cell i+1
    const parent = cell?.parentElement; // .split
    if (!cell || !next || !parent) return;
    const isRow = direction === "row";
    const total = isRow ? parent.clientWidth : parent.clientHeight;
    const start = isRow ? e.clientX : e.clientY;
    const initial = latest.current.sizes;
    let current = initial;

    // Resize the two cells directly while dragging; each terminal's
    // ResizeObserver refits it. The store (and its persistence) sees one
    // commit on release instead of one per mouse move.
    function onMove(ev: MouseEvent) {
      const deltaPct = (((isRow ? ev.clientX : ev.clientY) - start) / total) * 100;
      const a = initial[index] + deltaPct;
      const b = initial[index + 1] - deltaPct;
      if (a < MIN_PANE_PERCENT || b < MIN_PANE_PERCENT) return;
      current = [...initial];
      current[index] = a;
      current[index + 1] = b;
      cell!.style.flexBasis = `${a}%`;
      next!.style.flexBasis = `${b}%`;
    }
    function onUp() {
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
      if (current !== initial) latest.current.onCommit(current);
    }
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
  }

  return (
    <div
      ref={ref}
      className={
        "divider " + (direction === "row" ? "divider-v" : "divider-h")
      }
      onMouseDown={onMouseDown}
    />
  );
}
