// The registry of live terminal sessions. terminal-manager creates, attaches
// and tears them down; the modules split out of it (appearance, pane commands,
// agent environment) read the same map.

import type { Terminal } from "@xterm/xterm";
import type { FitAddon } from "@xterm/addon-fit";
import type { SerializeAddon } from "@xterm/addon-serialize";
import type { SearchAddon } from "@xterm/addon-search";
import type { WebglAddon } from "@xterm/addon-webgl";
import type { IPty } from "./pty";
import type { AgentKind } from "./types";
import type { BufferLineLike } from "./terminal-cell-columns";
import type {
  VisibilityPauseRenderService,
  installTerminalRenderVisibility,
} from "./terminal-renderer-visibility";
import { findLeaf } from "./pane-tree";
import { useWorkspaceStore } from "../stores/workspace-store";

export interface Session {
  term: Terminal;
  fit: FitAddon;
  serialize: SerializeAddon;
  search: SearchAddon;
  pty: IPty;
  /** the detached DOM element that hosts this terminal */
  el: HTMLDivElement;
  /**
   * Whether xterm's `open()` has been called for this session. xterm's
   * documented contract is that the parent passed to `open()` must already be
   * in the DOM; calling it on a detached node leaves the renderer with zero
   * dimensions and certain addon hooks misbehaving. We therefore defer
   * `open()` until the first real `attachSession` call.
   */
  opened: boolean;
  disposed: boolean;
  /** the shell process has exited (user typed `exit` or it died) */
  exited: boolean;
  /** An explicit jump to the latest output while this terminal is detached. */
  scrollToBottomOnAttach?: boolean;
  /**
   * Latest cwd reported by the shell via OSC 7 (`\e]7;file://host/path\a`),
   * refreshed on every prompt. Our native pty layer exposes the OS child pid,
   * so when this signal is stale or absent we can query the process directly.
   */
  shellCwd?: string;
  /**
   * Resume command queued for a restored pane. Injected once the shell is
   * ready (first OSC 7 prompt, or a timeout fallback for bare shells).
   */
  pendingResume?: string;
  /** Whether the queued resume command has already been injected. */
  resumeInjected: boolean;
  /**
   * Cleanup for the Linux-only orphan-composition guard, attached on first
   * `open()`. WebKitGTK IMEs commit CJK via an orphan `compositionend` with no
   * matching `compositionstart`, which xterm re-sends as the whole textarea
   * buffer — the "你好 → 你好你你好好…" duplication. See
   * terminal-composition-guard.ts.
   */
  compositionGuardCleanup?: () => void;
  /**
   * The GPU renderer addon, attached on first `open()` for a real speed-up over
   * xterm's default DOM renderer. Kept on the session so we can dispose it on
   * context loss (fall back to DOM) and on session teardown. `undefined` when
   * WebGL is unavailable (headless / no GPU) — xterm then uses the DOM renderer.
   */
  webgl?: WebglAddon;
  renderVisibility?: ReturnType<typeof installTerminalRenderVisibility>;
  /** Cleanup for yterminal's WebGL glyph atlas rasterization policy. */
  glyphAtlasCleanup?: () => void;
  /**
   * Cleanup for the alternate/normal-buffer repaint listener. xterm clears
   * the renderer synchronously on a buffer switch but schedules the matching
   * full repaint through its frame debouncer. A cached full-screen TUI can be
   * left permanently blank if that one repaint is lost while re-parenting or
   * changing renderers, because it may emit no more output afterward.
   */
  bufferRefreshCleanup?: () => void;
  /** Coalesced recovery frame shared by buffer switches and renderer fallback. */
  fullRefreshFrame?: number;
  /**
   * When a keyboard paste shortcut (Ctrl+Shift+V / Cmd+V) fires, we call
   * `pasteInto` ourselves. On webkit2gtk the same keypress ALSO emits a native
   * `paste` event that xterm handles — pasting twice. We stamp this timestamp
   * on the shortcut and swallow a native `paste` arriving right after it. See
   * paste-suppress.ts.
   */
  pasteViaShortcutAt?: number;
  /** Cleanup for the native-paste de-dupe listener. */
  pasteDedupeCleanup?: () => void;
  /** Cleanup for the tmux/TUI mouse-mode file-link click bridge listener. */
  linkClickBridgeCleanup?: () => void;
  /**
   * When a modified Enter (Ctrl/Cmd/Alt/Shift+Enter) is handled we emit the
   * Claude Code-compatible ESC+CR sequence (see enter-key.ts). On macOS, Ctrl
   * is the "secondary click" modifier, so that same keydown ALSO makes
   * WKWebView dispatch a `contextmenu` event — popping the Copy/Paste menu
   * unexpectedly. We stamp
   * this timestamp and swallow a `contextmenu` arriving right after it. See
   * context-menu-suppress.ts.
   */
  modifiedEnterAt?: number;
  /**
   * Latest sanitized-input title the shell/agent reported via OSC 0/2. Kept on
   * the session (not just the onTitleChange closure) so clearing a tab's manual
   * name can immediately re-apply the live title instead of waiting for the next
   * redraw. Empty until the first title event.
   */
  lastTitle?: string;
  /** Pending settle-debounce for syncing the tab's fallback auto name. */
  titleTimer?: ReturnType<typeof setTimeout>;
  /** Parsed sequence covered by the last stored snapshot/checkpoint. */
  persistedSeq?: number;
  /** Deferred snapshot after the pane was detached from the visible tab. */
  persistTimer?: ReturnType<typeof setTimeout>;
  ptyAgentKind?: AgentKind;
  ptyAgentInstance?: string;
  ptyAgentSampleTimer?: ReturnType<typeof setTimeout>;
  ptyAgentPendingIdle?: boolean;
}

export interface XtermCoreInternals {
  _charSizeService?: { hasValidSize?: boolean; measure?: () => void };
  _renderService?: VisibilityPauseRenderService;
  // The element xterm attaches its own mouse listeners to (rows layer). Used by
  // the tmux/TUI mouse-mode click bridge to map a screen click to a buffer cell.
  screenElement?: HTMLElement;
  // True while a TUI/tmux has enabled terminal mouse reporting; in that mode
  // xterm forwards clicks to the PTY and never fires the LinkProvider.
  coreMouseService?: { areMouseEventsActive?: boolean };
  // Maps a MouseEvent to 1-based [col, row] terminal coordinates within `el`.
  _mouseService?: {
    getCoords?: (
      event: MouseEvent,
      element: HTMLElement,
      cols: number,
      rows: number
    ) => [number, number] | undefined;
  };
  _bufferService?: {
    cols: number;
    rows: number;
    buffer: {
      ydisp: number;
      lines: { length: number };
      getLine: (i: number) => BufferLineLike | undefined;
    };
  };
}

export const sessions = new Map<string, Session>();

/** Locate a pane leaf and the workspace/tab it lives in. */
export function locatePane(paneId: string) {
  const store = useWorkspaceStore.getState();
  for (const w of store.workspaces) {
    for (const t of w.tabs) {
      const leaf = findLeaf(t.root, paneId);
      if (leaf)
        return {
          store,
          workspaceId: w.id,
          hostId: w.hostId ?? "local",
          tabId: t.id,
          leaf,
        };
    }
  }
  return null;
}

export function xtermCore(s: Session): XtermCoreInternals | undefined {
  return (s.term as unknown as { _core?: XtermCoreInternals })._core;
}

export function measureTerminalFont(s: Session): boolean {
  if (!s.el.isConnected) return false;
  try {
    xtermCore(s)?._charSizeService?.measure?.();
    return true;
  } catch {
    return false;
  }
}

export function fitSession(tabId: string) {
  const s = sessions.get(tabId);
  if (s && s.el.parentElement) {
    try {
      // Only resize when the proposed geometry actually differs, so we don't
      // emit redundant PTY resizes (SIGWINCH) that make TUIs repaint.
      const dims = s.pty.readOnly ? undefined : s.fit.proposeDimensions();
      if (
        dims &&
        Number.isFinite(dims.cols) &&
        Number.isFinite(dims.rows) &&
        (dims.cols !== s.term.cols || dims.rows !== s.term.rows)
      ) {
        s.fit.fit();
      }
    } catch {
      /* ignore */
    }
  }
}
