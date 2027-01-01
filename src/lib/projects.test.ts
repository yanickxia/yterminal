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

import { flushWorkspacePersistence, ensureSeedWorkspace, makeTab, makeWorkspace, useWorkspaceStore } from "../stores/workspace-store";
import { useLayoutStore } from "../stores/layout-store";
import { observeProjects, selectProject, useProjectStore } from "../stores/project-store";
import { HostRequestError } from "./host-transport";
import { openProjectTab, resolveProjectCwd } from "./project-actions";
import { hostOf, projectFor, projectTabs, projectTarget, tabKey } from "./projects";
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
  store().link(undefined, "My project", binding(local));
  store().link(project().id, "", binding(remote));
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

  it("links by owner and workspace ID, never name, and enforces unique memberships", () => {
    expect(projectFor(store().projects, unassigned)).toBeUndefined();
    expect(projectFor(store().projects, { ...local, hostId: "desk" })).toBeUndefined();
    expect(() => store().link(project().id, "", binding(unassigned))).toThrow(/already linked/);
    expect(() => store().link(undefined, "Duplicate", binding(remote))).toThrow(/already belongs/);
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

  it("keeps mixed tab order on snapshot, appends new tabs and never sends a shared reorder", () => {
    const first = tabKey(remote, remote.activeTabId!);
    store().edit(project().id, { order: [first, tabKey(local, local.activeTabId!)] });
    const snapshot = toWorkspaceDocument(remote);
    snapshot.tabs.push(makeTab("added", "/linux/repo"));
    ws().applyAgentSnapshot("desk", [snapshot]);
    const tabs = projectTabs(project(), ws().workspaces);
    expect(tabs.map((e) => e.workspace.id)).toEqual([remote.id, local.id, remote.id]);
    expect(tabs[2].tab.name).toBe("added");
    expect(project().order[0]).toBe(first);
    expect(queueWorkspaceOperation).not.toHaveBeenCalled();
    expect(JSON.stringify(toWorkspaceDocument(remote))).not.toContain("rootCwd");
  });

  it("moves to the adjacent visible tab on close, retaining an empty project", () => {
    ws().removeTab(local.id, local.activeTabId!);
    expect(ws().activeWorkspaceId).toBe(remote.id);
    ws().closePane(remote.id, remote.activeTabId!, remote.tabs[0].activePaneId);
    expect(projectTabs(project(), ws().workspaces)).toHaveLength(0);
    expect(projectTarget(project(), ws().workspaces).workspace.id).toBe(remote.id);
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
    store().unlink(project().id, "desk");
    expect(projectFor(store().projects, remote)).toBeUndefined();
    store().remove(project().id);
    expect(ws().workspaces).toBe(before);
    expect(queueWorkspaceOperation).not.toHaveBeenCalled();
  });

  it("keeps a missing binding repairable without claiming a same-name replacement", () => {
    ws().removeAgentWorkspace("desk", remote.id);
    expect(project().bindings).toHaveLength(2);
    expect(projectFor(store().projects, unassigned)).toBeUndefined();
    store().link(project().id, "", binding(unassigned));
    expect(project().bindings).toHaveLength(2);
    expect(projectFor(store().projects, unassigned)).toBe(project());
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
    store().unlink(project().id, "desk");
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

  it("links a pre-existing workspace without opening or replacing its tabs", async () => {
    store().unlink(project().id, "desk");
    await openProjectTab({ ...options(), workspaceId: remote.id, linkOnly: true });
    expect(ws().activeWorkspace()?.tabs).toBe(remote.tabs);
    expect(queueCreateWorkspace).not.toHaveBeenCalled();
    expect(queueWorkspaceOperation).not.toHaveBeenCalled();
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
    store().unlink(project().id, "desk");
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
