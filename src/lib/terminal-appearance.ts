// Appearance for the app chrome and every live terminal: theme, fonts, glyph
// atlases. Split from terminal-manager, which applies the same values when it
// creates a session.

import { ensureTerminalFontLoaded } from "./terminal-font";
import { clearTextureAtlases } from "./webgl-atlas";
import {
  getTheme,
  getFont,
  getUiFont,
  toXtermTheme,
  type ThemePalette,
} from "./themes";
import { resolveScrollback, useSettingsStore } from "../stores/settings-store";
import { measureTerminalFont, sessions } from "./terminal-session";

/** Push a theme palette onto the app-chrome CSS variables. */
export function applyChromeVars(p: ThemePalette) {
  if (typeof document === "undefined") return;
  const r = document.documentElement.style;
  r.setProperty("--bg-dark", p.bgDark);
  r.setProperty("--bg-medium", p.bgMedium);
  r.setProperty("--bg-light", p.bgLight);
  r.setProperty("--fg", p.fg);
  r.setProperty("--fg-dim", p.fgDim);
  r.setProperty("--accent", p.accent);
}

/** Read the current appearance from the settings store. */
export function currentAppearance() {
  const { themeId, fontId, uiFontId, fontSize } = useSettingsStore.getState();
  return {
    theme: getTheme(themeId),
    font: getFont(fontId),
    uiFont: getUiFont(uiFontId),
    fontSize,
  };
}

/** Bumped on every applyAppearance call so a slow font-load from a stale call
 * can't overwrite a newer one (rapid font switching). */
let applyAppearanceToken = 0;
/** What the live terminals currently render with; see applyAppearance. */
let appliedAppearance: string | undefined;
const xtermThemes = new Map<string, ReturnType<typeof toXtermTheme>>();

export function xtermThemeFor(palette: ThemePalette) {
  const key = JSON.stringify(palette);
  let theme = xtermThemes.get(key);
  if (!theme) {
    theme = toXtermTheme(palette);
    xtermThemes.set(key, theme);
  }
  return theme;
}

/**
 * Apply the current appearance settings to the app chrome and every live
 * terminal. Called whenever theme / font / font size changes so the update is
 * instant, without re-spawning shells. Unchanged terminal appearance is a
 * no-op: re-assigning the theme and clearing every glyph atlas made each
 * window focus re-rasterize all visible text.
 */
export function applyAppearance(options: { force?: boolean } = {}): Promise<void> {
  const { theme, font, fontSize } = currentAppearance();
  applyChromeVars(theme.palette);
  applyDividerVars();
  applyUiFontVar();
  const xtermTheme = xtermThemeFor(theme.palette);
  const scrollback = resolveScrollback(
    useSettingsStore.getState().scrollbackLines
  );
  const signature = JSON.stringify([theme.palette, font.stack, fontSize, scrollback]);
  if (!options.force && signature === appliedAppearance) return Promise.resolve();
  const token = ++applyAppearanceToken;
  return ensureTerminalFontLoaded(font.stack, fontSize).then(() => {
    if (token !== applyAppearanceToken) return;
    appliedAppearance = signature;
    for (const [, s] of sessions) {
      if (s.disposed) continue;
      s.term.options.theme = xtermTheme;
      s.term.options.fontFamily = font.stack;
      s.term.options.fontSize = fontSize;
      s.term.options.scrollback = scrollback;
      // Detached xterm measurement elements report zero in WebKit. Defer those
      // panes until attachSession puts them back in a measurable DOM tree.
      measureTerminalFont(s);
      try {
        if (!s.pty.readOnly) s.fit.fit();
      } catch {
        /* not measurable while detached */
      }
    }
    // WebGL caches glyphs across terminals with equal render options. Clear
    // every renderer only after all options and cell metrics are current.
    clearAllTextureAtlases();
  });
}

/**
 * Re-apply appearance whenever a setting that affects it changes, from any UI
 * (Settings panel, config reload). applyAppearance itself skips no-op calls.
 */
export function startAppearanceSync(): () => void {
  return useSettingsStore.subscribe((state, previous) => {
    if (
      state.themeId !== previous.themeId ||
      state.fontId !== previous.fontId ||
      state.uiFontId !== previous.uiFontId ||
      state.uiFontSize !== previous.uiFontSize ||
      state.fontSize !== previous.fontSize ||
      state.dividerWidth !== previous.dividerWidth ||
      state.dividerColor !== previous.dividerColor ||
      state.scrollbackLines !== previous.scrollbackLines
    ) {
      void applyAppearance();
    }
  });
}

/**
 * Invalidate every live terminal's WebGL glyph atlas so the next frame
 * re-rasterizes glyphs from scratch. xterm bakes glyphs into a GPU texture
 * atlas that it clears-and-rebuilds when it fills up (by design); on the
 * device-pixel-ratio changes below the cached atlas is addressed at the old
 * scale, so stale/misaligned glyphs render until something forces a full
 * redraw. Clearing the atlas here is that forced redraw. No-op on panes whose
 * WebGL addon was disposed after a context loss (they use the DOM renderer).
 */
export function clearAllTextureAtlases() {
  clearTextureAtlases(
    Array.from(sessions.values(), (s) => (s.disposed ? undefined : s.webgl))
  );
}

/** Push divider width/color from settings onto CSS variables. */
export function applyDividerVars() {
  if (typeof document === "undefined") return;
  const { dividerWidth, dividerColor } = useSettingsStore.getState();
  const r = document.documentElement.style;
  r.setProperty("--divider-width", `${dividerWidth}px`);
  r.setProperty("--divider-color", dividerColor);
}

/** Push the interface (app-chrome) font stack + size onto the --ui-font /
 * --ui-font-size CSS variables. */
export function applyUiFontVar() {
  if (typeof document === "undefined") return;
  const { uiFontId, uiFontSize } = useSettingsStore.getState();
  const r = document.documentElement.style;
  r.setProperty("--ui-font", getUiFont(uiFontId).stack);
  r.setProperty("--ui-font-size", `${uiFontSize}px`);
}

if (typeof window !== "undefined") {
  // Invalidate the WebGL glyph atlas whenever the device pixel ratio changes
  // (window dragged between a Retina and non-Retina display, or an OS display-
  // scale change). xterm's atlas is rasterized at the DPR that was live when a
  // glyph was first cached; without this the GPU renderer keeps drawing those
  // stale bitmaps at the wrong scale and glyphs render corrupted until an
  // unrelated redraw heals them. `matchMedia('(resolution: Ndppx)')` fires only
  // for the exact ratio it was created with, so re-arm after every change.
  const watchDevicePixelRatio = () => {
    const query = window.matchMedia(
      `(resolution: ${window.devicePixelRatio}dppx)`
    );
    const onChange = () => {
      clearAllTextureAtlases();
      watchDevicePixelRatio();
    };
    // `once` so the stale query is discarded after it fires; a fresh one bound
    // to the new ratio is created in onChange.
    query.addEventListener("change", onChange, { once: true });
  };
  watchDevicePixelRatio();
}
