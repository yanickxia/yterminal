import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { isWeb } from "../lib/platform";
import {
  useSettingsStore,
  MIN_FONT_SIZE,
  MAX_FONT_SIZE,
  MIN_UI_FONT_SIZE,
  MAX_UI_FONT_SIZE,
  MIN_DIVIDER_WIDTH,
  MAX_DIVIDER_WIDTH,
  MIN_SCROLLBACK_LINES,
  MAX_SCROLLBACK_LINES,
  DEFAULT_SCROLLBACK_LINES,
  SCROLLBACK_UNLIMITED,
  type DefaultCwdMode,
} from "../stores/settings-store";
import {
  THEMES,
  FONTS,
  UI_FONTS,
  getAllFonts,
  registerSystemFonts,
} from "../lib/themes";
import { configFilePath } from "../lib/config";
import { detectIsMac } from "../lib/link-modifier";
import { playAlertSound } from "../lib/alert-sound";
import { RemoteHostsTab } from "./settings/RemoteHostsTab";
import { AiTab } from "./settings/AiTab";
import { DebugTab } from "./settings/DebugTab";
import { UpdateTab } from "./settings/UpdateTab";

type TabId = "appearance" | "terminal" | "remote" | "ai" | "debug" | "update";

const TABS: { id: TabId; label: string }[] = [
  { id: "appearance", label: "Appearance" },
  { id: "terminal", label: "Terminal" },
  { id: "remote", label: "Remote" },
  { id: "ai", label: "AI" },
  { id: "debug", label: "Debug" },
  { id: "update", label: "Update" },
];
const WEB_TABS = TABS.filter(
  ({ id }) => id === "appearance" || id === "terminal" || id === "remote"
);

/**
 * Settings modal grouped into tabs:
 *   - Appearance: theme, font, font size
 *   - Terminal: scrollback buffer + pane divider
 * All changes apply live to every open terminal via applyAppearance() and are
 * written to the on-disk JSON config so they sync across machines.
 */
export function SettingsPanel({ onClose }: { onClose: () => void }) {
  const themeId = useSettingsStore((s) => s.themeId);
  const fontId = useSettingsStore((s) => s.fontId);
  const uiFontId = useSettingsStore((s) => s.uiFontId);
  const uiFontSize = useSettingsStore((s) => s.uiFontSize);
  const fontSize = useSettingsStore((s) => s.fontSize);
  const dividerWidth = useSettingsStore((s) => s.dividerWidth);
  const dividerColor = useSettingsStore((s) => s.dividerColor);
  const scrollbackLines = useSettingsStore((s) => s.scrollbackLines);
  const defaultCwdMode = useSettingsStore((s) => s.defaultCwdMode);
  const defaultCwdFixed = useSettingsStore((s) => s.defaultCwdFixed);
  const requireModifierForLinks = useSettingsStore(
    (s) => s.requireModifierForLinks
  );
  const copyOnSelect = useSettingsStore((s) => s.copyOnSelect);
  const autoTabTitle = useSettingsStore((s) => s.autoTabTitle);
  const takeControlOnEnter = useSettingsStore((s) => s.takeControlOnEnter);
  const alertSoundEnabled = useSettingsStore((s) => s.alertSoundEnabled);
  const alertVolume = useSettingsStore((s) => s.alertVolume);
  const setTheme = useSettingsStore((s) => s.setTheme);
  const setFont = useSettingsStore((s) => s.setFont);
  const setUiFont = useSettingsStore((s) => s.setUiFont);
  const setUiFontSize = useSettingsStore((s) => s.setUiFontSize);
  const setFontSize = useSettingsStore((s) => s.setFontSize);
  const setDividerWidth = useSettingsStore((s) => s.setDividerWidth);
  const setDividerColor = useSettingsStore((s) => s.setDividerColor);
  const setScrollbackLines = useSettingsStore((s) => s.setScrollbackLines);
  const setDefaultCwdMode = useSettingsStore((s) => s.setDefaultCwdMode);
  const setDefaultCwdFixed = useSettingsStore((s) => s.setDefaultCwdFixed);
  const setRequireModifierForLinks = useSettingsStore(
    (s) => s.setRequireModifierForLinks
  );
  const setCopyOnSelect = useSettingsStore((s) => s.setCopyOnSelect);
  const setAutoTabTitle = useSettingsStore((s) => s.setAutoTabTitle);
  const setTakeControlOnEnter = useSettingsStore((s) => s.setTakeControlOnEnter);
  const setAlertSoundEnabled = useSettingsStore((s) => s.setAlertSoundEnabled);
  const setAlertVolume = useSettingsStore((s) => s.setAlertVolume);

  const [tab, setTab] = useState<TabId>("appearance");
  const isMac = detectIsMac();
  const [cfgPath, setCfgPath] = useState("");
  const [fontsBump, setFontsBump] = useState(0);
  const [refreshing, setRefreshing] = useState(false);
  // local string state for the scrollback number input so the user can type
  // freely (intermediate empty / out-of-range values) without the store
  // immediately clamping their input mid-edit.
  const [scrollbackDraft, setScrollbackDraft] = useState<string>(() =>
    scrollbackLines === SCROLLBACK_UNLIMITED ? "" : String(scrollbackLines)
  );
  // built-in presets vs. fonts detected on this machine. Recomputed when
  // fontsBump changes so a manual refresh re-renders the picker.
  const builtinIds = new Set(FONTS.map((f) => f.id));
  const systemFonts = (() => {
    void fontsBump;
    return getAllFonts().filter((f) => !builtinIds.has(f.id));
  })();
  // skip persisting on the initial mount (only write on actual user changes)

  async function refreshFonts() {
    if (refreshing) return;
    setRefreshing(true);
    try {
      const families = await invoke<string[]>("refresh_fonts");
      registerSystemFonts(
        families.map((family) => ({
          id: family,
          name: family,
          stack: `"${family}", monospace`,
        }))
      );
      setFontsBump((n) => n + 1);
    } catch {
      /* command unavailable (non-Tauri) — silently no-op */
    } finally {
      setRefreshing(false);
    }
  }

  useEffect(() => {
    if (!isWeb) configFilePath().then(setCfgPath);
  }, []);

  // close on Escape
  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if (e.key === "Escape") onClose();
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  function commitScrollbackDraft() {
    const n = Number(scrollbackDraft);
    if (!Number.isFinite(n)) {
      setScrollbackDraft(String(DEFAULT_SCROLLBACK_LINES));
      setScrollbackLines(DEFAULT_SCROLLBACK_LINES);
      return;
    }
    const clamped = Math.max(
      MIN_SCROLLBACK_LINES,
      Math.min(MAX_SCROLLBACK_LINES, Math.round(n))
    );
    setScrollbackDraft(String(clamped));
    setScrollbackLines(clamped);
  }

  const unlimited = scrollbackLines === SCROLLBACK_UNLIMITED;

  return (
    <div className="modal-backdrop" onMouseDown={onClose}>
      <div className="modal modal-tabs" onMouseDown={(e) => e.stopPropagation()}>
        <div className="modal-header">
          <span>Settings</span>
          <button className="icon-btn" title="Close" onClick={onClose}>
            ×
          </button>
        </div>

        <div className="settings-tabbar" role="tablist">
          {(isWeb ? WEB_TABS : TABS).map((t) => (
            <button
              key={t.id}
              role="tab"
              aria-selected={tab === t.id}
              className={"settings-tab" + (tab === t.id ? " active" : "")}
              onClick={() => setTab(t.id)}
            >
              {t.label}
            </button>
          ))}
        </div>

        <div className="modal-body">
          {tab === "appearance" && (
            <>
              {/* skin / theme */}
              <div className="field">
                <label className="field-label">Theme (skin)</label>
                <div className="theme-grid">
                  {THEMES.map((t) => (
                    <button
                      key={t.id}
                      className={
                        "theme-swatch" + (t.id === themeId ? " active" : "")
                      }
                      onClick={() => setTheme(t.id)}
                      title={t.name}
                      style={{
                        background: t.palette.bgDark,
                        borderColor:
                          t.id === themeId
                            ? t.palette.accent
                            : t.palette.bgLight,
                      }}
                    >
                      <span className="theme-dots">
                        <i style={{ background: t.palette.red }} />
                        <i style={{ background: t.palette.green }} />
                        <i style={{ background: t.palette.blue }} />
                        <i style={{ background: t.palette.accent }} />
                      </span>
                      <span
                        className="theme-name"
                        style={{ color: t.palette.fg }}
                      >
                        {t.name}
                      </span>
                    </button>
                  ))}
                </div>
              </div>

              {/* font family */}
              <div className="field">
                <label className="field-label" htmlFor="font-select">
                  Terminal font
                  {!isWeb && (
                    <button
                      type="button"
                      className="link-btn"
                      onClick={refreshFonts}
                      disabled={refreshing}
                      title="Re-scan installed system fonts"
                    >
                      {refreshing ? "scanning…" : "refresh"}
                    </button>
                  )}
                </label>
                <select
                  id="font-select"
                  className="select"
                  value={fontId}
                  onChange={(e) => setFont(e.target.value)}
                >
                  <optgroup label="Built-in">
                    {FONTS.map((f) => (
                      <option key={f.id} value={f.id}>
                        {f.name}
                      </option>
                    ))}
                  </optgroup>
                  {systemFonts.length > 0 && (
                    <optgroup label="System fonts">
                      {systemFonts.map((f) => (
                        <option key={f.id} value={f.id}>
                          {f.name}
                        </option>
                      ))}
                    </optgroup>
                  )}
                </select>
              </div>

              {/* interface (app-chrome) font — sidebar, tabs, settings, etc. */}
              <div className="field">
                <label className="field-label" htmlFor="ui-font-select">
                  Interface font
                </label>
                <select
                  id="ui-font-select"
                  className="select"
                  value={uiFontId}
                  onChange={(e) => setUiFont(e.target.value)}
                >
                  {UI_FONTS.map((f) => (
                    <option key={f.id} value={f.id}>
                      {f.name}
                    </option>
                  ))}
                </select>
                <p className="field-hint">
                  Font for the app chrome — sidebar, tabs, and dialogs.
                  Separate from the terminal font above.
                </p>
              </div>

              {/* interface (app-chrome) font size */}
              <div className="field">
                <label className="field-label">
                  Interface font size — {uiFontSize}px
                </label>
                <input
                  type="range"
                  min={MIN_UI_FONT_SIZE}
                  max={MAX_UI_FONT_SIZE}
                  value={uiFontSize}
                  onChange={(e) => setUiFontSize(Number(e.target.value))}
                  className="range"
                />
                <p className="field-hint">
                  Size of the app chrome text — sidebar, tabs, and dialogs.
                  Separate from the terminal font size below.
                </p>
              </div>

              {/* font size */}
              <div className="field">
                <label className="field-label">Font size — {fontSize}px</label>
                <input
                  type="range"
                  min={MIN_FONT_SIZE}
                  max={MAX_FONT_SIZE}
                  value={fontSize}
                  onChange={(e) => setFontSize(Number(e.target.value))}
                  className="range"
                />
              </div>
            </>
          )}

          {tab === "terminal" && (
            <>
              {/* scrollback */}
              <div className="field">
                <label className="field-label">Scrollback lines</label>
                <div className="scrollback-row">
                  <input
                    type="number"
                    className="select scrollback-input"
                    min={MIN_SCROLLBACK_LINES}
                    max={MAX_SCROLLBACK_LINES}
                    step={100}
                    value={unlimited ? "" : scrollbackDraft}
                    placeholder={unlimited ? "unlimited" : ""}
                    disabled={unlimited}
                    onChange={(e) => setScrollbackDraft(e.target.value)}
                    onBlur={commitScrollbackDraft}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") {
                        commitScrollbackDraft();
                        (e.target as HTMLInputElement).blur();
                      }
                    }}
                  />
                  <label className="checkbox-label">
                    <input
                      type="checkbox"
                      checked={unlimited}
                      onChange={(e) => {
                        if (e.target.checked) {
                          setScrollbackLines(SCROLLBACK_UNLIMITED);
                        } else {
                          const n =
                            Number(scrollbackDraft) || DEFAULT_SCROLLBACK_LINES;
                          setScrollbackDraft(String(n));
                          setScrollbackLines(n);
                        }
                      }}
                    />
                    Unlimited
                  </label>
                </div>
                <p className="field-hint">
                  Lines kept in each terminal's in-memory buffer. Unlimited uses
                  more RAM for long-running shells.
                </p>
              </div>

              {/* pane divider */}
              <div className="field">
                <label className="field-label">
                  Pane divider width — {dividerWidth}px
                </label>
                <input
                  type="range"
                  min={MIN_DIVIDER_WIDTH}
                  max={MAX_DIVIDER_WIDTH}
                  value={dividerWidth}
                  onChange={(e) => setDividerWidth(Number(e.target.value))}
                  className="range"
                />
              </div>

              <div className="field">
                <label className="field-label">Pane divider color</label>
                <div className="divider-color-row">
                  <input
                    type="color"
                    value={normalizeColorForInput(dividerColor)}
                    onChange={(e) => setDividerColor(e.target.value)}
                    className="color-input"
                  />
                  <input
                    type="text"
                    value={dividerColor}
                    onChange={(e) => setDividerColor(e.target.value)}
                    className="select"
                    spellCheck={false}
                  />
                </div>
              </div>

              {/* fallback working directory when no pane cwd can be inherited */}
              <div className="field">
                <label className="field-label" htmlFor="cwd-mode-select">
                  Default working directory
                </label>
                <select
                  id="cwd-mode-select"
                  className="select"
                  value={defaultCwdMode}
                  onChange={(e) =>
                    setDefaultCwdMode(e.target.value as DefaultCwdMode)
                  }
                >
                  <option value="inherit">Previous (active tab's cwd)</option>
                  <option value="home">Home (~)</option>
                  <option value="fixed">Fixed path…</option>
                </select>
                {defaultCwdMode === "fixed" && (
                  <input
                    type="text"
                    className="select"
                    style={{ marginTop: 6 }}
                    placeholder="/Users/you/projects"
                    value={defaultCwdFixed}
                    onChange={(e) => setDefaultCwdFixed(e.target.value)}
                    spellCheck={false}
                  />
                )}
                <p className="field-hint">
                  New tabs inherit the active pane in this workspace. This is
                  used only when no pane directory is available.
                </p>
              </div>

              {/* link click modifier gate */}
              <div className="field">
                <label className="field-label">Opening links</label>
                <label className="checkbox-label">
                  <input
                    type="checkbox"
                    checked={requireModifierForLinks}
                    onChange={(e) =>
                      setRequireModifierForLinks(e.target.checked)
                    }
                  />
                  Require {isMac ? "Cmd" : "Ctrl"} to open links
                </label>
                <p className="field-hint">
                  When on, links and file paths in terminal output open only on{" "}
                  {isMac ? "Cmd" : "Ctrl"}+click. When off, a plain
                  click opens them.
                </p>
              </div>

              {/* copy-on-select */}
              <div className="field">
                <label className="field-label">Copying</label>
                <label className="checkbox-label">
                  <input
                    type="checkbox"
                    checked={copyOnSelect}
                    onChange={(e) => setCopyOnSelect(e.target.checked)}
                  />
                  Copy on select
                </label>
                <p className="field-hint">
                  When on, selecting terminal text copies it to the clipboard
                  automatically. {isMac ? "Cmd" : "Ctrl+Shift"}+C and right-click
                  Copy work regardless.
                </p>
              </div>

              {/* auto tab title from shell/agent OSC title */}
              <div className="field">
                <label className="field-label">Tab title</label>
                <label className="checkbox-label">
                  <input
                    type="checkbox"
                    checked={autoTabTitle}
                    onChange={(e) => setAutoTabTitle(e.target.checked)}
                  />
                  Follow the terminal title
                </label>
                <p className="field-hint">
                  When on, a tab you haven't renamed shows the title the shell
                  or agent reports — so Claude Code's current step appears on
                  the tab. Renaming a tab pins its name and opts it out.
                </p>
              </div>

              <div className="field">
                <label className="field-label">Workspace control</label>
                <label className="checkbox-label">
                  <input
                    type="checkbox"
                    checked={takeControlOnEnter}
                    onChange={(e) => setTakeControlOnEnter(e.target.checked)}
                  />
                  Press Enter to take control when read-only
                </label>
                <p className="field-hint">
                  Plain Enter takes control of the workspace from the current
                  controller. This first Enter is not sent to the terminal;
                  press Enter again to submit.
                </p>
              </div>

              <div className="field">
                <label className="field-label">Agent status</label>
                <p className="field-hint">
                  Agents are detected from their terminal processes, titles and
                  current screen controls. Agent hook settings are never changed.
                  Unrecognized states appear as Unknown.
                </p>
              </div>

              {/* attention alert sound */}
              <div className="field">
                <label className="field-label">Attention alert</label>
                <label className="checkbox-label">
                  <input
                    type="checkbox"
                    checked={alertSoundEnabled}
                    onChange={(e) => setAlertSoundEnabled(e.target.checked)}
                  />
                  Play a sound when a background pane needs attention
                </label>
                {alertSoundEnabled && (
                  <div className="alert-volume-row">
                    <span className="alert-volume-label">Volume</span>
                    <input
                      type="range"
                      className="alert-volume-slider"
                      min={0}
                      max={100}
                      step={5}
                      value={Math.round(alertVolume * 100)}
                      onChange={(e) => {
                        const v = Number(e.target.value) / 100;
                        setAlertVolume(v);
                        // audition at the new level as the user drags
                        playAlertSound({ force: true, volume: v });
                      }}
                    />
                    <span className="alert-volume-value">
                      {Math.round(alertVolume * 100)}%
                    </span>
                  </div>
                )}
                <p className="field-hint">
                  A coding agent (Claude Code, OpenCode, …) rings the terminal
                  bell when it pauses for input or errors out. When on, an
                  unfocused pane doing so plays a chime; the status bar under the
                  tabs always shows which tab is waiting.{" "}
                  <button
                    type="button"
                    className="link-button"
                    onClick={() =>
                      playAlertSound({ force: true, volume: alertVolume })
                    }
                  >
                    Preview sound
                  </button>
                </p>
              </div>
            </>
          )}

          {tab === "ai" && <AiTab />}

          {tab === "remote" && <RemoteHostsTab />}

          {tab === "update" && (
            <UpdateTab />
          )}

          {tab === "debug" && <DebugTab />}

          {/* config file location stays at the bottom regardless of tab */}
          {cfgPath && (
            <div className="field config-footer">
              <label className="field-label">Config file (JSON, syncable)</label>
              <code className="config-path">{cfgPath}</code>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

/** Coerce any CSS color string to a 7-char #rrggbb for <input type="color">. */
function normalizeColorForInput(c: string): string {
  const m = c.trim().match(/^#([0-9a-f]{3}|[0-9a-f]{6})$/i);
  if (!m) return "#000000";
  if (m[1].length === 3) {
    const [r, g, b] = m[1];
    return `#${r}${r}${g}${g}${b}${b}`.toLowerCase();
  }
  return `#${m[1].toLowerCase()}`;
}
