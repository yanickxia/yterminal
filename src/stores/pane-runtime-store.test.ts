import { beforeEach, describe, expect, it } from "vitest";
import { usePaneRuntimeStore } from "./pane-runtime-store";

describe("pane runtime store", () => {
  beforeEach(() => usePaneRuntimeStore.setState({ titles: {}, statuses: {} }));

  it("keeps identity when nothing changes", () => {
    const store = usePaneRuntimeStore.getState();
    store.apply([{ paneId: "p", title: "⠋ work", status: "working" }]);
    const before = usePaneRuntimeStore.getState();
    store.apply([{ paneId: "p", title: "⠋ work" }, { paneId: "q", title: null }]);
    expect(usePaneRuntimeStore.getState().titles).toBe(before.titles);
    expect(usePaneRuntimeStore.getState().statuses).toBe(before.statuses);
  });

  it("updates, clears and prunes per pane", () => {
    const store = usePaneRuntimeStore.getState();
    store.apply([
      { paneId: "p", title: "a", status: "idle" },
      { paneId: "q", title: "b" },
    ]);
    store.apply([{ paneId: "p", title: null }]);
    expect(usePaneRuntimeStore.getState().titles).toEqual({ q: "b" });
    expect(usePaneRuntimeStore.getState().statuses).toEqual({ p: "idle" });
    store.retain(new Set(["q"]));
    expect(usePaneRuntimeStore.getState().statuses).toEqual({});
    expect(usePaneRuntimeStore.getState().titles).toEqual({ q: "b" });
  });
});
