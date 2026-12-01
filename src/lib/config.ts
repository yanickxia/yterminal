// config: a plain JSON file on disk that mirrors the user's syncable settings,
// so it can be shared across machines (git, Dropbox, etc.) and edited by hand.
// The file lives at:
//   macOS / Linux: ~/.config/yterminal/config.json  (honors $XDG_CONFIG_HOME)
//   Windows:       %APPDATA%\yterminal\config.json
//
// The Rust backend owns the actual file IO (read_config / write_config /
// config_file_path commands). This module maps between that raw JSON and the
// Zustand settings store, validating every field against the known theme/font
// catalogs so a hand-edited file can never put the app into a broken state.

import { invoke } from "@tauri-apps/api/core";
import { isWeb } from "./platform";
import { THEMES, getAllFonts, UI_FONTS, DEFAULT_THEME_ID, DEFAULT_FONT_ID, DEFAULT_UI_FONT_ID } from "./themes";
import {
  useSettingsStore,
  MIN_FONT_SIZE,
  MAX_FONT_SIZE,
  MIN_UI_FONT_SIZE,
  MAX_UI_FONT_SIZE,
  DEFAULT_UI_FONT_SIZE,
  MIN_DIVIDER_WIDTH,
  MAX_DIVIDER_WIDTH,
  DEFAULT_DIVIDER_WIDTH,
  DEFAULT_DIVIDER_COLOR,
  MIN_SCROLLBACK_LINES,
  MAX_SCROLLBACK_LINES,
  DEFAULT_SCROLLBACK_LINES,
  SCROLLBACK_UNLIMITED,
  DEFAULT_CWD_MODE,
  DEFAULT_REQUIRE_MODIFIER_FOR_LINKS,
  DEFAULT_COPY_ON_SELECT,
  DEFAULT_AUTO_TAB_TITLE,
  DEFAULT_TAKE_CONTROL_ON_ENTER,
  DEFAULT_AGENT_STATUS_HOOKS,
  DEFAULT_AUTO_DOWNLOAD_UPDATES,
  DEFAULT_GITHUB_MIRROR,
  DEFAULT_UPDATE_HTTP_PROXY,
  type DefaultCwdMode,
} from "../stores/settings-store";

/** The on-disk schema. Kept intentionally small and stable. */
export interface YterminalConfig {
  /** schema version, for forward-compatible migrations */
  version: number;
  appearance: {
    /** theme id, e.g. "tokyo-night" (see themes.ts) */
    theme: string;
    /** font id, e.g. "jetbrains-mono" (see themes.ts) */
    font: string;
    /** interface (app-chrome) font id, e.g. "system" (see UI_FONTS in themes.ts) */
    uiFont: string;
    /** interface (app-chrome) font size in px, clamped to [MIN_UI_FONT_SIZE, MAX_UI_FONT_SIZE] */
    uiFontSize: number;
    /** font size in px, clamped to [MIN_FONT_SIZE, MAX_FONT_SIZE] */
    fontSize: number;
    /** pane divider line width in px (0 hides it) */
    dividerWidth: number;
    /** pane divider line color (any CSS color string) */
    dividerColor: string;
    /** xterm scrollback lines; 0 = unlimited */
    scrollbackLines: number;
  };
  /** Terminal behavior — currently just the default-cwd policy. */
  terminal: {
    defaultCwd: {
      /** "home" | "inherit" | "fixed" */
      mode: DefaultCwdMode;
      /** absolute path used when mode === "fixed" */
      fixedPath: string;
    };
    /** require Cmd/Ctrl to open links from terminal output (false = plain click) */
    requireModifierForLinks: boolean;
    /** auto-copy the terminal selection to the clipboard when it changes */
    copyOnSelect: boolean;
    /** let the shell/agent terminal title drive an un-renamed tab's name */
    autoTabTitle: boolean;
    takeControlOnEnter: boolean;
    /** install Claude Code hooks so agents report their exact run-state */
    agentStatusHooks: boolean;
  };
  /** Update behavior and updater-only network routing. */
  updates: {
    /** download after the startup check without opening a foreground dialog */
    autoDownload: boolean;
    /** GitHub accelerator prefix, or a template containing {url} */
    githubMirror: string;
    /** HTTP(S) forward proxy URL used for update checks/downloads */
    httpProxy: string;
  };
}

export const CONFIG_VERSION = 2;

type TerminalFlag = Exclude<keyof YterminalConfig["terminal"], "defaultCwd">;

/**
 * Boolean terminal settings stored under `terminal.<key>` with the same name
 * in the settings store. Adding one is a store field, its default, an entry
 * here and its UI control; serialization, validation, loading and saving all
 * derive from this list.
 */
const TERMINAL_FLAGS: ReadonlyArray<{ key: TerminalFlag; fallback: boolean }> = [
  { key: "requireModifierForLinks", fallback: DEFAULT_REQUIRE_MODIFIER_FOR_LINKS },
  { key: "copyOnSelect", fallback: DEFAULT_COPY_ON_SELECT },
  { key: "autoTabTitle", fallback: DEFAULT_AUTO_TAB_TITLE },
  { key: "takeControlOnEnter", fallback: DEFAULT_TAKE_CONTROL_ON_ENTER },
  { key: "agentStatusHooks", fallback: DEFAULT_AGENT_STATUS_HOOKS },
];

function terminalFlags(read: (flag: (typeof TERMINAL_FLAGS)[number]) => boolean) {
  return Object.fromEntries(
    TERMINAL_FLAGS.map((flag) => [flag.key, read(flag)])
  ) as Record<TerminalFlag, boolean>;
}

/** Build a config object from the current in-memory settings. */
export function configFromStore(): YterminalConfig {
  const s = useSettingsStore.getState();
  return {
    version: CONFIG_VERSION,
    appearance: {
      theme: s.themeId,
      font: s.fontId,
      uiFont: s.uiFontId,
      uiFontSize: s.uiFontSize,
      fontSize: s.fontSize,
      dividerWidth: s.dividerWidth,
      dividerColor: s.dividerColor,
      scrollbackLines: s.scrollbackLines,
    },
    terminal: {
      defaultCwd: {
        mode: s.defaultCwdMode,
        fixedPath: s.defaultCwdFixed,
      },
      ...terminalFlags(({ key }) => s[key]),
    },
    updates: {
      autoDownload: s.autoDownloadUpdates,
      githubMirror: s.githubMirror,
      httpProxy: s.updateHttpProxy,
    },
  };
}

function clampFontSize(n: unknown): number {
  const v = typeof n === "number" && Number.isFinite(n) ? n : 14;
  return Math.max(MIN_FONT_SIZE, Math.min(MAX_FONT_SIZE, Math.round(v)));
}

function clampUiFontSize(n: unknown): number {
  const v =
    typeof n === "number" && Number.isFinite(n) ? n : DEFAULT_UI_FONT_SIZE;
  return Math.max(
    MIN_UI_FONT_SIZE,
    Math.min(MAX_UI_FONT_SIZE, Math.round(v))
  );
}

function clampDividerWidth(n: unknown): number {
  const v =
    typeof n === "number" && Number.isFinite(n) ? n : DEFAULT_DIVIDER_WIDTH;
  return Math.max(
    MIN_DIVIDER_WIDTH,
    Math.min(MAX_DIVIDER_WIDTH, Math.round(v))
  );
}

function validDividerColor(c: unknown): string {
  return typeof c === "string" && c.trim().length > 0
    ? c
    : DEFAULT_DIVIDER_COLOR;
}

function clampScrollback(n: unknown): number {
  if (typeof n !== "number" || !Number.isFinite(n)) {
    return DEFAULT_SCROLLBACK_LINES;
  }
  if (n === SCROLLBACK_UNLIMITED) return SCROLLBACK_UNLIMITED;
  return Math.max(
    MIN_SCROLLBACK_LINES,
    Math.min(MAX_SCROLLBACK_LINES, Math.round(n))
  );
}

function validCwdMode(m: unknown): DefaultCwdMode {
  return m === "home" || m === "inherit" || m === "fixed" ? m : DEFAULT_CWD_MODE;
}

function validFixedPath(p: unknown): string {
  return typeof p === "string" ? p : "";
}

function validBool(b: unknown, fallback: boolean): boolean {
  return typeof b === "boolean" ? b : fallback;
}

function validString(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback;
}

/**
 * Parse + validate raw JSON text into a normalized config. Unknown/invalid
 * values fall back to defaults, so a malformed or partial file is always safe.
 * Returns null if the text isn't valid JSON at all.
 */
export function parseConfig(text: string): YterminalConfig | null {
  let raw: any;
  try {
    raw = JSON.parse(text);
  } catch {
    return null;
  }
  if (!raw || typeof raw !== "object") return null;
  const ap = raw.appearance ?? {};
  const tm = raw.terminal ?? {};
  const dc = tm.defaultCwd ?? {};
  const up = raw.updates ?? {};

  const themeOk = THEMES.some((t) => t.id === ap.theme);
  // accept any built-in preset OR a detected system font; an unknown id is kept
  // only if it's a non-empty string (a hand-edited font name we may not have
  // probed yet), otherwise it falls back to the default.
  const knownFont = getAllFonts().some((f) => f.id === ap.font);
  const fontOk =
    knownFont || (typeof ap.font === "string" && ap.font.trim().length > 0);
  // UI font: accept a built-in UI preset OR any non-empty string (a hand-edited
  // family name), otherwise fall back to the system default.
  const knownUiFont = UI_FONTS.some((f) => f.id === ap.uiFont);
  const uiFontOk =
    knownUiFont || (typeof ap.uiFont === "string" && ap.uiFont.trim().length > 0);

  return {
    version: typeof raw.version === "number" ? raw.version : CONFIG_VERSION,
    appearance: {
      theme: themeOk ? ap.theme : DEFAULT_THEME_ID,
      font: fontOk ? ap.font : DEFAULT_FONT_ID,
      uiFont: uiFontOk ? ap.uiFont : DEFAULT_UI_FONT_ID,
      uiFontSize: clampUiFontSize(ap.uiFontSize),
      fontSize: clampFontSize(ap.fontSize),
      dividerWidth: clampDividerWidth(ap.dividerWidth),
      dividerColor: validDividerColor(ap.dividerColor),
      scrollbackLines: clampScrollback(ap.scrollbackLines),
    },
    terminal: {
      defaultCwd: {
        mode: validCwdMode(dc.mode),
        fixedPath: validFixedPath(dc.fixedPath),
      },
      ...terminalFlags(({ key, fallback }) => validBool(tm[key], fallback)),
    },
    updates: {
      autoDownload: validBool(
        up.autoDownload,
        DEFAULT_AUTO_DOWNLOAD_UPDATES
      ),
      githubMirror: validString(up.githubMirror, DEFAULT_GITHUB_MIRROR),
      httpProxy: validString(up.httpProxy, DEFAULT_UPDATE_HTTP_PROXY),
    },
  };
}

/** Push a parsed config into the settings store (only if values differ). */
export function applyConfigToStore(cfg: YterminalConfig) {
  const s = useSettingsStore.getState();
  const {
    theme,
    font,
    uiFont,
    uiFontSize,
    fontSize,
    dividerWidth,
    dividerColor,
    scrollbackLines,
  } = cfg.appearance;
  if (theme !== s.themeId) s.setTheme(theme);
  if (font !== s.fontId) s.setFont(font);
  if (uiFont !== s.uiFontId) s.setUiFont(uiFont);
  if (uiFontSize !== s.uiFontSize) s.setUiFontSize(uiFontSize);
  if (fontSize !== s.fontSize) s.setFontSize(fontSize);
  if (dividerWidth !== s.dividerWidth) s.setDividerWidth(dividerWidth);
  if (dividerColor !== s.dividerColor) s.setDividerColor(dividerColor);
  if (scrollbackLines !== s.scrollbackLines) s.setScrollbackLines(scrollbackLines);
  const { mode, fixedPath } = cfg.terminal.defaultCwd;
  if (mode !== s.defaultCwdMode) s.setDefaultCwdMode(mode);
  if (fixedPath !== s.defaultCwdFixed) s.setDefaultCwdFixed(fixedPath);
  const flags: Partial<Record<TerminalFlag, boolean>> = {};
  for (const { key } of TERMINAL_FLAGS) {
    if (cfg.terminal[key] !== s[key]) flags[key] = cfg.terminal[key];
  }
  if (Object.keys(flags).length > 0) useSettingsStore.setState(flags);
  const { autoDownload, githubMirror, httpProxy } = cfg.updates;
  if (autoDownload !== s.autoDownloadUpdates)
    s.setAutoDownloadUpdates(autoDownload);
  if (githubMirror !== s.githubMirror) s.setGithubMirror(githubMirror);
  if (httpProxy !== s.updateHttpProxy) s.setUpdateHttpProxy(httpProxy);
}

/** Absolute path of the config file (for display in the UI). */
export async function configFilePath(): Promise<string> {
  try {
    return await invoke<string>("config_file_path");
  } catch {
    return "";
  }
}

function serializeConfig(): string {
  return JSON.stringify(configFromStore(), null, 2) + "\n";
}

/** The file contents as last read or written, to skip echo writes. */
let lastDiskConfig: string | undefined;

/**
 * Load config from disk and apply it to the store. If the file is missing or
 * empty, seed it from the current store so the user has something to edit.
 * Returns true only when the file actually changed a setting.
 */
export async function loadConfigFromDisk(): Promise<boolean> {
  if (isWeb) return false;
  let text = "";
  try {
    text = await invoke<string>("read_config");
  } catch {
    return false;
  }
  if (!text.trim()) {
    // first run: write out the current defaults so the file exists to sync
    await saveConfigToDisk();
    return false;
  }
  const cfg = parseConfig(text);
  if (!cfg) return false;
  const before = serializeConfig();
  applyConfigToStore(cfg);
  const after = serializeConfig();
  lastDiskConfig = after;
  return before !== after;
}

/** Serialize the current store to the JSON file on disk. */
export async function saveConfigToDisk(): Promise<void> {
  if (isWeb) return;
  const json = serializeConfig();
  lastDiskConfig = json;
  try {
    await invoke("write_config", { contents: json });
  } catch {
    /* non-fatal: persistence to localStorage still works */
  }
}

const CONFIG_SAVE_DELAY_MS = 400;

/**
 * Keep the JSON file in step with the settings store from now on, whichever
 * UI changed a value. Writes are debounced (a color picker emits a stream of
 * values) and skipped when the serialized config is unchanged.
 */
export function startConfigAutoSave(): () => void {
  if (isWeb) return () => {};
  let timer: ReturnType<typeof setTimeout> | undefined;
  const unsubscribe = useSettingsStore.subscribe(() => {
    if (serializeConfig() === lastDiskConfig) return;
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = undefined;
      if (serializeConfig() !== lastDiskConfig) void saveConfigToDisk();
    }, CONFIG_SAVE_DELAY_MS);
  });
  return () => {
    if (timer) clearTimeout(timer);
    unsubscribe();
  };
}
