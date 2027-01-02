import { useLayoutStore } from "../stores/layout-store";
import { useProjectStore, useProjectUI } from "../stores/project-store";
import { makeTab, makeWorkspace, useWorkspaceStore } from "../stores/workspace-store";
import { HostRequestError, type HostTransport } from "./host-transport";
import { hostOf, projectFor } from "./projects";
import type { TabFile, Workspace } from "./types";
import { toSharedTab } from "./workspace-protocol";
import {
  flushWorkspaceOperations,
  queueCreateWorkspace,
  queueWorkspaceOperation,
  requireHost,
  transportForWorkspace,
} from "./workspace-sync";

export async function resolveProjectCwd(host: HostTransport, input: string) {
  let path = input.trim();
  if (path === "~" || path.startsWith("~/")) {
    const result = await host.request({ method: "home_dir" });
    if (result.kind !== "home_directory" || !result.data.path) {
      throw new Error("Home directory unavailable. Enter an absolute path.");
    }
    path = result.data.path.replace(/\/$/, "") + path.slice(1) || "/";
  }
  if (!path.startsWith("/") || path.includes("\0")) {
    throw new Error("Use an absolute directory or ~/… on the selected host.");
  }
  if (host.hello.capabilities.includes("validate_directory_v1")) {
    const response = await host.request({ method: "validate_directory", params: { path } });
    if (response.kind !== "ack") throw new Error("Could not verify directory.");
  } else {
    // Older agents only support stat via the file viewer. The trailing /. forces
    // directory traversal and cannot resolve to a regular file. Fail closed on
    // anything except the owner's exact successful-stat/non-file response.
    const probe = path + "/.";
    try {
      await host.request({
        method: "read_text_file",
        params: { path: probe, offset: 0, max_bytes: 1 },
      });
      throw new Error("Expected a directory.");
    } catch (error) {
      if (
        !(
          error instanceof HostRequestError &&
          error.code === "read_text_file_failed" &&
          error.message === "not a regular file: " + probe
        )
      )
        throw error;
    }
  }
  return path;
}

async function writable(w: Workspace) {
  const host = await requireHost(hostOf(w));
  if (host !== transportForWorkspace(w.id)) throw new Error("Workspace host changed.");
  await host.ensureControl(w.id, false);
  if (
    host !== transportForWorkspace(w.id) ||
    !useWorkspaceStore
      .getState()
      .workspaces.some((ws) => ws.id === w.id && hostOf(ws) === hostOf(w))
  ) {
    throw new Error("Workspace is no longer available.");
  }
}

export function projectError(error: unknown, w?: Workspace) {
  const show = useProjectUI.getState().show;
  if (w && error instanceof HostRequestError && error.code === "control_held") {
    show({ type: "control", workspaceId: w.id });
  } else {
    show({
      type: "error",
      message: error instanceof Error ? error.message : String(error),
      projectId: projectFor(useProjectStore.getState().projects, w)?.id,
    });
  }
}

export function mutateTab(w: Workspace, action: () => void) {
  if (!useLayoutStore.getState().projectView) return action();
  void writable(w)
    .then(action)
    .catch((error) => projectError(error, w));
}

export function openFileInView(workspaceId: string, file: TabFile) {
  const store = useWorkspaceStore.getState();
  const w = store.workspaces.find((w) => w.id === workspaceId);
  if (!w || !useLayoutStore.getState().projectView) return store.openFileTab(workspaceId, file);
  const { projects, assign } = useProjectStore.getState();
  const project = projectFor(projects, w);
  // Reusing another project's viewer would jump groups when following a link.
  const visible = new Set(
    w.tabs.filter((t) => projectFor(projects, w, t.id) === project).map((t) => t.id),
  );
  const tabId = store.openFileTab(workspaceId, file, visible);
  if (project && !visible.has(tabId)) {
    assign(project.id, project.name, { hostId: hostOf(w), workspaceId, rootCwd: "~" }, tabId);
  }
  return tabId;
}

interface OpenOptions {
  projectId?: string;
  name: string;
  hostId: string;
  cwd: string;
  workspaceId?: string;
}

// Names are user-editable and need not be unique. A random suffix keeps the
// workspace ID distinct even when two hosts are both local on their own machine.
const uncategorizedPrefix = "ws_uncategorized_";

export function uncategorizedWorkspace(workspaces: Workspace[], hostId: string) {
  return workspaces.find((w) => hostOf(w) === hostId && w.id.startsWith(uncategorizedPrefix));
}

const opening = new Map<string, Promise<void>>();
const creating = new Map<string, Promise<void>>();

export function openProjectTab(options: OpenOptions) {
  if (options.workspaceId) return open(options);
  const key = JSON.stringify([options.projectId ?? options.name, options.hostId, options.cwd]);
  const pending = opening.get(key);
  if (pending) return pending;
  const task = open(options).finally(() => opening.delete(key));
  opening.set(key, task);
  return task;
}

async function createUncategorized(w: Workspace) {
  await queueCreateWorkspace(w);
  await flushWorkspaceOperations(w.id);
}

async function open({ projectId, name, hostId, cwd, workspaceId }: OpenOptions) {
  const initial = useWorkspaceStore.getState().activeWorkspace();
  const initialEmpty = useWorkspaceStore.getState().emptyProject?.id;
  const initialView = useLayoutStore.getState().projectView;
  const host = await requireHost(hostId);
  const path = await resolveProjectCwd(host, cwd);
  if (host !== (await requireHost(hostId))) throw new Error("Host reconnected. Please retry.");
  // The host queue is per workspace. Before the first workspace exists there is
  // no shared queue yet, so concurrent projects must wait for that first ACK.
  const pending = !workspaceId && creating.get(hostId);
  if (pending) await pending;
  if (projectId && !useProjectStore.getState().projects.some((p) => p.id === projectId)) {
    throw new Error("Project no longer available.");
  }
  const { workspaces } = useWorkspaceStore.getState();
  const existing = workspaceId
    ? workspaces.find((w) => w.id === workspaceId && hostOf(w) === hostId)
    : uncategorizedWorkspace(workspaces, hostId);
  if ((workspaceId || pending) && !existing) throw new Error("Workspace no longer available.");
  let w: Workspace;
  let tabId: string;
  if (existing) {
    w = existing;
    const tab = makeTab("shell", path);
    tabId = tab.id;
    await queueWorkspaceOperation(
      w.id,
      { op: "add_tab", data: { tab: toSharedTab(tab), index: null } },
      hostId,
    );
    await flushWorkspaceOperations(w.id);
  } else {
    w = makeWorkspace("Uncategorized", hostId, path);
    w.id = uncategorizedPrefix + w.id;
    tabId = w.tabs[0].id;
    const task = createUncategorized(w).finally(() => creating.delete(hostId));
    creating.set(hostId, task);
    await task;
  }
  const store = useWorkspaceStore.getState();
  const confirmed = store.workspaces.find((item) => item.id === w.id && hostOf(item) === hostId);
  if (!confirmed?.tabs.some((t) => t.id === tabId)) {
    throw new Error("Host did not confirm the new workspace or tab.");
  }
  useProjectStore
    .getState()
    .assign(projectId, name, { hostId, workspaceId: w.id, rootCwd: cwd.trim() }, tabId);
  // A slow SSH response must not redirect typing after the user switches tasks.
  const active = store.activeWorkspace();
  if (
    initialView !== useLayoutStore.getState().projectView ||
    initialEmpty !== store.emptyProject?.id ||
    (initial && (initial.id !== active?.id || initial.activeTabId !== active.activeTabId))
  )
    return;
  useLayoutStore.getState().setProjectView(true);
  store.setActiveTab(w.id, tabId);
}
