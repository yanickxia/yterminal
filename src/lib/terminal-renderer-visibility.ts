/**
 * The small private RenderService surface needed to neutralize xterm's
 * visibility pause after a cached terminal has been attached.
 *
 * xterm registers IntersectionObserver with a callback shaped like
 * `entries => this._handleIntersectionChange(lastEntry)`. Disconnecting the
 * observer does not cancel a callback that WKWebView has already queued, so
 * replacing the dynamically-looked-up handler is what closes that race.
 */
export interface VisibilityPauseRenderService {
  _observerDisposable?: { clear?: () => void };
  _handleIntersectionChange?: (entry: unknown) => void;
  _isPaused?: boolean;
  _needsFullRefresh?: boolean;
  _pausedResizeTask?: { flush?: () => void };
  _renderRows?: (start: number, end: number) => void;
  _renderDebouncer?: {
    refresh: (start: number, end: number, rowCount: number) => void;
  };
}

const ignoreIntersectionChange = () => {};

/**
 * Permanently disable xterm's visibility pause for a renderer whose DOM node
 * is cached/re-parented by the application. Returns whether a repaint was
 * already pending before the renderer was resumed.
 */
export function disableVisibilityPause(
  renderService: VisibilityPauseRenderService | undefined
): boolean {
  if (!renderService) return false;
  const needsRefresh = Boolean(
    renderService._isPaused || renderService._needsFullRefresh
  );
  renderService._observerDisposable?.clear?.();
  if (
    typeof renderService._handleIntersectionChange === "function" &&
    renderService._handleIntersectionChange !== ignoreIntersectionChange
  ) {
    renderService._handleIntersectionChange = ignoreIntersectionChange;
  }
  renderService._isPaused = false;
  return needsRefresh;
}

export type TerminalRenderMode = "active" | "throttled" | "hidden";

const BACKGROUND_FRAME_INTERVAL_MS = 250;

/** Gate drawing after xterm has handled DEC 2026 and before it schedules frames. */
export function installTerminalRenderVisibility(
  service: VisibilityPauseRenderService | undefined,
  initialMode: TerminalRenderMode,
  refreshAll: () => void
) {
  if (!service) return;
  const needsRefresh = disableVisibilityPause(service);
  const debouncer = service._renderDebouncer;
  const renderRows = service._renderRows;
  if (!debouncer || !renderRows) {
    service._pausedResizeTask?.flush?.();
    if (needsRefresh) refreshAll();
    return;
  }

  const refresh = debouncer.refresh;
  let mode = initialMode;
  let pending: { start: number; end: number; rowCount: number } | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;

  function clearPending() {
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
    pending = undefined;
  }

  debouncer.refresh = (start, end, rowCount) => {
    if (mode === "hidden") return;
    if (mode === "active") {
      refresh.call(debouncer, start, end, rowCount);
      return;
    }
    if (pending) {
      pending.start = Math.min(pending.start, start);
      pending.end = Math.max(pending.end, end);
      pending.rowCount = rowCount;
      return;
    }
    const rows = { start, end, rowCount };
    pending = rows;
    timer = setTimeout(() => {
      pending = undefined;
      timer = undefined;
      refresh.call(debouncer, rows.start, rows.end, rows.rowCount);
    }, BACKGROUND_FRAME_INTERVAL_MS);
  };
  // A frame queued just before detach or minimize can still reach this callback.
  service._renderRows = (start, end) => {
    if (mode !== "hidden") renderRows.call(service, start, end);
  };
  service._pausedResizeTask?.flush?.();
  if (needsRefresh) {
    service._needsFullRefresh = false;
    refreshAll();
  }

  return {
    setMode(next: TerminalRenderMode) {
      if (mode === next) return;
      const needsRepaint = mode === "hidden" || pending !== undefined;
      mode = next;
      clearPending();
      if (needsRepaint && next !== "hidden") refreshAll();
    },
    dispose() {
      clearPending();
      debouncer.refresh = refresh;
      service._renderRows = renderRows;
    },
  };
}
