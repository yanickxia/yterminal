import { describe, it, expect, beforeEach, vi } from "vitest";

// the store imports terminal-manager via the App side; mock the parts that
// pull in @tauri-apps/api so this file can run in node without a Tauri host.
vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(), isTauri: () => true }));
vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => ({ label: "test" }),
}));

// zustand persist touches localStorage at import time. node has none, so
// stub a minimal in-memory shim before the store loads.
const memStore = vi.hoisted(() => {
  const data = new Map<string, string>();
  const storage = {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => void data.set(key, value),
    removeItem: (key: string) => void data.delete(key),
    clear: () => data.clear(),
    key: (index: number) => Array.from(data.keys())[index] ?? null,
    get length() {
      return data.size;
    },
  };
  vi.stubGlobal("localStorage", storage);
  vi.stubGlobal("window", { localStorage: storage });
  return data;
});

import { flushWorkspacePersistence, insertAtAnchor, useWorkspaceStore } from "./workspace-store";
import { collectLeaves } from "../lib/pane-tree";
import type { PaneLeaf, PaneTree } from "../lib/types";
import { toSharedTab } from "../lib/workspace-protocol";

type Item = { id: string; pinned?: boolean };
const ids = (xs: Item[]) => xs.map((x) => x.id);

describe("insertAtAnchor", () => {
  const list: Item[] = [
    { id: "a" },
    { id: "b" },
    { id: "c" },
    { id: "d" },
  ];

  it("from < anchor, side=before lands the source one slot left of anchor", () => {
    expect(ids(insertAtAnchor(list, "a", "c", "before"))).toEqual([
      "b",
      "a",
      "c",
      "d",
    ]);
  });

  it("from < anchor, side=after lands the source one slot right of anchor", () => {
    expect(ids(insertAtAnchor(list, "a", "c", "after"))).toEqual([
      "b",
      "c",
      "a",
      "d",
    ]);
  });

  it("from > anchor, side=before lands the source directly before anchor", () => {
    expect(ids(insertAtAnchor(list, "d", "b", "before"))).toEqual([
      "a",
      "d",
      "b",
      "c",
    ]);
  });

  it("from > anchor, side=after lands the source directly after anchor", () => {
    expect(ids(insertAtAnchor(list, "d", "b", "after"))).toEqual([
      "a",
      "b",
      "d",
      "c",
    ]);
  });

  it("dropping side=before on the immediately-following neighbor is a no-op", () => {
    // a is already directly before b — moving a "before b" would keep order
    expect(insertAtAnchor(list, "a", "b", "before")).toBe(list);
  });

  it("dropping side=after on the immediately-preceding neighbor is a no-op", () => {
    expect(insertAtAnchor(list, "b", "a", "after")).toBe(list);
  });

  it("from === anchor is a no-op", () => {
    expect(insertAtAnchor(list, "b", "b", "before")).toBe(list);
    expect(insertAtAnchor(list, "b", "b", "after")).toBe(list);
  });

  it("unknown ids are a no-op", () => {
    expect(insertAtAnchor(list, "zz", "a", "before")).toBe(list);
    expect(insertAtAnchor(list, "a", "zz", "before")).toBe(list);
  });
});

// ----- store-level pinned-segment guard -----

beforeEach(() => {
  // wipe any persisted state from a prior test
  localStorage.clear();
  useWorkspaceStore.setState({ workspaces: [], activeWorkspaceId: null });
});

function seedWorkspaces(items: Item[]) {
  useWorkspaceStore.setState({
    workspaces: items.map((it) => ({
      id: it.id,
      name: it.id,
      tabs: [],
      activeTabId: null,
      pinned: it.pinned,
    })) as any,
    activeWorkspaceId: items[0]?.id ?? null,
  });
}

describe("reorderWorkspace pinned guard", () => {
  it("allows reordering within the unpinned segment", () => {
    seedWorkspaces([{ id: "a" }, { id: "b" }, { id: "c" }]);
    useWorkspaceStore.getState().reorderWorkspace("a", "c", "after");
    expect(
      useWorkspaceStore.getState().workspaces.map((w) => w.id)
    ).toEqual(["b", "c", "a"]);
  });

  it("allows reordering within the pinned segment", () => {
    seedWorkspaces([
      { id: "p1", pinned: true },
      { id: "p2", pinned: true },
      { id: "u1" },
    ]);
    useWorkspaceStore.getState().reorderWorkspace("p1", "p2", "after");
    expect(
      useWorkspaceStore.getState().workspaces.map((w) => w.id)
    ).toEqual(["p2", "p1", "u1"]);
  });

  it("rejects dropping an unpinned item onto a pinned anchor", () => {
    seedWorkspaces([
      { id: "p1", pinned: true },
      { id: "u1" },
      { id: "u2" },
    ]);
    useWorkspaceStore.getState().reorderWorkspace("u2", "p1", "after");
    expect(
      useWorkspaceStore.getState().workspaces.map((w) => w.id)
    ).toEqual(["p1", "u1", "u2"]);
  });

  it("rejects dropping a pinned item onto an unpinned anchor", () => {
    seedWorkspaces([
      { id: "p1", pinned: true },
      { id: "u1" },
    ]);
    useWorkspaceStore.getState().reorderWorkspace("p1", "u1", "before");
    expect(
      useWorkspaceStore.getState().workspaces.map((w) => w.id)
    ).toEqual(["p1", "u1"]);
  });
});

describe("reorderTab pinned guard", () => {
  function seedTabs(tabs: Item[]) {
    useWorkspaceStore.setState({
      workspaces: [
        {
          id: "w",
          name: "w",
          tabs: tabs.map((t) => ({
            id: t.id,
            name: t.id,
            cwd: "~",
            root: { id: t.id + "-leaf", kind: "leaf", cwd: "~" },
            activePaneId: t.id + "-leaf",
            pinned: t.pinned,
          })),
          activeTabId: tabs[0]?.id ?? null,
        },
      ] as any,
      activeWorkspaceId: "w",
    });
  }

  it("rejects cross-segment tab drops", () => {
    seedTabs([
      { id: "p", pinned: true },
      { id: "u1" },
      { id: "u2" },
    ]);
    useWorkspaceStore.getState().reorderTab("w", "u1", "p", "after");
    const tabs = useWorkspaceStore.getState().workspaces[0].tabs;
    expect(tabs.map((t) => t.id)).toEqual(["p", "u1", "u2"]);
  });

  it("allows same-segment tab drops", () => {
    seedTabs([{ id: "u1" }, { id: "u2" }, { id: "u3" }]);
    useWorkspaceStore.getState().reorderTab("w", "u3", "u1", "before");
    const tabs = useWorkspaceStore.getState().workspaces[0].tabs;
    expect(tabs.map((t) => t.id)).toEqual(["u3", "u1", "u2"]);
  });
});

describe("tab name: manual override vs auto title", () => {
  function seedOneTab() {
    useWorkspaceStore.setState({
      workspaces: [
        {
          id: "w",
          name: "w",
          tabs: [
            {
              id: "t",
              name: "shell",
              cwd: "~",
              root: { id: "t-leaf", kind: "leaf", cwd: "~" },
              activePaneId: "t-leaf",
            },
          ],
          activeTabId: "t",
        },
      ] as any,
      activeWorkspaceId: "w",
    });
  }
  const tab = () => useWorkspaceStore.getState().workspaces[0].tabs[0];

  it("setTabAutoName drives Tab.name while there is no customName", () => {
    seedOneTab();
    useWorkspaceStore.getState().setTabAutoName("w", "t", "claude");
    expect(tab().name).toBe("claude");
    expect(tab().customName).toBeUndefined();
  });

  it("renameTab pins customName and blocks the auto title", () => {
    seedOneTab();
    useWorkspaceStore.getState().renameTab("w", "t", "My Tab");
    expect(tab().name).toBe("My Tab");
    expect(tab().customName).toBe("My Tab");
    // auto title is now suppressed
    useWorkspaceStore.getState().setTabAutoName("w", "t", "claude");
    expect(tab().name).toBe("My Tab");
  });

  it("clearTabCustomName lets the auto title take over again", () => {
    seedOneTab();
    useWorkspaceStore.getState().renameTab("w", "t", "My Tab");
    useWorkspaceStore.getState().clearTabCustomName("w", "t");
    expect(tab().customName).toBeUndefined();
    // name is unchanged until the next title arrives
    expect(tab().name).toBe("My Tab");
    // and the auto title now flows through
    useWorkspaceStore.getState().setTabAutoName("w", "t", "claude");
    expect(tab().name).toBe("claude");
  });

  it("clearTabCustomName is a no-op when there is no customName", () => {
    seedOneTab();
    const before = useWorkspaceStore.getState().workspaces;
    useWorkspaceStore.getState().clearTabCustomName("w", "t");
    // same object reference back => store did not churn
    expect(useWorkspaceStore.getState().workspaces).toBe(before);
  });
});

describe("agent workspace projection", () => {
  it("keeps a pane's agent name local through splits, reload, and new observations", async () => {
    const store = useWorkspaceStore.getState();
    const workspaceId = "named-agents";
    const tabId = "terminal";
    const pane = (id: string): PaneLeaf => ({
      type: "leaf", id, cwd: "/work",
      agent: { kind: "codex", command: "codex", sessionId: "", instanceId: id },
    });
    const project = (revision: number, root: PaneTree) =>
      store.applyAgentWorkspace("host-b", {
        id: workspaceId, revision, name: "Agents",
        tabs: [{ id: tabId, name: "Automatic", cwd: "/work", root }],
      });
    const tab = () => useWorkspaceStore.getState().workspaces
      .find((workspace) => workspace.id === workspaceId)!.tabs[0];

    project(1, pane("first"));
    store.setPaneAgentName(workspaceId, tabId, "first", "  修复登录  ");
    project(2, {
      type: "split", id: "split", direction: "row", sizes: [50, 50],
      children: [pane("first"), pane("second")],
    });
    expect(tab().name).toBe("Automatic");
    expect(collectLeaves(tab().root).map((leaf) => leaf.agentName)).toEqual(["修复登录", undefined]);
    expect(collectLeaves(toSharedTab(tab()).root).every((leaf) => !("agentName" in leaf))).toBe(true);

    flushWorkspacePersistence();
    const persisted = memStore.get("yterminal-workspaces")!;
    useWorkspaceStore.setState({ workspaces: [] });
    memStore.set("yterminal-workspaces", persisted);
    await useWorkspaceStore.persist.rehydrate();
    expect(collectLeaves(tab().root)[0].agentName).toBe("修复登录");

    const replacement = { ...pane("first"), runtimeTitle: "New automatic title" };
    project(3, { ...replacement, agent: undefined });
    project(4, { ...replacement, agent: { ...replacement.agent!, instanceId: "new" } });
    // Runtime titles feed pane-runtime-store; the stored name stays shared.
    expect(tab().name).toBe("Automatic");
    expect(collectLeaves(tab().root)[0].runtimeTitle).toBeUndefined();
    expect(collectLeaves(tab().root)[0].agentName).toBe("修复登录");

    store.setPaneAgentName(workspaceId, tabId, "first", "  ");
    expect(collectLeaves(tab().root)[0].agentName).toBeUndefined();
  });

  it("preserves each client's workspace order when an agent snapshot is reordered", () => {
    useWorkspaceStore.setState({
      workspaces: [
        {
          id: "second-in-agent",
          hostId: "host-b",
          name: "First locally",
          tabs: [],
          activeTabId: null,
        },
        {
          id: "first-in-agent",
          hostId: "host-b",
          name: "Second locally",
          tabs: [],
          activeTabId: null,
        },
      ],
      activeWorkspaceId: "second-in-agent",
    });
    useWorkspaceStore.getState().applyAgentSnapshot("host-b", [
      {
        id: "first-in-agent",
        revision: 2,
        name: "Second locally",
        tabs: [],
      },
      {
        id: "second-in-agent",
        revision: 3,
        name: "First locally",
        tabs: [],
      },
    ]);
    expect(
      useWorkspaceStore.getState().workspaces.map((workspace) => workspace.id)
    ).toEqual(["second-in-agent", "first-in-agent"]);
  });

  it("keeps client-private resume env while applying public runtime updates", () => {
    useWorkspaceStore.setState({
      workspaces: [
        {
          id: "remote-w",
          hostId: "host-b",
          name: "Remote",
          tabs: [
            {
              id: "tab",
              name: "shell",
              cwd: "/work",
              root: {
                type: "leaf",
                id: "pane",
                cwd: "/work",
                agent: {
                  kind: "claude",
                  command: "claude-company",
                  sessionId: "agent-session",
                  env: { ANTHROPIC_AUTH_TOKEN: "private" },
                },
              },
              activePaneId: "pane",
            },
          ],
          activeTabId: "tab",
        },
      ],
      activeWorkspaceId: "remote-w",
    });
    useWorkspaceStore.getState().applyAgentWorkspace("host-b", {
      id: "remote-w",
      revision: 2,
      name: "Remote",
      tabs: [
        {
          id: "tab",
          name: "claude",
          cwd: "/work/new",
          root: {
            type: "leaf",
            id: "pane",
            cwd: "/work/new",
            runtimeStatus: "working",
            runtimeTitle: "remote build",
            agent: {
              kind: "claude",
              command: "claude-company",
              sessionId: "agent-session",
            },
          },
        },
      ],
    });
    const leaf = useWorkspaceStore.getState().workspaces[0].tabs[0].root;
    expect(leaf.type).toBe("leaf");
    if (leaf.type !== "leaf") throw new Error("expected leaf");
    expect(leaf.runtimeStatus).toBeUndefined();
    expect(leaf.runtimeTitle).toBeUndefined();
    expect(useWorkspaceStore.getState().workspaces[0].tabs[0].name).toBe(
      "claude"
    );
    expect(leaf.agent?.env).toEqual({ ANTHROPIC_AUTH_TOKEN: "private" });
  });

  it("keeps private env when the same process gains a resume ID and drops it on replacement", () => {
    const store = useWorkspaceStore.getState();
    const project = (revision: number, instanceId: string, sessionId: string) =>
      store.applyAgentWorkspace("local", {
        id: "qa-w",
        revision,
        name: "QA",
        tabs: [{
          id: "qa-t",
          name: "shell",
          cwd: "/work",
          root: {
            type: "leaf",
            id: "qa-p",
            cwd: "/work",
            agent: { kind: "codex", command: "codex", instanceId, sessionId },
          },
        }],
      });
    const localEnv = () => {
      const root = useWorkspaceStore.getState().workspaces
        .find((workspace) => workspace.id === "qa-w")?.tabs[0].root;
      return root?.type === "leaf" ? root.agent?.env : undefined;
    };
    const env = { OPENAI_MODEL: "fixture" };
    project(1, "first", "");
    store.setPaneAgentEnv("qa-w", "qa-t", "qa-p", "first", env);
    project(2, "first", "resume-id");
    expect(localEnv()).toEqual(env);
    project(3, "replacement", "resume-id");
    store.setPaneAgentEnv("qa-w", "qa-t", "qa-p", "first", env);
    expect(localEnv()).toBeUndefined();
  });

  it("preserves client-local split sizes until the shared structure changes", () => {
    const leaf = (id: string) => ({
      type: "leaf" as const,
      id,
      cwd: "/work",
    });
    useWorkspaceStore.setState({
      workspaces: [
        {
          id: "remote-w",
          hostId: "host-b",
          name: "Remote",
          tabs: [
            {
              id: "tab",
              name: "shell",
              cwd: "/work",
              root: {
                type: "split",
                id: "split",
                direction: "row",
                children: [leaf("a"), leaf("b")],
                sizes: [25, 75],
              },
              activePaneId: "a",
            },
          ],
          activeTabId: "tab",
        },
      ],
      activeWorkspaceId: "remote-w",
    });

    useWorkspaceStore.getState().applyAgentWorkspace("host-b", {
      id: "remote-w",
      revision: 2,
      name: "Remote",
      tabs: [
        {
          id: "tab",
          name: "shell",
          cwd: "/work",
          root: {
            type: "split",
            id: "split",
            direction: "row",
            children: [leaf("a"), leaf("b")],
            sizes: [50, 50],
          },
        },
      ],
    });
    let root = useWorkspaceStore.getState().workspaces[0].tabs[0].root;
    expect(root.type === "split" ? root.sizes : []).toEqual([25, 75]);

    useWorkspaceStore.getState().applyAgentWorkspace("host-b", {
      id: "remote-w",
      revision: 3,
      name: "Remote",
      tabs: [
        {
          id: "tab",
          name: "shell",
          cwd: "/work",
          root: {
            type: "split",
            id: "split",
            direction: "row",
            children: [leaf("a"), leaf("b"), leaf("c")],
            sizes: [34, 33, 33],
          },
        },
      ],
    });
    root = useWorkspaceStore.getState().workspaces[0].tabs[0].root;
    expect(root.type === "split" ? root.sizes : []).toEqual([34, 33, 33]);
  });
});

describe("projection structural sharing", () => {
  const leaf = (id: string, cwd = "/w"): PaneLeaf => ({ type: "leaf", id, cwd });
  const document = (revision: number, secondCwd = "/w") => ({
    id: "shared-w",
    revision,
    name: "Shared",
    tabs: [
      { id: "t1", name: "one", cwd: "/w", root: leaf("p1") },
      { id: "t2", name: "two", cwd: "/w", root: leaf("p2", secondCwd) },
      { id: "t3", name: "three", cwd: "/w", root: leaf("p3") },
    ],
  });
  const workspace = () =>
    useWorkspaceStore.getState().workspaces.find((item) => item.id === "shared-w")!;

  beforeEach(() => {
    useWorkspaceStore.setState({ workspaces: [], activeWorkspaceId: null });
  });

  it("keeps unchanged objects and skips no-op projections", () => {
    const store = useWorkspaceStore.getState();
    store.applyAgentWorkspace("local", document(1));
    const before = useWorkspaceStore.getState().workspaces;
    store.applyAgentWorkspace("local", document(2));
    expect(useWorkspaceStore.getState().workspaces).toBe(before);

    store.applyAgentWorkspace("local", document(3, "/elsewhere"));
    const after = workspace();
    expect(after.tabs[0]).toBe(before[0].tabs[0]);
    expect(after.tabs[2]).toBe(before[0].tabs[2]);
    expect(after.tabs[1]).not.toBe(before[0].tabs[1]);
  });

  it("keeps pinned tabs first and translates reorders to the shared order", () => {
    const store = useWorkspaceStore.getState();
    store.applyAgentWorkspace("local", document(1));
    store.toggleTabPin("shared-w", "t3");
    store.applyAgentWorkspace("local", document(2, "/changed"));
    expect(workspace().tabs.map((tab) => tab.id)).toEqual(["t3", "t1", "t2"]);
    expect(workspace().tabs[0].pinned).toBe(true);
  });

  it("does not touch the store for unchanged focus", () => {
    const store = useWorkspaceStore.getState();
    store.applyAgentWorkspace("local", document(1));
    const before = useWorkspaceStore.getState().workspaces;
    store.setActiveTab("shared-w", workspace().activeTabId!);
    store.setActivePane("shared-w", "t1", "p1");
    store.updatePaneCwd("shared-w", "t1", "p1", "/w", { sync: false });
    expect(useWorkspaceStore.getState().workspaces).toBe(before);
  });
});
