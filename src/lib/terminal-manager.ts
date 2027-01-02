// terminal-manager: owns the live xterm.js instances and their PTY connections.
//
// Key design (same trick maiTerm/termul use):
//   We DO NOT destroy an xterm instance when the user switches tabs.
//   Each tab keeps a cached Terminal + pty pair; switching tabs just
//   re-parents the cached DOM node into the visible container.
//   That preserves scrollback and avoids re-spawning shells.

import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { SerializeAddon } from "@xterm/addon-serialize";
import { SearchAddon } from "@xterm/addon-search";
import { WebglAddon } from "@xterm/addon-webgl";
import { Unicode11Addon } from "@xterm/addon-unicode11";
import { ensureTerminalFontLoaded } from "./terminal-font";
import { installWebglGlyphAtlas } from "./webgl-glyph-atlas";
import { detectIsMac, shouldOpenLink } from "./link-modifier";
import { openUrl } from "./opener";
import { clipboardWrite, clipboardRead } from "./clipboard";
import { matchClipboardShortcut } from "./clipboard-shortcut";
import { registerClipboardOsc } from "./terminal-clipboard-osc";
import { encodeEnter } from "./enter-key";
import { encodeAltArrow } from "./terminal-alt-arrow";
import { createControlEnterHandler } from "./terminal-control-shortcut";
import { handleClickedToken } from "./file-link";
import { findPathSpans, pathSpanAtColumn } from "./file-link-classify";
import {
  computeTerminalUrlLinks,
  urlLinkAtPosition,
} from "./terminal-url-links";
import {
  harvestColumnMap,
  offsetToColumn,
  offsetToColumnExclusive,
  columnToOffset,
} from "./terminal-cell-columns";
import { sanitizeTabTitle } from "./tab-title";
import { attachOrphanCompositionEndGuard } from "./terminal-composition-guard";
import { shouldSuppressNativePaste } from "./paste-suppress";
import { shouldSuppressContextMenu } from "./context-menu-suppress";
import { spawn } from "./pty";
import { invoke } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { isWeb } from "./platform";
import {
  saveScrollback,
  loadScrollback,
  clearScrollback,
} from "./scrollback";
import { useLayoutStore } from "../stores/layout-store";
import { useProjectStore } from "../stores/project-store";
import { hostOf, matchesBinding, projectFor } from "./projects";
import { openProjectTab, projectError, mutateTab } from "./project-actions";
import { resolveScrollback, useSettingsStore } from "../stores/settings-store";
import { flushWorkspacePersistence, useWorkspaceStore } from "../stores/workspace-store";
import { markAttention } from "../stores/attention-store";
import { detectPtyAgent, readAgentScreen } from "./agent-pty";
import { setPtyObservation, useAgentPtyStore } from "../stores/agent-pty-store";
import { SHOW_CURSOR, shouldRestoreCursor } from "./cursor-visibility";
import { playAlertSound } from "./alert-sound";
import { collectLeafIds, findLeaf } from "./pane-tree";
import { flushLogs, getVerbose, logger } from "./logger";
import {
  disconnectAllWorkspaceHosts,
  isRemoteWorkspace,
  transportForWorkspace,
} from "./workspace-sync";
import { buildResumeCommand } from "./agent-detect";
import {
  formatLatencySummary,
  makeInputLatencyTracker,
} from "./input-latency";
import {
  installTerminalRenderVisibility,
  type TerminalRenderMode,
} from "./terminal-renderer-visibility";
import {
  fitSession,
  locatePane,
  measureTerminalFont,
  sessions,
  xtermCore,
  type Session,
} from "./terminal-session";
import {
  applyChromeVars,
  applyDividerVars,
  applyUiFontVar,
  clearAllTextureAtlases,
  currentAppearance,
  xtermThemeFor,
} from "./terminal-appearance";
import { snapshotAllAgents } from "./terminal-agent-env";

const isMac = typeof navigator !== "undefined" && detectIsMac();
const isLinux =
  typeof navigator !== "undefined" &&
  navigator.userAgent.toLowerCase().includes("linux");

/** A title must stay unchanged this long before it becomes the stored name. */
const TITLE_SETTLE_MS = 2_000;
/** Delay before snapshotting a pane that was just hidden by a tab switch. */
const DETACH_PERSIST_DELAY_MS = 1_000;
/** Upper bound for the window-close flush before the window is destroyed. */
const CLOSE_FLUSH_DEADLINE_MS = 2_000;
const AGENT_SCREEN_SAMPLE_MS = 300;

let windowRenderMode: TerminalRenderMode = "active";

function updateWindowRenderMode(focused: boolean): void {
  const mode = document.hidden ? "hidden" : focused ? "active" : "throttled";
  if (mode === windowRenderMode) return;
  windowRenderMode = mode;
  document.documentElement.toggleAttribute("data-window-inactive", mode !== "active");
  for (const s of sessions.values()) {
    if (s.el.isConnected) s.renderVisibility?.setMode(mode);
  }
}

// Lazily-resolved, cached home directory. Used to expand `~`-prefixed paths in
// clicked terminal tokens. Resolved once on first need; failures (non-Tauri /
// no API) leave it undefined and `~` paths simply aren't expanded.
let homeDirCache: string | undefined;
let homeDirProbe: Promise<void> | null = null;
function primeHomeDir(): void {
  if (homeDirCache !== undefined || homeDirProbe) return;
  homeDirProbe = (async () => {
    try {
      const { homeDir } = await import("@tauri-apps/api/path");
      homeDirCache = (await homeDir()).replace(/\/+$/, "");
    } catch {
      /* non-Tauri or unavailable — leave undefined */
    }
  })();
}

// Git auto-refresh hook. The git sidebar wants to re-read status whenever a
// command that might touch the working tree finishes. The cleanest signal we
// already have is OSC 7 (emitted by the shell's precmd hook on every prompt),
// which fires exactly once per command. We debounce it so a burst of prompts
// (e.g. a script printing several) collapses into a single refresh, and we go
// through a registered callback rather than importing git-store here to keep
// the dependency direction one-way (git-store already imports this module).
let onCommandSettledCb: (() => void) | null = null;
let commandSettledTimer: ReturnType<typeof setTimeout> | null = null;

/** Register the callback invoked (debounced) after each shell prompt. */
export function setOnCommandSettled(cb: (() => void) | null): void {
  onCommandSettledCb = cb;
}

/** Fire the settled callback, debounced ~250ms to coalesce prompt bursts. */
function scheduleCommandSettled(): void {
  if (!onCommandSettledCb) return;
  if (commandSettledTimer) clearTimeout(commandSettledTimer);
  commandSettledTimer = setTimeout(() => {
    commandSettledTimer = null;
    onCommandSettledCb?.();
  }, 250);
}

/**
 * Per-pane callbacks fired when the shell process exits, so the UI can close
 * the dead pane. Registered by PaneTerminal; keyed by pane/tab id.
 */
const exitListeners = new Map<string, (tabId: string) => void>();
const controlListeners = new Map<string, (readOnly: boolean) => void>();

/** Register a callback invoked when the given pane's shell process exits. */
export function onSessionExit(tabId: string, cb: (tabId: string) => void) {
  exitListeners.set(tabId, cb);
}

/** Remove a previously registered exit callback. */
export function offSessionExit(tabId: string) {
  exitListeners.delete(tabId);
}

export function onSessionControl(
  tabId: string,
  cb: (readOnly: boolean) => void
) {
  controlListeners.set(tabId, cb);
  const session = sessions.get(tabId);
  if (session) cb(session.pty.readOnly);
}

export function offSessionControl(tabId: string) {
  controlListeners.delete(tabId);
}

/**
 * Persist a session's fully parsed current buffer to storage (best effort).
 * Skipped when nothing was parsed since the last snapshot: serializing a full
 * scrollback is tens of milliseconds per pane, and an idle pane would
 * otherwise rewrite identical megabytes to both databases every tick.
 */
async function persist(id: string, s: Session): Promise<void> {
  if (s.disposed || s.pty.readOnly) return;
  if (s.persistedSeq === s.pty.parsedSequence) return;
  try {
    await s.pty.waitForParserIdle(2_000);
    // The serializer omits the transient DEC 2026 mode. Keep the previous
    // checkpoint while the program is still writing this synchronized frame.
    if (s.disposed || !s.pty.isParserIdle() || s.term.modes.synchronizedOutputMode) return;
    const throughSeq = s.pty.parsedSequence;
    if (s.persistedSeq === throughSeq) return;
    const snapshot = s.serialize.serialize();
    saveScrollback(id, snapshot);
    // The daemon keeps the authoritative reconnect checkpoint. The local
    // SQLite copy remains as a migration/offline fallback during rollout.
    s.pty.checkpoint(snapshot);
    s.persistedSeq = throughSeq;
  } catch {
    /* serialize can throw on an empty/closed buffer */
  }
}

function recordPaneCwd(paneId: string, cwd: string) {
  if (sessions.get(paneId)?.pty.readOnly) return;
  const normalized = cwd.trim();
  if (!normalized) return;
  const store = useWorkspaceStore.getState();
  for (const w of store.workspaces) {
    for (const t of w.tabs) {
      const leaf = findLeaf(t.root, paneId);
      if (!leaf) continue;
      const tabCwdAlreadyCurrent =
        paneId !== t.activePaneId || t.cwd === normalized;
      if (leaf.cwd === normalized && tabCwdAlreadyCurrent) return;
      // The owner daemon parses the same OSC 7 and records the cwd in the
      // shared document itself; only the local projection needs updating.
      store.updatePaneCwd(w.id, t.id, paneId, normalized, { sync: false });
      return;
    }
  }
}

/**
 * Store a settled shell/agent title as the tab's fallback auto name. The live
 * tab label comes from the daemon's runtime title (see `tabDisplayName`);
 * this keeps a meaningful name in the shared document for clients and moments
 * without one. Only the tab's *active* pane may drive it, a customName always
 * wins, and the `autoTabTitle` setting gates it.
 */
function applyPaneTitle(paneId: string, rawTitle: string) {
  if (!useSettingsStore.getState().autoTabTitle) return;
  if (sessions.get(paneId)?.pty.readOnly) return;
  const located = locatePane(paneId);
  if (!located) return;
  const { store, workspaceId, tabId } = located;
  const tab = store.workspaces
    .find((w) => w.id === workspaceId)
    ?.tabs.find((t) => t.id === tabId);
  // File-viewer tabs have no shell; a multi-pane tab follows only its active
  // pane so two panes don't ping-pong the name.
  if (!tab || tab.file || tab.activePaneId !== paneId) return;
  const name = sanitizeTabTitle(rawTitle);
  if (!name) return;
  store.setTabAutoName(workspaceId, tabId, name);
}

/**
 * Re-apply a pane's last shell/agent-reported title as the tab's auto name.
 * Used right after a tab's manual `customName` is cleared, so the tab snaps
 * back to the live title immediately instead of waiting for the next OSC 0/2
 * redraw (an idle shell might not emit one for a while). No-op when the pane
 * never reported a usable title — the tab then keeps its existing auto name.
 */
export function reapplyPaneTitle(paneId: string) {
  const s = sessions.get(paneId);
  if (s?.lastTitle) applyPaneTitle(paneId, s.lastTitle);
}

/**
 * Whether the given pane is the one the user is currently looking at: it must
 * be the active pane of the active tab in the active workspace, AND the app
 * window itself must have focus. A bell here needs no attention flag — the user
 * is already watching. Anything else (a background tab/workspace, or a
 * backgrounded window) does warrant a nudge.
 */
function isPaneFocused(paneId: string): boolean {
  if (typeof document !== "undefined" && !document.hasFocus()) return false;
  return isPaneActive(paneId);
}

function isPaneActive(paneId: string): boolean {
  const store = useWorkspaceStore.getState();
  const ws = store.workspaces.find((w) => w.id === store.activeWorkspaceId);
  if (!ws || !ws.activeTabId) return false;
  const tab = ws.tabs.find((t) => t.id === ws.activeTabId);
  return tab?.activePaneId === paneId;
}

function closePaneForExitedSession(paneId: string) {
  const store = useWorkspaceStore.getState();
  for (const w of store.workspaces) {
    for (const t of w.tabs) {
      if (!findLeaf(t.root, paneId)) continue;
      disposeSession(paneId);
      store.closePane(w.id, t.id, paneId);
      return;
    }
  }
  disposeSession(paneId);
}

/**
 * Guarantee one full repaint on the frame after a renderer-invalidating
 * transition. This deliberately stays off the ordinary output path: entering
 * or leaving the alternate buffer and falling back from WebGL are rare, while
 * vim/OpenCode can otherwise remain on a cleared, perfectly static frame with
 * no later bytes to trigger another render.
 */
function scheduleFullTerminalRefresh(s: Session, reason: string): void {
  if (
    s.disposed || !s.el.isConnected || windowRenderMode === "hidden" ||
    s.fullRefreshFrame !== undefined
  ) return;
  s.fullRefreshFrame = requestAnimationFrame(() => {
    s.fullRefreshFrame = undefined;
    if (s.disposed || !s.opened || !s.el.isConnected || windowRenderMode === "hidden") return;
    try {
      s.term.refresh(0, s.term.rows - 1);
      logger.debug(
        "term",
        `forced full refresh pane=${s.el.dataset.paneId ?? "?"} reason=${reason}`
      );
    } catch {
      /* renderer was replaced/disposed again before the recovery frame */
    }
  });
}

function pickShell(): { cmd: string; args: string[] } {
  if (isWeb) return { cmd: "", args: ["-l"] };
  const ua = navigator.userAgent.toLowerCase();
  if (ua.includes("windows")) {
    return { cmd: cachedShell ?? "powershell.exe", args: [] };
  }
  // macOS / Linux: spawn the user's *actual* login shell (resolved from $SHELL
  // by the Rust backend), not a hardcoded /bin/bash. Hardcoding bash breaks
  // accounts whose default shell is zsh — their zsh-only rc files get sourced
  // under bash and throw a wall of syntax errors. `-l` makes it a login shell
  // so the usual profile is loaded.
  const shell = cachedShell ?? "/bin/zsh";
  return { cmd: shell, args: ["-l"] };
}

/** Cached login shell path, resolved once from the Rust backend at startup. */
let cachedShell: string | null = null;

/**
 * Resolve the user's real login shell from the backend and cache it.
 * Call this once at app startup, before any pane spawns. Safe to call again;
 * failures fall back to the platform default inside pickShell().
 */
export async function initShell(): Promise<void> {
  if (isWeb || cachedShell) return;
  try {
    const sh = await invoke<string>("default_shell");
    if (sh && sh.trim()) cachedShell = sh.trim();
  } catch {
    // leave cachedShell null; pickShell() uses a sane platform default
  }
}

/**
 * Get (or lazily create) the session for a tab.
 * The PTY/shell is only spawned the first time a tab becomes visible.
 */
export function getOrCreateSession(tabId: string, cwd: string): Session {
  let s = sessions.get(tabId);
  if (s && !s.disposed) return s;

  const el = document.createElement("div");
  el.dataset.paneId = tabId;
  el.style.width = "100%";
  el.style.height = "100%";

  const { theme, font, fontSize } = currentAppearance();
  applyChromeVars(theme.palette);
  applyDividerVars();
  applyUiFontVar();

  const term = new Terminal({
    fontFamily: font.stack,
    fontSize,
    cursorBlink: true,
    overviewRuler: { width: 10 },
    allowProposedApi: true,
    // Match the reference xterm consumer (VS Code). rescaleOverlappingGlyphs
    // scales a glyph that overflows its cell back down to cell width in the
    // WebGL renderer (default false) — without it, wide glyphs from Nerd/CJK
    // fonts whose natural advance exceeds the cell are clipped/rounded per
    // glyph, so they render at inconsistent sizes on the GPU path.
    rescaleOverlappingGlyphs: true,
    theme: xtermThemeFor(theme.palette),
    scrollback: resolveScrollback(useSettingsStore.getState().scrollbackLines),
  });
  const fit = new FitAddon();
  const serialize = new SerializeAddon();
  const search = new SearchAddon();
  const inputLatency = makeInputLatencyTracker();
  term.loadAddon(fit);
  term.loadAddon(serialize);
  term.loadAddon(search);
  // Unicode 11 width tables (xterm defaults to Unicode 6). Match VS Code so the
  // cell-count for wide/ambiguous characters agrees with what modern shells and
  // fonts assume. Must activate the version after loading the addon.
  try {
    term.loadAddon(new Unicode11Addon());
    term.unicode.activeVersion = "11";
  } catch (e) {
    logger.warn("term", `unicode11 addon unavailable: ${String(e)}`);
  }
  // Web-URL link provider. We DON'T use @xterm/addon-web-links: it only stitches
  // a URL back together across *soft*-wrapped rows (`isWrapped`), so a long URL
  // that a CLI program hard-wraps at the terminal width (its own newline, so the
  // continuation row has `isWrapped === false`) is only clickable on its first
  // row. `computeUrlLinks` joins continuation rows when the previous row fills
  // the width too, so the whole URL becomes one multi-row clickable link.
  term.registerLinkProvider({
    provideLinks(lineNumber, callback) {
      const links = computeTerminalUrlLinks(term, lineNumber);
      if (links.length === 0) {
        callback(undefined);
        return;
      }
      callback(
        links.map((link) => ({
          // IBufferRange is 1-based; end-inclusive on x, and may span rows.
          range: {
            start: { x: link.startCol + 1, y: link.startRow + 1 },
            end: { x: link.endCol, y: link.endRow + 1 },
          },
          text: link.url,
          activate: (event: MouseEvent, uri: string) => {
            if (
              !shouldOpenLink(
                event,
                isMac,
                useSettingsStore.getState().requireModifierForLinks
              )
            )
              return;
            void openUrl(uri).catch((err) => {
              console.warn("openUrl failed", uri, err);
            });
          },
        }))
      );
    },
  });
  // File-path link provider: makes path-like tokens in terminal output
  // clickable (Cmd/Ctrl+click, same modifier gate as web links). Resolution
  // is relative to the pane's live cwd; a recognized text type opens in the
  // built-in viewer, anything else is handed to the OS.
  primeHomeDir();
  term.registerLinkProvider({
    provideLinks(lineNumber, callback) {
      const buf = term.buffer.active;
      const bufLine = buf.getLine(lineNumber - 1);
      if (!bufLine) {
        callback(undefined);
        return;
      }
      const text = bufLine.translateToString(true);
      const spans = findPathSpans(text);
      if (spans.length === 0) {
        callback(undefined);
        return;
      }
      // findPathSpans returns string offsets; xterm ranges are terminal columns
      // (a wide CJK char is 1 string char but 2 columns), so translate per line.
      const map = harvestColumnMap(bufLine);
      callback(
        spans.map((span) => ({
          // IBufferRange is 1-based and end-inclusive.
          range: {
            start: { x: offsetToColumn(map, span.start) + 1, y: lineNumber },
            end: { x: offsetToColumnExclusive(map, span.end), y: lineNumber },
          },
          text: span.token,
          activate: (event: MouseEvent, token: string) => {
            if (
              !shouldOpenLink(
                event,
                isMac,
                useSettingsStore.getState().requireModifierForLinks
              )
            )
              return;
            const cur = sessions.get(tabId);
            const cwd = cur?.shellCwd ?? "";
            void handleClickedToken(
              token,
              cwd,
              homeDirCache,
              locatePane(tabId)?.workspaceId
            ).catch((err) => console.warn("file link open failed", token, err));
          },
        }))
      );
    },
  });
  // NOTE: `term.open(el)` is intentionally deferred to attachSession's first
  // real DOM insertion. The hookups below (parser/key/data wiring, scrollback
  // replay) don't depend on the renderer being live — they touch the parser,
  // the buffer and event emitters, all of which exist from Terminal
  // construction.

  // The legacy local snapshot only matters when the agent cannot provide the
  // screen: a brand-new shell without inherited history (it then sits above
  // the new prompt) or an owner host that is unreachable. An authoritative
  // reset replay supersedes it, so it is not parsed in that case.
  let legacySnapshot: string | undefined = loadScrollback(tabId) || undefined;
  let restoringScrollback = false;
  const writeLegacySnapshot = () => {
    const snapshot = legacySnapshot;
    legacySnapshot = undefined;
    if (!snapshot) return;
    restoringScrollback = true;
    term.write(snapshot, () => {
      restoringScrollback = false;
    });
    term.write("\r\n\x1b[90m[restored previous session]\x1b[0m\r\n");
  };

  const { cmd, args } = pickShell();
  // Spawn exactly where the pane says it should spawn. New-tab defaults are
  // applied when the tab is created in the workspace store; restore-on-launch
  // must use the saved pane cwd, otherwise a fixed default path can overwrite
  // the directory shown in the restored scrollback.
  const trimmedCwd = cwd.trim();
  const resolvedCwd = trimmedCwd && trimmedCwd !== "~" ? trimmedCwd : undefined;
  const owner = locatePane(tabId);

  const pty = spawn(cmd, args, {
    cols: term.cols || 80,
    rows: term.rows || 24,
    cwd: resolvedCwd,
    workspaceId: owner?.workspaceId ?? "local-default",
    paneId: tabId,
    hostId: owner?.hostId,
    sessionId: owner?.leaf.sessionId,
    // TERM_PROGRAM=Apple_Terminal makes /etc/zshrc (which on macOS ends with
    // `. /etc/zshrc_$TERM_PROGRAM`) install `update_terminal_cwd` as a precmd
    // hook. That hook emits OSC 7 on every prompt, which the OSC handler
    // below turns into a live `shellCwd` per pane — replacing the previous
    // lsof/pid path that never worked (plugin-pty's `pid` is a handle, not
    // an OS pid). On Linux distros that ship a similar zshrc hook this is a
    // no-op; on bare systems the lsof fallback still kicks in.
    env: {
      ...((globalThis as any).process?.env ?? {}),
      TERM: "xterm-256color",
      TERM_PROGRAM: "Apple_Terminal",
    },
  });

  // The parser sees both live PTY output and restored history. Only the
  // focused controller may turn its live OSC 52 output into a local copy.
  registerClipboardOsc(
    term.parser,
    () =>
      !restoringScrollback && !pty.replayingOutput && !pty.readOnly &&
      !!s && !s.disposed && s.el.isConnected && isPaneFocused(tabId) &&
      s.el.contains(document.activeElement),
    clipboardWrite,
    (error) => logger.warn("term", `OSC 52 clipboard write failed: ${String(error)}`)
  );

  // term.resize() emits onResize just like a user/container-driven fit. Mark
  // the synchronous agent projection so that callback repaints the terminal
  // but does not send the same dimensions back to the PTY. Without this
  // source guard, accepting the agent as authoritative creates an echo loop;
  // filtering by readOnly instead loses the first resize during a takeover.
  let applyingAgentResize = false;

  pty.onReplayBegin((reset) => {
    if (reset) legacySnapshot = undefined;
    else writeLegacySnapshot();
  });
  pty.onUnavailable(writeLegacySnapshot);
  // A fresh remote attach may require replacing a stale local xterm with the
  // agent checkpoint. Register this before the async attach can replay data.
  // RIS goes through the write queue: a synchronous term.reset() would run
  // before bytes already queued and let them reappear above the replay.
  pty.onReset(() => {
    term.write("\x1bc");
  });
  pty.onRemoteResize(({ cols, rows }) => {
    try {
      if (term.cols !== cols || term.rows !== rows) {
        applyingAgentResize = true;
        try {
          term.resize(cols, rows);
        } finally {
          applyingAgentResize = false;
        }
      }
    } catch {
      /* terminal may not be open yet */
    }
  });
  pty.onReadOnlyChange((readOnly) => {
    controlListeners.get(tabId)?.(readOnly);
    // Watchers must render with the controller's canonical character grid;
    // fitting to this client's container would reflow output differently.
    // Once control is acquired, fit exactly once so this client establishes
    // the new canonical size through the normal xterm onResize path.
    if (!readOnly) {
      requestAnimationFrame(() => fitSession(tabId));
    }
  });

  // Capture OSC 7 (`\e]7;file://host/percent-encoded-path\a`) emitted by the
  // shell on each prompt. Standard mechanism used by Apple Terminal, iTerm2,
  // Wezterm, Kitty, GNOME Terminal (via VTE) etc. Returning true tells xterm
  // we consumed the sequence so it isn't dispatched anywhere else.
  term.parser.registerOscHandler(7, (data) => {
    if (!data.startsWith("file://")) return false;
    const slash = data.indexOf("/", "file://".length);
    if (slash === -1) return false;
    try {
      const path = decodeURIComponent(data.slice(slash));
      if (s?.shellCwd !== path) {
        if (s) s.shellCwd = path;
        if (!pty.replayingOutput) recordPaneCwd(tabId, path);
      }
    } catch {
      /* malformed percent-encoding — leave shellCwd untouched */
    }
    // Replayed history repeats every old prompt; none of them is a command
    // finishing now.
    if (pty.replayingOutput || restoringScrollback) return true;
    // OSC 7 fires on every prompt, i.e. right after a command finishes — the
    // moment the working tree may have changed. Nudge the git sidebar to
    // re-read (debounced; no-ops when nothing is listening / panel closed).
    scheduleCommandSettled();
    // Re-assert cursor visibility. A remote program (a prompt theme, a TUI)
    // hides the cursor with `\e[?25l` and restores it with `\e[?25h`; if the
    // connection dies mid-render (ssh killed by sleep / network drop) the
    // restore never arrives and xterm stays "cursor hidden" forever — even
    // back at the local prompt (the vanished-cursor bug). OSC 7 comes from the
    // shell's precmd, so we're definitionally at a prompt where the cursor must
    // be visible. `\e[?25h` is idempotent, so re-emitting each prompt is a
    // no-op in the normal case; guard to the normal buffer so a full-screen TUI
    // that hides its cursor on purpose (alternate buffer) is left alone.
    if (shouldRestoreCursor(term.buffer.active.type)) {
      term.write(SHOW_CURSOR);
    }
    // The first prompt is the earliest moment the shell is ready to run a
    // command, so this is where we inject a queued agent-resume command.
    if (s) maybeInjectResume(s);
    return true;
  });

  const handleControlEnter = createControlEnterHandler({
    enabled: () => useSettingsStore.getState().takeControlOnEnter,
    readOnly: () => pty.readOnly,
    takeControl: async () => {
      const located = locatePane(tabId);
      if (!located || s?.disposed || s?.exited) return;
      await takeControlOfWorkspace(located.workspaceId);
    },
    onError: (error) => logger.warn(
      "pty", `take control on Enter failed pane=${tabId}: ${String(error)}`
    ),
  });
  // Modified Enter uses the legacy ESC+CR multiline sequence understood by
  // Claude Code's terminal setup; takeover must consume its Enter first.
  term.attachCustomKeyEventHandler((e) => {
    if (handleControlEnter(e)) return false;
    if (e.type !== "keydown") return true;
    // Clipboard shortcuts (Ctrl+Shift+C/V, or Cmd+C/V on mac). Bare Ctrl+C/V
    // never matches here, so SIGINT and literal input still reach the shell.
    const action = matchClipboardShortcut(e, isMac);
    if (action === "copy") {
      void copySelection(tabId);
      return false;
    }
    if (action === "paste") {
      // Stamp the moment so the native `paste` event webkit2gtk fires for this
      // same keypress can be recognized as the duplicate and swallowed.
      if (s) s.pasteViaShortcutAt = Date.now();
      void pasteInto(tabId);
      return false;
    }
    const altArrow = encodeAltArrow(e, isMac);
    if (altArrow) {
      e.preventDefault();
      pty.write(altArrow);
      return false;
    }
    if (e.key !== "Enter") return true;
    if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) {
      // Stamp the moment so the spurious `contextmenu` macOS WKWebView fires
      // for this same Ctrl-modified keydown can be recognized and swallowed
      // (Ctrl is the platform "secondary click" modifier). See
      // context-menu-suppress.ts / PaneTerminal.tsx.
      if (s) s.modifiedEnterAt = Date.now();
      pty.write(encodeEnter(e));
      return false; // skip xterm's default \r dispatch
    }
    return true;
  });
  // Copy-on-select (opt-in): mirror the selection into the clipboard as soon as
  // it changes. The setting is read live so toggling it takes effect without
  // recreating terminals (same stance as requireModifierForLinks).
  term.onSelectionChange(() => {
    if (!useSettingsStore.getState().copyOnSelect) return;
    const sel = term.getSelection();
    if (sel) void clipboardWrite(sel).catch(() => {});
  });
  // Attention bell: CLIs (and coding agents like Claude Code / OpenCode) ring
  // the terminal bell (BEL, \x07) when they pause for user input or hit an
  // error that needs a human. If that happens in a pane the user isn't looking
  // at, flag the pane so the status bar under the tabs surfaces it, and play a
  // chime (gated by the user setting + throttled). A bell in the *focused*
  // pane is ignored — the user is already there.
  term.onBell(() => {
    if (pty.replayingOutput || restoringScrollback || isPaneFocused(tabId)) return;
    markAttention(tabId);
    const { alertSoundEnabled, alertVolume } = useSettingsStore.getState();
    if (alertSoundEnabled) {
      playAlertSound({ volume: alertVolume });
    }
  });

  // Auto tab title: the live label follows the daemon's runtime title. Here a
  // title that stayed unchanged for a moment becomes the tab's stored fallback
  // name; agent spinners rewrite theirs every frame and must not turn into a
  // stream of revisioned document writes. Checks live in applyPaneTitle.
  term.onTitleChange((title) => {
    if (!s) return;
    if (title === s.lastTitle || pty.replayingOutput) return;
    s.lastTitle = title;
    if (s.titleTimer) clearTimeout(s.titleTimer);
    const session = s;
    s.titleTimer = setTimeout(() => {
      session.titleTimer = undefined;
      if (!session.disposed && session.lastTitle) applyPaneTitle(tabId, session.lastTitle);
    }, TITLE_SETTLE_MS);
  });

  // wire data both directions.
  // pty.onData yields Uint8Array; xterm's write() accepts Uint8Array directly.
  pty.onData((data: Uint8Array) => {
    const verbose = getVerbose();
    if (verbose) {
      inputLatency.markOutput(performance.now());
    }
    try {
      term.write(data, () => {
        pty.acknowledgeData(data);
        if (verbose) inputLatency.markParsed(performance.now());
      });
    } catch (error) {
      // xterm refuses writes once ~50 MB are pending. The bytes are gone, so
      // the pty must resynchronize instead of waiting for their callback.
      logger.warn("term", `write rejected pane=${tabId}: ${String(error)}`);
      pty.rejectData(data);
    }
  });
  term.onRender(() => {
    if (!getVerbose()) return;
    const summary = inputLatency.markRendered(performance.now());
    if (summary) logger.debug("perf", formatLatencySummary(summary));
  });
  term.onWriteParsed(() => {
    if (s) schedulePtyAgentSample(tabId, s);
  });
  // term.onData fires for every keystroke/paste leaving xterm toward the pty.
  term.onData((data: string) => {
    if (getVerbose()) inputLatency.start(performance.now());
    pty.write(data);
  });
  term.onResize(({ cols, rows }) => {
    logger.debug("term", `resize pane=${tabId} cols=${cols} rows=${rows}`);
    if (!applyingAgentResize) {
      try {
        pty.resize(cols, rows);
      } catch (e) {
        logger.warn("term", `resize forward failed pane=${tabId}: ${String(e)}`);
      }
    }
  });
  pty.onExit((e) => {
    logger.info("term", `session exit pane=${tabId} code=${e.exitCode}`);
    if (s?.disposed) return;
    if (s) {
      s.exited = true;
      clearPtyAgentSample(tabId, s);
    }
    term.writeln("\r\n\x1b[90m[process exited]\x1b[0m");
    // notify the app so it can close the now-dead pane (standard terminal
    // behavior: exiting the shell closes the split / tab).
    const cb = exitListeners.get(tabId);
    if (cb) cb(tabId);
    else closePaneForExitedSession(tabId);
  });

  s = {
    term,
    fit,
    serialize,
    search,
    pty,
    el,
    opened: false,
    disposed: false,
    exited: false,
    resumeInjected: false,
  };
  sessions.set(tabId, s);
  syncPtyAgent(tabId, s);

  // Full-screen programs use the alternate buffer. xterm clears the current
  // renderer synchronously on every normal↔alternate transition, then relies
  // on one debounced full repaint. Guarantee a repaint on the following frame
  // as well: a cached/detached pane or renderer swap can otherwise lose that
  // sole frame and remain blank because a settled vim/OpenCode emits no more
  // bytes to wake the renderer.
  const bufferRefresh = term.buffer.onBufferChange((buffer) => {
    if (!s || s.disposed || sessions.get(tabId) !== s) return;
    scheduleFullTerminalRefresh(s, `buffer-${buffer.type}`);
  });
  s.bufferRefreshCleanup = () => bufferRefresh.dispose();

  // A restored agent session replays its checkpoint/journal asynchronously.
  // The first attach rAF can run before those bytes have reached xterm, so a
  // one-shot scroll there targets an empty buffer and the completed replay can
  // remain parked at row 0. Once the initial replay is fully parsed, pin the
  // restored pane to its newest output. Later transport replays must not move a
  // user who deliberately scrolled up, and ordinary tab switches keep using
  // the viewport after attachment.
  let initialReplay = true;
  pty.onReplayComplete(() => {
    if (!initialReplay) return;
    initialReplay = false;
    if (!s || s.disposed || sessions.get(tabId) !== s) return;
    scrollSessionToBottom(tabId);
  });

  // Resume metadata reconstructs a dead agent session. Creating a new xterm
  // does not imply the PTY died: the daemon may have attached it to the still
  // running Claude/Codex TUI. Arm resume only when AgentPty confirms that it
  // had to spawn a replacement shell.
  pty.onFreshSpawn(() => {
    const located = locatePane(tabId);
    if (!located?.leaf.agent || !s || s.disposed) return;
    s.resumeInjected = false;
    s.pendingResume = buildResumeCommand(located.leaf.agent);
    // OSC 7 at the first shell prompt is the preferred trigger. Bare shells
    // without a cwd hook still need a bounded fallback.
    const captured = s;
    window.setTimeout(() => {
      if (!captured.disposed) maybeInjectResume(captured);
    }, 1500);
  });

  logger.info("term", `session created pane=${tabId} live_sessions=${sessions.size}`);
  return s;
}

/** Mount the cached terminal element into a visible container and fit it. */
export function attachSession(tabId: string, container: HTMLElement, cwd: string) {
  const s = getOrCreateSession(tabId, cwd);
  if (s.el.parentElement !== container) {
    container.appendChild(s.el);
  }
  // First attach: now that `el` is in the DOM, it's finally safe to call
  // `term.open()`. This is what wires up the renderer with real dimensions.
  // Subsequent re-attaches (tab switches) leave the renderer in place.
  if (!s.opened) {
    s.term.open(s.el);
    s.opened = true;
    s.renderVisibility = installTerminalRenderVisibility(
      xtermCore(s)?._renderService,
      windowRenderMode,
      () => s.term.refresh(0, s.term.rows - 1)
    );
    // GPU renderer: xterm's default DOM renderer repaints per-cell and is the
    // dominant source of keystroke-to-screen lag. Load the WebGL addon now that
    // the terminal is in the DOM (its contract requires open() first). On GPU
    // context loss we dispose the addon and drop our handle so xterm falls
    // back to the DOM renderer instead of rendering nothing. Construction can
    // throw when WebGL is unavailable (headless / blocked) — swallow and keep
    // the DOM renderer.
    try {
      const webgl = new WebglAddon();
      webgl.onContextLoss(() => {
        logger.warn("term", `webgl context lost pane=${tabId}; falling back to DOM`);
        s.glyphAtlasCleanup?.();
        s.glyphAtlasCleanup = undefined;
        try {
          webgl.dispose();
        } catch (error) {
          logger.error("term", `webgl fallback failed pane=${tabId}: ${String(error)}`);
        }
        if (s.webgl === webgl) s.webgl = undefined;
        // setRenderer(DOM) requests a debounced repaint. Add a following-frame
        // repaint too so a static alternate-buffer TUI cannot remain on the
        // cleared WebGL frame if that first request races a tab re-attach.
        scheduleFullTerminalRefresh(s, "webgl-fallback");
      });
      s.term.loadAddon(webgl);
      s.webgl = webgl;
      s.glyphAtlasCleanup = installWebglGlyphAtlas(
        webgl,
        clearAllTextureAtlases
      );
      // xterm measures and rasterizes synchronously, while macOS CoreText can
      // resolve local faces asynchronously. Startup normally preloads them;
      // this second guard also covers a pane opened during a live font change.
      const { font, fontSize } = currentAppearance();
      void ensureTerminalFontLoaded(font.stack, fontSize).then(() => {
        if (s.disposed || s.webgl !== webgl) return;
        const current = currentAppearance();
        if (current.font.stack !== font.stack || current.fontSize !== fontSize) {
          return;
        }
        // open() may have measured a fallback while CoreText loaded the real
        // face. Re-measure first so cell geometry and the new glyphs agree.
        measureTerminalFont(s);
        try {
          if (!s.pty.readOnly) s.fit.fit();
        } catch {
          /* detached or not measurable */
        }
        // addon-webgl shares atlases between equal terminal configs. Clearing
        // only this addon corrupts sibling models (xterm.js #6014), so every
        // live renderer must be invalidated synchronously before repaint.
        clearAllTextureAtlases();
      });
    } catch (e) {
      logger.warn("term", `webgl unavailable pane=${tabId}: ${String(e)}`);
    }
    // WebKitGTK alone emits orphan composition commits. Keep this workaround
    // off macOS/Windows so their balanced native IME lifecycle stays entirely
    // owned by xterm. The orphan IME commit is written straight to the PTY.
    if (isLinux) {
      s.compositionGuardCleanup = attachOrphanCompositionEndGuard(
        s.el,
        (data) => {
          try {
            s.pty.write(data);
          } catch {
            /* pty gone */
          }
        }
      );
    }
    // De-dupe paste on webkit2gtk: a keyboard paste shortcut runs pasteInto()
    // AND the browser fires a native `paste` event that xterm handles too. We
    // swallow that native duplicate (capture phase, before xterm's textarea
    // handler) only when it lands right after the shortcut fired. Middle-click
    // and menu pastes carry no shortcut stamp, so they pass through untouched.
    const onNativePaste = (e: Event) => {
      if (shouldSuppressNativePaste(s.pasteViaShortcutAt, Date.now())) {
        s.pasteViaShortcutAt = undefined;
        e.preventDefault();
        e.stopImmediatePropagation();
      }
    };
    s.el.addEventListener("paste", onNativePaste, true);
    s.pasteDedupeCleanup = () =>
      s.el.removeEventListener("paste", onNativePaste, true);

    // tmux / TUI mouse-mode link click bridge. When a program (tmux with
    // `mouse on`, or a full-screen TUI) turns on terminal mouse reporting,
    // xterm forwards clicks straight to the PTY and calls preventDefault —
    // so its LinkProvider `activate` never fires and Cmd/Ctrl+click on a URL or
    // file path does nothing. We install a capture-phase mousedown that runs
    // BEFORE xterm's own listener: only in mouse-reporting mode, only with the
    // link modifier held, and only when the click lands on a URL or path token,
    // we hit-test the clicked cell ourselves, open the target, and swallow the
    // event so it doesn't reach tmux. Everything else (plain clicks, non-link
    // cells, mouse mode off) passes through untouched — the normal LinkProvider
    // still works.
    const onCaptureMouseDown = (e: MouseEvent) => {
      if (e.button !== 0) return; // left click only
      const core = xtermCore(s);
      if (!core?.coreMouseService?.areMouseEventsActive) return; // mouse mode off → LinkProvider handles it
      if (
        !shouldOpenLink(
          e,
          isMac,
          useSettingsStore.getState().requireModifierForLinks
        )
      )
        return; // modifier gate not satisfied → let tmux have the click
      const bufSvc = core._bufferService;
      const screen = core.screenElement;
      const coords = core._mouseService?.getCoords?.(
        e,
        screen ?? s.el,
        bufSvc?.cols ?? s.term.cols,
        bufSvc?.rows ?? s.term.rows
      );
      if (!coords || !bufSvc) return;
      // getCoords returns 1-based [col, row] within the viewport; map to the
      // absolute buffer line via ydisp and to a 0-based column.
      const col = coords[0] - 1;
      const bufferRow = coords[1] - 1 + bufSvc.buffer.ydisp;
      const line = bufSvc.buffer.getLine(bufferRow);
      if (!line) return;
      // Reuse the LinkProvider's wrapped-row and CJK-aware URL ranges so the
      // mouse-mode path behaves exactly like the normal URL activation path.
      const urlLink = urlLinkAtPosition(
        computeTerminalUrlLinks(s.term, bufferRow + 1),
        bufferRow,
        col
      );
      if (urlLink) {
        e.preventDefault();
        e.stopImmediatePropagation();
        void openUrl(urlLink.url).catch((err) =>
          console.warn("web link open failed (mouse-mode)", urlLink.url, err)
        );
        return;
      }
      // `col` is a terminal column; pathSpanAtColumn hit-tests string offsets
      // (a wide CJK char spans 2 columns but 1 string char), so translate first.
      const text = line.translateToString(true);
      const offset = columnToOffset(harvestColumnMap(line), col);
      const span = pathSpanAtColumn(text, offset);
      if (!span) return; // not over a path → leave the click for tmux
      // We own this click: stop xterm from forwarding it to the PTY.
      e.preventDefault();
      e.stopImmediatePropagation();
      const cwd = sessions.get(tabId)?.shellCwd ?? "";
      void handleClickedToken(
        span.token,
        cwd,
        homeDirCache,
        locatePane(tabId)?.workspaceId
      ).catch((err) =>
        console.warn("file link open failed (mouse-mode)", span.token, err)
      );
    };
    s.el.addEventListener("mousedown", onCaptureMouseDown, true);
    s.linkClickBridgeCleanup = () =>
      s.el.removeEventListener("mousedown", onCaptureMouseDown, true);
  }
  s.renderVisibility?.setMode(windowRenderMode);
  // defer fit until layout settles
  requestAnimationFrame(() => {
    if (s.disposed || s.el.parentElement !== container) return;
    try {
      // Re-parented terminals may carry metrics measured while their previous
      // host was detached. This attach rAF is the first reliably measurable
      // point, so re-measure even when no explicit dirty flag survived.
      measureTerminalFont(s);
      if (!s.pty.readOnly) s.fit.fit();
      s.term.refresh(0, s.term.rows - 1);
      // xterm 6 keeps the virtual scrollbar and buffer offset with the
      // cached terminal. Only an explicit jump overrides that position.
      if (s.scrollToBottomOnAttach) {
        requestAnimationFrame(() => {
          if (s.disposed || s.el.parentElement !== container || !s.scrollToBottomOnAttach) return;
          s.term.scrollToBottom();
          s.scrollToBottomOnAttach = false;
        });
      }
      // don't steal focus from an open rename/search input (xterm's textarea
      // is allowed — that's the terminal itself getting focus).
      const ae = document.activeElement as HTMLElement | null;
      const editing =
        ae &&
        (ae.tagName === "INPUT" ||
          (ae.tagName === "TEXTAREA" && !s.el.contains(ae)));
      if (!editing && isPaneActive(tabId)) s.term.focus();
    } catch {
      /* container not measurable yet */
    }
  });
}

/** Detach (but keep alive) — called when switching away from a tab. */
export function detachSession(tabId: string) {
  const s = sessions.get(tabId);
  if (s && s.el.parentElement) {
    s.renderVisibility?.setMode("hidden");
    // Explicitly blur before removing the focused helper textarea. WebKit can
    // otherwise skip the native IME cancellation when its focused node is
    // detached, leaving the next composition unable to start cleanly.
    try {
      if (s.term.textarea === document.activeElement) s.term.blur();
    } catch {
      /* terminal was already detached */
    }
    // Snapshot after the newly shown tab has painted, not before it.
    if (s.persistTimer) clearTimeout(s.persistTimer);
    const session = s;
    s.persistTimer = setTimeout(() => {
      session.persistTimer = undefined;
      void persist(tabId, session);
    }, DETACH_PERSIST_DELAY_MS);
    s.el.parentElement.removeChild(s.el);
  }
}

/**
 * Tear down the cached xterm and every listener/timer attached to it. `pty`
 * decides what happens to the remote shell: killed on close, merely detached
 * when a remote tab is unloaded locally.
 */
function releaseSession(tabId: string, s: Session, pty: "kill" | "detach"): void {
  s.disposed = true;
  sessions.delete(tabId);
  controlListeners.delete(tabId);
  clearPtyAgentSample(tabId, s);
  s.renderVisibility?.dispose();
  s.compositionGuardCleanup?.();
  s.pasteDedupeCleanup?.();
  s.linkClickBridgeCleanup?.();
  s.bufferRefreshCleanup?.();
  if (s.fullRefreshFrame !== undefined) {
    cancelAnimationFrame(s.fullRefreshFrame);
    s.fullRefreshFrame = undefined;
  }
  if (s.titleTimer) clearTimeout(s.titleTimer);
  if (s.persistTimer) clearTimeout(s.persistTimer);
  s.glyphAtlasCleanup?.();
  try {
    if (pty === "kill") s.pty.kill();
    else s.pty.detach();
  } catch {
    /* already dead or detached */
  }
  // Release the GPU context before tearing down the terminal.
  try {
    s.webgl?.dispose();
  } catch {
    /* already disposed (e.g. after context loss) */
  }
  s.term.dispose();
  s.el.remove();
}

/** Permanently kill a tab's shell + terminal (called on tab close). */
export function disposeSession(tabId: string) {
  const s = sessions.get(tabId);
  if (!s) return;
  logger.info("term", `dispose pane=${tabId} pid=${s.pty.pid ?? "?"}`);
  releaseSession(tabId, s, "kill");
  // a deliberately closed pane should not resurrect on next launch
  clearScrollback(tabId);
}

/**
 * Drop this client's cached xterm + agent subscription without killing the
 * underlying PTY. Used for remote tabs the user wants to unload locally while
 * leaving the shell running on the owner host. Re-activating the tab will lazy
 * reattach from the pane's persisted session id.
 */
export function unloadSession(tabId: string) {
  const s = sessions.get(tabId);
  if (!s) return;
  logger.info("term", `unload pane=${tabId} pid=${s.pty.pid ?? "?"}`);
  try {
    saveScrollback(tabId, s.serialize.serialize());
  } catch {
    /* best-effort local snapshot; the agent journal remains authoritative */
  }
  releaseSession(tabId, s, "detach");
}

/**
 * Acquire write control for a workspace using the live pane transports when
 * available. This is stronger than only asking the workspace projection owner:
 * a mounted remote pane already knows the exact HostTransport it is attached
 * through, so it can update its own readOnly state immediately after the lease
 * is acquired.
 */
export async function takeControlOfWorkspace(workspaceId: string): Promise<void> {
  const store = useWorkspaceStore.getState();
  const workspace = store.workspaces.find((item) => item.id === workspaceId);
  if (!workspace) throw new Error(`workspace not found: ${workspaceId}`);

  const activeTab =
    workspace.tabs.find((tab) => tab.id === workspace.activeTabId) ??
    workspace.tabs.find((tab) => !tab.file);
  const activeTabPaneIds =
    activeTab && !activeTab.file
      ? new Set(collectLeafIds(activeTab.root))
      : new Set<string>();
  const activePaneId = activeTab && !activeTab.file ? activeTab.activePaneId : undefined;
  const live = workspace.tabs
    .filter((tab) => !tab.file)
    .flatMap((tab) => collectLeafIds(tab.root).map((paneId) => ({ paneId })))
    .map(({ paneId }) => ({ paneId, session: sessions.get(paneId) }))
    .filter(
      (item): item is { paneId: string; session: Session } =>
        !!item.session && !item.session.disposed
    )
    .sort(
      (a, b) =>
        paneControlPriority(a.paneId, activePaneId, activeTabPaneIds) -
        paneControlPriority(b.paneId, activePaneId, activeTabPaneIds)
    );

  if (live.length > 0) {
    const attemptedConnections = new Set<string>();
    const errors: string[] = [];
    for (const { paneId, session } of live) {
      const key = session.pty.controlConnectionId ?? `pane:${paneId}`;
      if (attemptedConnections.has(key)) continue;
      attemptedConnections.add(key);
      try {
        await session.pty.takeControl();
        if (!session.pty.readOnly) {
          // Establish the mounted pane's container as the new controller grid
          // immediately. The subscription also schedules a fit for sibling
          // panes, but this avoids waiting a frame before the active TUI gets
          // its SIGWINCH.
          fitSession(paneId);
          return;
        }
        errors.push(`${paneId}: still read-only`);
      } catch (error) {
        const message = `${paneId}: ${String(error)}`;
        errors.push(message);
        logger.warn("pty", `take control failed ${message}`);
      }
    }
    throw new Error(errors.join("; ") || "unable to take control");
  }

  const transport = transportForWorkspace(workspaceId);
  if (!transport) throw new Error("workspace host is offline");
  await transport.ensureControl(workspaceId, true);
}

function paneControlPriority(
  paneId: string,
  activePaneId: string | undefined,
  activeTabPaneIds: Set<string>
): number {
  if (paneId === activePaneId) return 0;
  if (activeTabPaneIds.has(paneId)) return 1;
  return 2;
}

/** Drop cached xterms whose authoritative workspace/pane was removed elsewhere. */
export function pruneSessionsToWorkspaceProjection(): void {
  const live = new Set<string>();
  for (const workspace of useWorkspaceStore.getState().workspaces) {
    for (const tab of workspace.tabs) {
      if (tab.file) continue;
      for (const paneId of collectLeafIds(tab.root)) live.add(paneId);
    }
  }
  for (const paneId of Array.from(sessions.keys())) {
    if (!live.has(paneId)) disposeSession(paneId);
  }
}

/** Re-fit the currently mounted terminal (call on window resize). */

/**
 * Scroll a pane's terminal to the bottom (newest output). Used when navigating
 * to a tab that rang the attention bell — the user wants to see the latest
 * output (the prompt the agent is waiting on), not wherever they'd left the
 * scrollback parked. Works whether the session is currently on-screen or
 * detached. A pending jump survives intervening attach/detach effects until
 * the viewport is attached and measured.
 */
export function scrollSessionToBottom(paneId: string): void {
  const s = sessions.get(paneId);
  if (!s || s.disposed) return;
  if (s.el.isConnected) {
    try {
      s.term.scrollToBottom();
    } catch {
      /* buffer not ready */
    }
  } else {
    s.scrollToBottomOnAttach = true;
  }
}

/** Whether the pane currently has a non-empty text selection. */
export function hasSelection(tabId: string): boolean {
  const s = sessions.get(tabId);
  return !!s && !s.disposed && s.term.hasSelection();
}

/**
 * Whether a `contextmenu` event for this pane should be ignored because it's
 * the spurious one macOS WKWebView fires alongside a Ctrl-modified Enter (which
 * we turn into ESC+CR). Consumes the timestamp so a genuine
 * right-click immediately after is still honored.
 */
export function shouldIgnoreContextMenu(tabId: string): boolean {
  const s = sessions.get(tabId);
  if (!s) return false;
  const ignore = shouldSuppressContextMenu(s.modifiedEnterAt, Date.now());
  if (ignore) s.modifiedEnterAt = undefined;
  return ignore;
}

/**
 * Copy the pane's current selection to the clipboard. Resolves to true when
 * something was copied, false when there was no selection.
 */
export async function copySelection(tabId: string): Promise<boolean> {
  const s = sessions.get(tabId);
  if (!s || s.disposed) return false;
  const sel = s.term.getSelection();
  if (!sel) return false;
  await clipboardWrite(sel);
  return true;
}

/**
 * Paste clipboard text into the pane. Goes through `term.paste`, which honors
 * the shell's bracketed-paste mode, rather than writing to the pty directly.
 */
export async function pasteInto(tabId: string): Promise<void> {
  const s = sessions.get(tabId);
  if (!s || s.disposed) return;
  const text = await clipboardRead();
  if (text) s.term.paste(text);
}

/** Focus a tab's terminal (e.g. after closing the search box). */
export function focusSession(tabId: string) {
  const s = sessions.get(tabId);
  if (s && !s.disposed) {
    try {
      s.term.focus();
    } catch {
      /* not mounted */
    }
  }
}

/** Snapshot every live session to storage. */
export async function persistAllSessions(): Promise<void> {
  // One pane per task so several large serializations never form a single
  // long main-thread stall.
  for (const [id, session] of Array.from(sessions)) {
    await persist(id, session);
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  await Promise.all(
    Array.from(sessions.values(), (session) => session.pty.flushCheckpoint())
  );
}

/**
 * Resolve the real current working directory of a session's shell.
 *
 * Preferred path: ask the OS by pid. Our native pty layer keys sessions by the
 * real child process id, so `s.pty.pid` can be passed to `process_cwd`. OSC 7
 * remains as a fallback for environments where process cwd probing is
 * unsupported.
 */
export async function getSessionCwd(paneId: string): Promise<string | null> {
  const s = sessions.get(paneId);
  if (!s || s.disposed) return null;
  // OSC 7 describes the interactive shell/TUI's own cwd (including inside
  // tmux) and is therefore more precise than probing the outer PTY child pid.
  if (s.shellCwd?.trim()) return s.shellCwd;
  const located = locatePane(paneId);
  if (located?.leaf.cwd && located.leaf.cwd !== "~") {
    return located.leaf.cwd;
  }
  const agentSessionId = s.pty.sessionId;
  if (located && agentSessionId) {
    try {
      const response = await transportForWorkspace(located.workspaceId)?.request({
        method: "get_cwd",
        params: { session_id: agentSessionId },
      });
      if (response?.kind === "cwd" && response.data.cwd?.trim()) {
        return response.data.cwd;
      }
    } catch {
      if (isRemoteWorkspace(located.workspaceId)) return s.shellCwd ?? null;
    }
  }
  if (located && isRemoteWorkspace(located.workspaceId)) {
    return s.shellCwd ?? null;
  }
  const pid = s.pty.pid;
  if (typeof pid === "number" && pid > 0) {
    try {
      const cwd = await invoke<string>("process_cwd", { pid });
      if (cwd && cwd.trim()) return cwd;
    } catch {
      /* fall through to shell-reported cwd */
    }
  }
  return s.shellCwd ?? null;
}

/**
 * Add a new tab in `workspaceId`, inheriting the cwd of that workspace's
 * currently active pane. Probes the real shell cwd first; falls back to the
 * tab's last-known cwd. Inheritance is scoped to the given workspace, so
 * switching workspaces doesn't leak cwd across them.
 */
export async function addTabInheritingCwd(workspaceId: string) {
  const store = useWorkspaceStore.getState();
  const ws = store.workspaces.find((w) => w.id === workspaceId);
  if (!ws) return;
  const inProjectView = useLayoutStore.getState().projectView;
  let cwd: string | undefined;
  const activeTab = ws.tabs.find((t) => t.id === ws.activeTabId);
  if (activeTab) {
    const real = await getSessionCwd(activeTab.activePaneId);
    const activeLeaf = findLeaf(activeTab.root, activeTab.activePaneId);
    if (real) {
      cwd = real;
      store.updatePaneCwd(ws.id, activeTab.id, activeTab.activePaneId, real, { sync: false });
    } else if (activeLeaf?.cwd && activeLeaf.cwd !== "~") {
      cwd = activeLeaf.cwd;
    } else if (activeTab.cwd && activeTab.cwd !== "~") {
      cwd = activeTab.cwd;
    }
  }
  if (inProjectView) {
    if (useWorkspaceStore.getState().activeWorkspaceId !== ws.id ||
        useWorkspaceStore.getState().activeWorkspace()?.activeTabId !== ws.activeTabId ||
        !useLayoutStore.getState().projectView) return;
    const project = projectFor(useProjectStore.getState().projects, ws);
    const binding = project?.bindings.find((b) => matchesBinding(b, ws));
    if (project) {
      await openProjectTab({
        projectId: project.id, name: project.name, hostId: hostOf(ws), workspaceId,
        cwd: cwd ?? binding?.rootCwd ?? "~",
      }).catch((error) => projectError(error, ws));
      return;
    }
    mutateTab(ws, () => store.addTab(workspaceId, undefined, cwd ?? "~"));
    return;
  }
  store.addTab(workspaceId, undefined, cwd);
}

/**
 * Inject a queued agent-resume command into a restored pane's shell, exactly
 * once. Fired from the first OSC 7 prompt (shell is ready) or a timeout
 * fallback. The command is written directly to the PTY.
 */
function maybeInjectResume(s: Session) {
  if (s.disposed || s.exited) return;
  if (!s.pendingResume || s.resumeInjected) return;
  s.resumeInjected = true;
  const cmd = s.pendingResume;
  s.pendingResume = undefined;
  try {
    s.pty.write(cmd + "\r");
  } catch {
    /* pty already gone */
  }
}


function clearPtyAgentSample(paneId: string, s: Session): void {
  clearTimeout(s.ptyAgentSampleTimer);
  s.ptyAgentSampleTimer = undefined;
  s.ptyAgentPendingIdle = false;
  setPtyObservation(paneId);
}

function syncPtyAgent(paneId: string, s: Session): void {
  if (s.disposed || s.exited) return;
  const agent = locatePane(paneId)?.leaf.agent;
  if (s.ptyAgentKind === agent?.kind && s.ptyAgentInstance === agent?.instanceId) return;
  clearPtyAgentSample(paneId, s);
  s.ptyAgentKind = agent?.kind;
  s.ptyAgentInstance = agent?.instanceId;
  schedulePtyAgentSample(paneId, s);
}

function schedulePtyAgentSample(paneId: string, s: Session): void {
  const kind = s.ptyAgentKind;
  if (!kind || s.disposed || s.exited || s.ptyAgentSampleTimer !== undefined) return;
  s.ptyAgentSampleTimer = setTimeout(() => {
    s.ptyAgentSampleTimer = undefined;
    if (s.term.modes.synchronizedOutputMode) {
      schedulePtyAgentSample(paneId, s);
      return;
    }
    // The daemon owns titles. A cached title can belong to a previous process.
    const observation = detectPtyAgent(kind, readAgentScreen(s.term));
    const previous = useAgentPtyStore.getState().observations.get(paneId);
    if (
      previous?.state === "executing" && observation?.state === "waiting" &&
      !s.ptyAgentPendingIdle
    ) {
      s.ptyAgentPendingIdle = true;
      schedulePtyAgentSample(paneId, s);
      return;
    }
    s.ptyAgentPendingIdle = false;
    if (observation) setPtyObservation(paneId, { ...observation, instanceId: s.ptyAgentInstance });
  }, AGENT_SCREEN_SAMPLE_MS);
}

if (typeof window !== "undefined") {
  let windowFocused = document.hasFocus();
  const onWindowFocus = (focused: boolean) => {
    windowFocused = focused;
    updateWindowRenderMode(windowFocused);
  };
  window.addEventListener("focus", () => onWindowFocus(true));
  window.addEventListener("blur", () => onWindowFocus(false));
  document.addEventListener("visibilitychange", () => updateWindowRenderMode(windowFocused));
  updateWindowRenderMode(windowFocused);

  // Output schedules screen samples directly. Recheck agent generations only
  // when the daemon or the user updates the workspace document.
  useWorkspaceStore.subscribe((state, previous) => {
    if (state.workspaces === previous.workspaces) return;
    for (const [paneId, s] of sessions) syncPtyAgent(paneId, s);
  });

  // Keep checkpoints and agent resume metadata current for crash recovery.
  window.setInterval(() => {
    void persistAllSessions();
    void snapshotAllAgents();
  }, 15_000);
  window.addEventListener("beforeunload", () => {
    void persistAllSessions();
    // beforeunload can't await — fire-and-forget; we rely on the 15s tick to
    // catch the recent state in practice.
    void disconnectAllWorkspaceHosts();
  });

  // Tauri's close event is async-capable. Intercept it once so we can flush the
  // current process cwd before the webview disappears; this closes the gap where
  // the user `cd`s and immediately quits before the 15s autosave tick.
  if (!isWeb) {
    try {
      const appWindow = getCurrentWindow();
      // Native focus covers desktop WebViews that skip the DOM window event.
      void appWindow.onFocusChanged(({ payload }) => onWindowFocus(payload)).catch(() => {});
      let closing = false;
      appWindow
        .onCloseRequested(async (event) => {
          if (closing) return;
          closing = true;
          event.preventDefault();
          try {
            // A half-dead SSH link must not keep the window open; the agent
            // journal already holds everything a reconnect needs.
            await Promise.race([
              persistAllSessions(),
              new Promise((resolve) => setTimeout(resolve, CLOSE_FLUSH_DEADLINE_MS)),
            ]);
          } finally {
            // destroy() tears the WebView down without beforeunload, so the
            // debounced offline cache would lose its last half second.
            flushWorkspacePersistence();
            flushLogs();
            await appWindow.destroy();
          }
        })
        .catch(() => {
          /* native window registration failed */
        });
    } catch {
      /* native window unavailable */
    }
  }
}
