import { afterEach, describe, expect, it, vi } from "vitest";
import {
  disableVisibilityPause,
  installTerminalRenderVisibility,
  type VisibilityPauseRenderService,
} from "./terminal-renderer-visibility";

describe("disableVisibilityPause", () => {
  it("disconnects the observer, resumes rendering, and reports a pending repaint", () => {
    const clear = vi.fn();
    const service: VisibilityPauseRenderService = {
      _observerDisposable: { clear },
      _isPaused: true,
      _needsFullRefresh: false,
      _handleIntersectionChange: () => {},
    };

    expect(disableVisibilityPause(service)).toBe(true);
    expect(clear).toHaveBeenCalledOnce();
    expect(service._isPaused).toBe(false);
  });

  it("ignores an IntersectionObserver callback queued before disconnect", () => {
    const service: VisibilityPauseRenderService = {
      _isPaused: false,
      _handleIntersectionChange(entry) {
        service._isPaused = !(entry as { isIntersecting: boolean }).isIntersecting;
      },
    };
    // This mirrors xterm's observer closure: it looks the private handler
    // up when the already-queued callback eventually runs.
    const queuedObserverCallback = (entry: unknown) =>
      service._handleIntersectionChange?.(entry);

    disableVisibilityPause(service);
    queuedObserverCallback({ isIntersecting: false });

    expect(service._isPaused).toBe(false);
  });

  it("is safe before RenderService exists", () => {
    expect(disableVisibilityPause(undefined)).toBe(false);
  });
});

describe("installTerminalRenderVisibility", () => {
  afterEach(() => vi.useRealTimers());

  function setup() {
    const refresh = vi.fn();
    const renderRows = vi.fn();
    const refreshAll = vi.fn();
    const debouncer = { refresh };
    const service = { _renderRows: renderRows, _renderDebouncer: debouncer };
    const visibility = installTerminalRenderVisibility(service, "active", refreshAll)!;
    return { service, debouncer, refresh, renderRows, refreshAll, visibility };
  }

  it("skips queued and new drawing while hidden and requests a full repaint on return", () => {
    const { debouncer, service, refresh, renderRows, refreshAll, visibility } = setup();
    debouncer.refresh(0, 2, 24);
    visibility.setMode("hidden");
    service._renderRows(0, 2);
    debouncer.refresh(3, 5, 24);
    expect(refresh).toHaveBeenCalledOnce();
    expect(renderRows).not.toHaveBeenCalled();

    visibility.setMode("active");
    expect(refreshAll).toHaveBeenCalledOnce();
    service._renderRows(0, 23);
    expect(renderRows).toHaveBeenCalledWith(0, 23);
  });

  it("merges output at 250 ms intervals without waking for idle frames", () => {
    vi.useFakeTimers();
    const { debouncer, refresh, visibility } = setup();
    visibility.setMode("throttled");
    debouncer.refresh(3, 6, 24);
    vi.advanceTimersByTime(200);
    debouncer.refresh(1, 8, 22);
    expect(refresh).not.toHaveBeenCalled();

    vi.advanceTimersByTime(50);
    expect(refresh).toHaveBeenCalledExactlyOnceWith(1, 8, 22);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("cancels delayed work and requests a full repaint when focus returns", () => {
    vi.useFakeTimers();
    const { debouncer, refresh, refreshAll, visibility } = setup();
    visibility.setMode("throttled");
    debouncer.refresh(0, 2, 24);
    visibility.setMode("active");
    expect(refreshAll).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);

    visibility.setMode("throttled");
    debouncer.refresh(0, 2, 24);
    visibility.dispose();
    expect(vi.getTimerCount()).toBe(0);
    expect(debouncer.refresh).toBe(refresh);
  });
});
