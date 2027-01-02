import { beforeEach, describe, expect, it, vi } from "vitest";
import type { HostTransport } from "./host-transport";
import type { Workspace } from "./types";
import type { WorkspaceDocument } from "./workspace-protocol";

vi.hoisted(() => {
  const map = new Map<string, string>();
  const storage = {
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => map.set(k, v),
    removeItem: (k: string) => map.delete(k),
  };
  vi.stubGlobal("localStorage", storage);
  vi.stubGlobal("window", { localStorage: storage });
});

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(), isTauri: () => true }));
vi.mock("./logger", () => ({ logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn() } }));
vi.mock("./workspace-sync", () => ({
  requireHost: vi.fn(),
  transportForWorkspace: vi.fn(),
  queueWorkspaceOperation: vi.fn(),
  queueCreateWorkspace: vi.fn(),
  flushWorkspaceOperations: vi.fn(),
  queueDeleteWorkspace: vi.fn(),
}));

import {
  flushWorkspacePersistence,
  ensureSeedWorkspace,
  makeTab,
  makeWorkspace,
  useWorkspaceStore,
} from "../stores/workspace-store";
import { useLayoutStore } from "../stores/layout-store";
import {
  observeProjects,
  selectProject,
  selectUnassigned,
  useProjectStore,
} from "../stores/project-store";
import { HostRequestError } from "./host-transport";
import {
  openFileInView,
  openProjectTab,
  resolveProjectCwd,
  uncategorizedWorkspace,
} from "./project-actions";
import {
  groupWorkspaces,
  hostOf,
  projectFor,
  projectTabs,
  projectTarget,
  tabKey,
  unassignedWorkspaces,
  visibleTabEntries,
} from "./projects";
import { toWorkspaceDocument } from "./workspace-protocol";
import { queueCreateWorkspace, queueWorkspaceOperation, requireHost } from "./workspace-sync";

const ws = useWorkspaceStore.getState;
const store = useProjectStore.getState;
const project = () => store().projects[0];
const binding = (w: Workspace) => ({ workspaceId: w.id, hostId: hostOf(w), rootCwd: "~/repo" });
const local = makeWorkspace("same", "local", "/mac/repo");
const remote = makeWorkspace("same", "desk", "/linux/repo");
const unassigned = makeWorkspace("same", "desk");
const options = () => ({
  projectId: project().id,
  name: project().name,
  hostId: "desk",
  cwd: "~/repo",
});

function host() {
  return {
    hello: { capabilities: ["validate_directory_v1"] },
    request: vi.fn(async (request: { method: string }) =>
      request.method === "home_dir"
        ? { kind: "home_directory", data: { path: "/linux" } }
        : { kind: "ack" },
    ),
  } as unknown as HostTransport;
}

beforeEach(() => {
  vi.resetAllMocks();
  useWorkspaceStore.setState({
    workspaces: [local, remote, unassigned],
    activeWorkspaceId: local.id,
    emptyProject: null,
  });
  useProjectStore.setState({ projects: [] });
  useLayoutStore.getState().setProjectView(true);
  const stop = observeProjects();
  store().assign(undefined, "My project", binding(local), local.activeTabId!);
  store().assign(project().id, "", binding(remote), remote.activeTabId!);
  vi.mocked(requireHost).mockResolvedValue(host());
  return stop;
});

describe("project navigation", () => {
  it("creates, selects and restores a project with only a name and no host requests", async () => {
    expect(() => store().createEmpty("  ")).toThrow("Enter a project name");
    store().createEmpty("  No host  ");
    const empty = store().projects[1];
    expect(empty).toMatchObject({ name: "No host", bindings: [], order: [] });
    expect(ws().emptyProject?.id).toBe(empty.id);
    expect(ws().activeWorkspace()).toBeUndefined();
    flushWorkspacePersistence();
    const saved = localStorage.getItem("yterminal-workspaces")!;
    ws().setActiveWorkspace(remote.id);
    localStorage.setItem("yterminal-workspaces", saved);
    await useWorkspaceStore.persist.rehydrate();
    ensureSeedWorkspace();
    ws().applyAgentSnapshot("desk", [toWorkspaceDocument(remote)]);
    ws().applyAgentWorkspace("desk", toWorkspaceDocument(unassigned));
    expect(ws().emptyProject?.id).toBe(empty.id);
    expect(ws().activeWorkspaceId).toBeNull();
    expect(requireHost).not.toHaveBeenCalled();
    expect(queueCreateWorkspace).not.toHaveBeenCalled();
    expect(queueWorkspaceOperation).not.toHaveBeenCalled();
    useLayoutStore.getState().setProjectView(false);
    expect(ws().activeWorkspaceId).toBe(local.id);
    expect(ws().emptyProject).toBeNull();
  });

  it("clears an empty selection on a real tab jump and restores the last workspace on deletion", () => {
    store().createEmpty("First");
    const first = store().projects[1];
    ws().setActiveTab(remote.id, remote.activeTabId!);
    expect(ws().emptyProject).toBeNull();
    store().createEmpty("Second");
    selectProject(first);
    expect(ws().emptyProject?.id).toBe(first.id);
    store().remove(first.id);
    expect(ws().activeWorkspaceId).toBe(remote.id);
    expect(ws().emptyProject).toBeNull();
  });

  it("identifies tabs by owner, workspace and tab ID, never name", () => {
    expect(projectFor(store().projects, unassigned)).toBeUndefined();
    expect(projectFor(store().projects, { ...local, hostId: "desk" })).toBeUndefined();
    expect(projectFor(store().projects, remote, local.activeTabId)).toBeUndefined();
    expect(() => store().assign(undefined, "Missing", binding(remote), "missing")).toThrow(
      /Tab no longer/,
    );
    expect(projectTabs(project(), ws().workspaces).map((t) => t.workspace.id)).toEqual([
      local.id,
      remote.id,
    ]);
  });

  it("activates the real owner atomically and restores last focus after a jump", () => {
    const seen: string[] = [];
    const stop = useWorkspaceStore.subscribe((s) => seen.push(s.activeWorkspaceId!));
    ws().setActiveTab(remote.id, remote.activeTabId!);
    expect(seen).toEqual([remote.id]);
    stop();
    ws().setActiveWorkspace(unassigned.id);
    selectProject(project());
    expect(ws().activeWorkspace()?.id).toBe(remote.id);
    expect(ws().activeWorkspace()?.activeTabId).toBe(remote.activeTabId);
    expect(queueWorkspaceOperation).not.toHaveBeenCalled();
  });

  it("keeps mixed tab order on snapshot without absorbing new tabs or sending a shared reorder", () => {
    const first = tabKey(remote, remote.activeTabId!);
    store().reorder(project().id, [first, tabKey(local, local.activeTabId!)]);
    const snapshot = toWorkspaceDocument(remote);
    snapshot.tabs.push(makeTab("added", "/linux/repo"));
    ws().applyAgentSnapshot("desk", [snapshot]);
    const tabs = projectTabs(project(), ws().workspaces);
    expect(tabs.map((e) => e.workspace.id)).toEqual([remote.id, local.id]);
    const [loose] = unassignedWorkspaces(store().projects, ws().workspaces);
    expect(loose.tabs.map((t) => t.name)).toEqual(["added"]);
    selectUnassigned(loose);
    expect(ws().activeWorkspace()?.activeTabId).toBe(snapshot.tabs[1].id);
    expect(
      visibleTabEntries(store().projects, ws().workspaces, ws().activeWorkspace()!, true),
    ).toHaveLength(1);
    expect(
      visibleTabEntries(store().projects, ws().workspaces, ws().activeWorkspace()!, false),
    ).toHaveLength(2);
    expect(project().order[0]).toBe(first);
    expect(queueWorkspaceOperation).not.toHaveBeenCalled();
    expect(JSON.stringify(toWorkspaceDocument(remote))).not.toContain("rootCwd");
  });

  it("moves to the adjacent visible tab on close, retaining an empty project", () => {
    ws().removeTab(local.id, local.activeTabId!);
    expect(ws().activeWorkspaceId).toBe(remote.id);
    ws().closePane(remote.id, remote.activeTabId!, remote.tabs[0].activePaneId);
    expect(projectTabs(project(), ws().workspaces)).toHaveLength(0);
    expect(projectTarget(project(), ws().workspaces)).toBeUndefined();
    expect(project().order).toEqual([]);
    expect(ws().emptyProject?.id).toBe(project().id);
    expect(project().bindings).toHaveLength(2);
    expect(ws().workspaces).toHaveLength(3);
  });

  it("retains host defaults, restores project grouping and stores references only", async () => {
    const snapshot = JSON.parse(localStorage.getItem("yterminal.projects")!);
    expect(snapshot.state.projects).toEqual(store().projects);
    expect(snapshot.state.projects[0]).not.toHaveProperty("tabs");
    expect(snapshot.state.projects[0].bindings[0]).not.toHaveProperty("workspace");
    const saved = localStorage.getItem("yterminal.projects")!;
    useProjectStore.setState({ projects: [] });
    localStorage.setItem("yterminal.projects", saved);
    await useProjectStore.persist.rehydrate();
    expect(projectTabs(project(), ws().workspaces)).toHaveLength(2);
    useLayoutStore.getState().setProjectView(false);
    expect(localStorage.getItem("yterminal.layout.view")).toBe("host");
  });

  it("does not change By Host close behavior or send termination on unlink", () => {
    useLayoutStore.getState().setProjectView(false);
    ws().removeTab(local.id, local.activeTabId!);
    expect(ws().activeWorkspaceId).toBe(local.id);
    vi.clearAllMocks();
    const before = ws().workspaces;
    store().unlink(project().id, binding(remote));
    expect(projectFor(store().projects, remote)).toBeUndefined();
    store().remove(project().id);
    expect(ws().workspaces).toBe(before);
    expect(queueWorkspaceOperation).not.toHaveBeenCalled();
  });

  it("keeps a missing binding repairable without claiming a same-name replacement", () => {
    ws().removeAgentWorkspace("desk", remote.id);
    expect(project().bindings).toHaveLength(2);
    expect(projectFor(store().projects, unassigned)).toBeUndefined();
    store().assign(project().id, "", binding(unassigned), unassigned.activeTabId!);
    expect(project().bindings).toHaveLength(3);
    expect(projectFor(store().projects, unassigned)).toBe(project());
  });
  it("moves just one tab, leaving unrelated and unassigned tabs in the same workspace", () => {
    ws().addTab(local.id, "second");
    const second = ws().activeWorkspace()!.activeTabId!;
    ws().addTab(local.id, "third");
    const third = ws().activeWorkspace()!.activeTabId!;
    vi.clearAllMocks();
    store().assign(undefined, "Second", binding(local), second);
    const other = store().projects[1];
    expect(projectFor(store().projects, local, second)).toBe(other);
    expect(projectFor(store().projects, local, third)).toBeUndefined();
    expect(projectFor(store().projects, local)).toBe(project());
    selectProject(other);
    expect(ws().activeWorkspace()?.activeTabId).toBe(second);
    store().assign(project().id, "", binding(local), second);
    expect(store().projects[1].order).toEqual([]);
    expect(project().order).toHaveLength(3);
    store().unassign(project().id, tabKey(local, second));
    expect(projectFor(store().projects, local, second)).toBeUndefined();
    expect(project().order).toHaveLength(2);
    expect(ws().activeWorkspace()?.tabs).toHaveLength(3);
    expect(queueWorkspaceOperation).not.toHaveBeenCalled();
  });

  it("shares one host across multiple workspaces with independent settings and unlink", () => {
    store().assign(
      project().id,
      "",
      { ...binding(unassigned), rootCwd: "/other" },
      unassigned.activeTabId!,
    );
    expect(project().order).toHaveLength(3);
    expect(project().bindings.map((b) => b.rootCwd)).toEqual(["~/repo", "~/repo", "/other"]);
    store().unlink(project().id, binding(remote));
    expect(projectFor(store().projects, remote)).toBeUndefined();
    expect(projectFor(store().projects, unassigned)).toBe(project());
    expect(project().order).toHaveLength(2);
  });

  it("keeps the project empty after its last tab closes alongside unassigned siblings", () => {
    store().unlink(project().id, binding(remote));
    ws().addTab(local.id, "loose");
    const loose = ws().activeWorkspace()!.activeTabId;
    selectProject(project());
    ws().removeTab(local.id, local.activeTabId!);
    expect(ws().emptyProject?.id).toBe(project().id);
    expect(ws().activeWorkspace()).toBeUndefined();
    useLayoutStore.getState().setProjectView(false);
    expect(ws().activeWorkspace()?.activeTabId).toBe(loose);
  });

  it("limits badge inputs to each group's own panes, including two projects in the same workspace", () => {
    ws().addTab(local.id, "second");
    const second = ws().activeWorkspace()!.activeTabId!;
    store().assign(undefined, "Two", binding(local), second);
    ws().addTab(local.id, "unassigned");
    const w = ws().activeWorkspace()!;
    const groups = groupWorkspaces(store().projects, [w]);
    expect(groups.get(project().id)?.[0].tabs).toEqual(local.tabs);
    expect(groups.get(store().projects[1].id)?.[0].tabs.map((t) => t.id)).toEqual([second]);
    expect(groups.get(undefined)?.[0].tabs.map((t) => t.id)).toEqual([w.activeTabId]);
  });

  it("remembers the adjacent tab on close even if it is already the workspace fallback", () => {
    ws().addTab(local.id, "middle");
    const middle = ws().activeWorkspace()!.activeTabId!;
    store().assign(project().id, "", binding(local), middle);
    ws().addTab(local.id, "last");
    const last = ws().activeWorkspace()!.activeTabId!;
    store().assign(project().id, "", binding(local), last);
    ws().setActiveTab(local.id, middle);
    ws().removeTab(local.id, middle);
    expect(ws().activeWorkspace()?.activeTabId).toBe(last);
    ws().setActiveWorkspace(unassigned.id);
    selectProject(project());
    expect(ws().activeWorkspace()?.activeTabId).toBe(last);
  });

  it("stays in Unassigned when a hidden project tab is the workspace fallback", () => {
    ws().addTab(local.id, "loose");
    const loose = ws().activeWorkspace()!.activeTabId!;
    ws().addTab(local.id, "to close");
    const closing = ws().activeWorkspace()!.activeTabId!;
    ws().addTab(local.id, "other project");
    const other = ws().activeWorkspace()!.activeTabId!;
    store().assign(undefined, "Other", binding(local), other);
    ws().setActiveTab(local.id, closing);
    ws().removeTab(local.id, closing);
    expect(ws().activeWorkspace()?.activeTabId).toBe(loose);
  });

  it("migrates v1 workspace memberships once and preserves order, even for an uncached host", async () => {
    const keys = [...project().order].reverse();
    const legacy = { ...project(), order: keys, lastTab: keys[0] };
    useWorkspaceStore.setState({ workspaces: [local] });
    localStorage.setItem(
      "yterminal.projects",
      JSON.stringify({ version: 1, state: { projects: [legacy] } }),
    );
    await useProjectStore.persist.rehydrate();
    expect(project().order).toEqual(keys);
    store().reorder(project().id, [keys[1]]);
    expect(project().order).toEqual(keys);
    ws().applyAgentWorkspace("desk", toWorkspaceDocument(remote));
    ws().addTab(local.id, "after migration");
    await useProjectStore.persist.rehydrate();
    expect(project().order).toEqual(keys);
    expect(JSON.parse(localStorage.getItem("yterminal.projects")!).version).toBe(2);
    expect(projectFor(store().projects, ws().activeWorkspace())).toBeUndefined();
  });

  it("scopes file viewer reuse to the current tab group", () => {
    const file = { path: "/notes", language: "text", markdown: false };
    const one = openFileInView(local.id, file);
    expect(projectFor(store().projects, local, one)).toBe(project());
    expect(openFileInView(local.id, file)).toBe(one);
    ws().addTab(local.id, "unassigned");
    const two = openFileInView(local.id, file);
    expect(two).not.toBe(one);
    expect(projectFor(store().projects, local, two)).toBeUndefined();
    expect(openFileInView(local.id, file)).toBe(two);
  });
});

describe("opening project tabs", () => {
  it("binds the first remote shell only after the chosen host confirms it", async () => {
    store().createEmpty("No host");
    const empty = store().projects[1];
    const open = () => openProjectTab({ ...options(), projectId: empty.id, name: empty.name });
    vi.mocked(requireHost).mockRejectedValueOnce(new Error("offline"));
    await expect(open()).rejects.toThrow("offline");
    expect(ws().emptyProject?.id).toBe(empty.id);
    expect(store().projects[1].bindings).toEqual([]);
    vi.mocked(queueCreateWorkspace).mockImplementation(async (w) => {
      expect(w.hostId).toBe("desk");
      ws().applyAgentWorkspace("desk", toWorkspaceDocument(w));
      expect(ws().activeWorkspaceId).toBeNull();
    });
    await open();
    expect(ws().emptyProject).toBeNull();
    expect(ws().activeWorkspace()?.hostId).toBe("desk");
    expect(projectFor(store().projects, ws().activeWorkspace())?.id).toBe(empty.id);
    expect(queueCreateWorkspace).toHaveBeenCalledTimes(1);
  });

  it("resolves the target home, checks the actual directory and activates only after ack", async () => {
    const device = host();
    vi.mocked(requireHost).mockResolvedValue(device);
    vi.mocked(queueWorkspaceOperation).mockImplementation(async (id, op, owner) => {
      expect(id).toBe(remote.id);
      expect(owner).toBe("desk");
      expect(ws().activeWorkspaceId).toBe(local.id);
      if (op.op !== "add_tab") throw new Error("wrong op");
      expect(op.data.tab.root).toMatchObject({ cwd: "/linux/repo" });
      const doc: WorkspaceDocument = toWorkspaceDocument(remote);
      doc.tabs.push(op.data.tab);
      if (!owner) throw new Error("missing expected host");
      ws().applyAgentWorkspace(owner, doc);
    });
    await openProjectTab({ ...options(), workspaceId: remote.id });
    expect(device.request).toHaveBeenCalledWith({
      method: "validate_directory",
      params: { path: "/linux/repo" },
    });
    expect(ws().activeWorkspaceId).toBe(remote.id);
    expect(ws().activeWorkspace()?.activeTabId).not.toBe(remote.activeTabId);
    expect(project().bindings[1].rootCwd).toBe("~/repo");
  });

  it("creates exactly one first tab even with concurrent clicks", async () => {
    store().unlink(project().id, binding(remote));
    vi.mocked(queueCreateWorkspace).mockImplementation(async (w) => {
      expect(w.hostId).toBe("desk");
      expect(w.tabs).toHaveLength(1);
      expect(w.tabs[0].cwd).toBe("/linux/repo");
      expect(project().bindings).toHaveLength(1);
      ws().applyAgentWorkspace("desk", toWorkspaceDocument(w));
    });
    await Promise.all([openProjectTab(options()), openProjectTab(options())]);
    expect(queueCreateWorkspace).toHaveBeenCalledTimes(1);
    expect(queueWorkspaceOperation).not.toHaveBeenCalled();
    expect(project().bindings).toHaveLength(2);
  });

  it("assigns a pre-existing tab offline without opening or replacing its session", () => {
    store().unlink(project().id, binding(remote));
    store().assign(project().id, "", binding(remote), remote.activeTabId!);
    expect(requireHost).not.toHaveBeenCalled();
    selectProject(project());
    expect(ws().activeWorkspace()?.tabs).toBe(remote.tabs);
    expect(queueCreateWorkspace).not.toHaveBeenCalled();
    expect(queueWorkspaceOperation).not.toHaveBeenCalled();
  });

  it("puts only the fifth tab in the project when the chosen workspace already has four", async () => {
    const doc = toWorkspaceDocument(unassigned);
    doc.tabs.push(makeTab("2"), makeTab("3"), makeTab("4"));
    ws().applyAgentWorkspace("desk", doc);
    vi.mocked(queueWorkspaceOperation).mockImplementation(async (_id, op) => {
      if (op.op !== "add_tab") throw new Error("wrong op");
      doc.tabs.push(op.data.tab);
      ws().applyAgentWorkspace("desk", doc);
    });
    store().createEmpty("chezmoi");
    const id = store().projects[1].id;
    await openProjectTab({ ...options(), projectId: id, workspaceId: unassigned.id });
    const w = ws().activeWorkspace()!;
    expect(w.tabs).toHaveLength(5);
    expect(w.activeTabId).toBe(doc.tabs[4].id);
    expect(store().projects[1].order).toEqual([tabKey(w, doc.tabs[4].id)]);
    expect(unassignedWorkspaces(store().projects, [w])[0].tabs).toHaveLength(4);
    expect(queueCreateWorkspace).not.toHaveBeenCalled();
  });

  it("shares one special workspace per host across projects without adopting a namesake", async () => {
    const namesake = makeWorkspace("Uncategorized", "desk");
    ws().applyAgentWorkspace("desk", toWorkspaceDocument(namesake));
    vi.mocked(queueCreateWorkspace).mockImplementation(async (w) => {
      expect(w.name).toBe("Uncategorized");
      expect(w.id).not.toBe(namesake.id);
      ws().applyAgentWorkspace(hostOf(w), toWorkspaceDocument(w));
    });
    vi.mocked(queueWorkspaceOperation).mockImplementation(async (id, op, owner) => {
      if (op.op !== "add_tab" || !owner) throw new Error("wrong op");
      const w = uncategorizedWorkspace(ws().workspaces, owner)!;
      expect(w.id).toBe(id);
      const doc = toWorkspaceDocument(w);
      doc.tabs.push(op.data.tab);
      ws().applyAgentWorkspace(owner, doc);
    });
    store().createEmpty("second");
    await Promise.all([
      openProjectTab(options()),
      openProjectTab({ ...options(), projectId: store().projects[1].id }),
    ]);
    const special = uncategorizedWorkspace(ws().workspaces, "desk")!;
    expect(special.tabs).toHaveLength(2);
    expect(
      new Set(special.tabs.map((t) => projectFor(store().projects, special, t.id)?.name)),
    ).toEqual(new Set(["My project", "second"]));
    await openProjectTab(options());
    expect(uncategorizedWorkspace(ws().workspaces, "desk")?.tabs).toHaveLength(3);
    await openProjectTab({ ...options(), hostId: "local" });
    expect(uncategorizedWorkspace(ws().workspaces, "local")?.tabs).toHaveLength(1);
    expect(queueCreateWorkspace).toHaveBeenCalledTimes(2);
    expect(queueWorkspaceOperation).toHaveBeenCalledTimes(2);
  });

  it("does not create or activate a fallback shell on offline and invalid paths", async () => {
    const device = host();
    vi.mocked(requireHost).mockRejectedValueOnce(new Error("offline")).mockResolvedValue(device);
    await expect(openProjectTab(options())).rejects.toThrow("offline");
    await expect(resolveProjectCwd(device, "relative")).rejects.toThrow("absolute");
    vi.mocked(device.request).mockRejectedValueOnce(new Error("invalid directory"));
    await expect(openProjectTab(options())).rejects.toThrow("invalid directory");
    expect(queueCreateWorkspace).not.toHaveBeenCalled();
    expect(queueWorkspaceOperation).not.toHaveBeenCalled();
    expect(ws().activeWorkspaceId).toBe(local.id);
  });

  it("leaves focus and project membership unchanged on denied creation or read-only mutation", async () => {
    store().unlink(project().id, binding(remote));
    vi.mocked(queueCreateWorkspace).mockRejectedValueOnce(new Error("creation denied"));
    await expect(openProjectTab(options())).rejects.toThrow("creation denied");
    vi.mocked(queueWorkspaceOperation).mockRejectedValueOnce(
      new HostRequestError("control_held", "read-only"),
    );
    await expect(openProjectTab({ ...options(), workspaceId: remote.id })).rejects.toThrow(
      "read-only",
    );
    expect(project().bindings).toHaveLength(1);
    expect(ws().activeWorkspaceId).toBe(local.id);
  });

  it("does not steal terminal focus when a delayed remote add finishes", async () => {
    vi.mocked(queueWorkspaceOperation).mockImplementation(async (_id, op) => {
      ws().setActiveWorkspace(unassigned.id);
      if (op.op !== "add_tab") throw new Error("wrong op");
      const doc = toWorkspaceDocument(remote);
      doc.tabs.push(op.data.tab);
      ws().applyAgentWorkspace("desk", doc);
    });
    await openProjectTab({ ...options(), workspaceId: remote.id });
    expect(ws().activeWorkspaceId).toBe(unassigned.id);
    expect(projectTabs(project(), ws().workspaces)).toHaveLength(3);
  });

  it("checks directory traversal on legacy hosts and rejects unexpected file responses", async () => {
    const device = host();
    device.hello.capabilities = [];
    vi.mocked(device.request).mockRejectedValueOnce(
      new HostRequestError("read_text_file_failed", "not a regular file: /repo/."),
    );
    await expect(resolveProjectCwd(device, "/repo")).resolves.toBe("/repo");
    await expect(resolveProjectCwd(device, "/file")).rejects.toThrow("Expected a directory");
  });
});
