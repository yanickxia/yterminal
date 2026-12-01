import { memo, useEffect, useRef, useState } from "react";
import {
  attachSession,
  detachSession,
  onSessionExit,
  offSessionExit,
  onSessionControl,
  offSessionControl,
  copySelection,
  pasteInto,
  hasSelection,
  shouldIgnoreContextMenu,
} from "../lib/terminal-manager";
import { fitSession } from "../lib/terminal-session";
import { ContextMenu, type MenuItem } from "./ContextMenu";
import { useSettingsStore } from "../stores/settings-store";

/**
 * One leaf == one live terminal. Mounts the cached xterm DOM node for this
 * pane id. Unlike the old single-terminal view, many of these are mounted at
 * once (one per visible pane).
 */
export const PaneTerminal = memo(function PaneTerminal({
  paneId,
  cwd,
  active,
  onFocusPane,
  onExit,
}: {
  paneId: string;
  cwd: string;
  active: boolean;
  onFocusPane: (paneId: string) => void;
  onExit: (paneId: string) => void;
}) {
  const containerRef = useRef<HTMLDivElement>(null);
  // Hold onExit behind a ref so the effect below only re-runs when the pane
  // itself changes — NOT on every parent render that recreates the callback
  // arrow inline. Without this, every App.tsx re-render (e.g. the 15s cwd
  // snapshot tick) tears down and re-mounts the xterm session, which raced
  // with the user's wheel events and made scroll jump around mid-browse.
  const onExitRef = useRef(onExit);
  onExitRef.current = onExit;
  // Mirror cwd through a ref. cwd changes (OSC 7 updates) must NOT trigger
  // the effect below — that would tear down a
  // live shell. But when the same PaneTerminal instance is reused for a
  // different pane (React reconciliation: activeTab switch, no `key`), the
  // effect re-runs with the new paneId and needs the *new* pane's cwd to
  // spawn its shell in the right place. Refreshing the ref on every render
  // gives us both: the effect deps stay `[paneId]` (no spurious re-runs) but
  // we read the latest cwd when the effect actually fires.
  const cwdRef = useRef(cwd);
  cwdRef.current = cwd;

  const [menu, setMenu] = useState<{ x: number; y: number } | null>(null);
  const [readOnly, setReadOnly] = useState(false);
  const takeControlOnEnter = useSettingsStore((s) => s.takeControlOnEnter);

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    // close this pane when its shell process exits (e.g. user types `exit`)
    onSessionExit(paneId, (id) => onExitRef.current(id));
    onSessionControl(paneId, setReadOnly);
    attachSession(paneId, container, cwdRef.current);
    return () => {
      offSessionExit(paneId);
      offSessionControl(paneId);
      detachSession(paneId);
    };
  }, [paneId]);

  // Refit only when the container is actually resized, not on every React
  // render. Re-fitting on every render fires spurious PTY resizes (SIGWINCH),
  // which makes full-screen TUIs (Claude Code, vim, htop) redraw repeatedly and
  // leave stacked/garbled output. A ResizeObserver fires only on real size
  // changes; fitSession itself is a no-op when cols/rows are unchanged.
  useEffect(() => {
    const container = containerRef.current;
    if (!container || typeof ResizeObserver === "undefined") return;
    let raf = 0;
    const ro = new ResizeObserver(() => {
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(() => fitSession(paneId));
    });
    ro.observe(container);
    return () => {
      cancelAnimationFrame(raf);
      ro.disconnect();
    };
  }, [paneId]);

  return (
    <div
      className={"pane-leaf" + (active ? " active" : "")}
      onMouseDown={() => onFocusPane(paneId)}
      onContextMenu={(e) => {
        e.preventDefault();
        // Suppress the spurious contextmenu macOS WKWebView fires alongside a
        // Ctrl-modified Enter (Ctrl is the platform secondary-click modifier);
        // otherwise Ctrl+Enter would pop this menu on every keypress.
        if (shouldIgnoreContextMenu(paneId)) return;
        setMenu({ x: e.clientX, y: e.clientY });
      }}
    >
      <div className="pane-host" ref={containerRef} />
      {readOnly && (
        <div className="pane-readonly-badge" title={takeControlOnEnter
          ? "Press Enter to take control, or use the workspace menu"
          : "Use the workspace menu to take control"}>
          REMOTE · READ ONLY{takeControlOnEnter ? " · ENTER TO CONTROL" : ""}
        </div>
      )}
      {menu && (
        <ContextMenu
          x={menu.x}
          y={menu.y}
          onClose={() => setMenu(null)}
          items={
            [
              {
                label: "Copy",
                disabled: !hasSelection(paneId),
                onClick: () => {
                  void copySelection(paneId);
                },
              },
              {
                label: "Paste",
                disabled: readOnly,
                onClick: () => {
                  void pasteInto(paneId);
                },
              },
            ] satisfies MenuItem[]
          }
        />
      )}
    </div>
  );
});
