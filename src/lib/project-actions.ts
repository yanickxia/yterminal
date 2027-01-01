import { useLayoutStore } from "../stores/layout-store";
import { useProjectStore, useProjectUI } from "../stores/project-store";
import { makeTab, makeWorkspace, useWorkspaceStore } from "../stores/workspace-store";
import { HostRequestError, type HostTransport } from "./host-transport";
import { hostOf, matchesBinding, projectFor, type Project } from "./projects";
import type { Workspace } from "./types";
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
    !useWorkspaceStore.getState().workspaces.some((ws) => ws.id === w.id && hostOf(ws) === hostOf(w))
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

interface OpenOptions {
  projectId?: string;
  name: string;
  hostId: string;
  cwd: string;
  workspaceId?: string;
  linkOnly?: boolean;
}

const opening = new Map<string, Promise<void>>();

export function openProjectTab(options: OpenOptions) {
  if (options.workspaceId && !options.linkOnly) return open(options);
  const key = JSON.stringify([options.projectId ?? options.name, options.hostId]);
  const pending = opening.get(key);
  if (pending) return pending;
  const task = open(options).finally(() => opening.delete(key));
  opening.set(key, task);
  return task;
}

async function open({ projectId, name, hostId, cwd, workspaceId, linkOnly }: OpenOptions) {
  const initial = useWorkspaceStore.getState().activeWorkspace();
  const initialEmpty = useWorkspaceStore.getState().emptyProject?.id;
  const initialView = useLayoutStore.getState().projectView;
  const host = await requireHost(hostId);
  const path = await resolveProjectCwd(host, cwd);
  const { projects } = useProjectStore.getState();
  const p = projects.find((item) => item.id === projectId);
  if (projectId && !p) throw new Error("Project no longer available.");
  const { workspaces } = useWorkspaceStore.getState();
  const binding = p?.bindings.find((b) => b.hostId === hostId);
  const bound = binding && workspaces.find((w) => matchesBinding(binding, w));
  const existing = workspaces.find((w) => w.id === workspaceId && hostOf(w) === hostId);
  if (workspaceId && !existing) throw new Error("Workspace no longer available.");
  if (bound && bound !== existing) throw new Error("Host association changed. Reopen the menu.");
  if (
    existing &&
    projects.some((other) => other !== p && other.bindings.some((b) => matchesBinding(b, existing)))
  ) {
    throw new Error("Workspace already belongs to another project.");
  }
  if (host !== (await requireHost(hostId))) throw new Error("Host reconnected. Please retry.");
  const w = existing ?? makeWorkspace(p?.name ?? name, hostId, path);
  let tabId = w.activeTabId;
  if (!existing) {
    await queueCreateWorkspace(w);
  } else if (!linkOnly) {
    const tab = makeTab("shell", path);
    tabId = tab.id;
    await queueWorkspaceOperation(
      w.id,
      {
        op: "add_tab",
        data: { tab: toSharedTab(tab), index: null },
      },
      hostId,
    );
  }
  await flushWorkspaceOperations(w.id);
  const store = useWorkspaceStore.getState();
  const confirmed = store.workspaces.find((item) => item.id === w.id && hostOf(item) === hostId);
  if (!confirmed || (tabId && !confirmed.tabs.some((t) => t.id === tabId))) {
    throw new Error("Host did not confirm the new workspace or tab.");
  }
  if (!bound) {
    useProjectStore
      .getState()
      .link(projectId, name, { hostId, workspaceId: w.id, rootCwd: cwd.trim() });
  }
  // A slow SSH response must not redirect typing after the user switches tasks.
  const active = store.activeWorkspace();
  if (
    initialView !== useLayoutStore.getState().projectView ||
    initialEmpty !== store.emptyProject?.id ||
    (initial && (initial.id !== active?.id || initial.activeTabId !== active.activeTabId))
  )
    return;
  useLayoutStore.getState().setProjectView(true);
  if (tabId) store.setActiveTab(w.id, tabId);
  else store.setActiveWorkspace(w.id);
}

export function chooseProjectHost(p: Project, hostId: string) {
  const binding = p.bindings.find((b) => b.hostId === hostId);
  const w =
    binding && useWorkspaceStore.getState().workspaces.find((w) => matchesBinding(binding, w));
  if (!w || !binding) {
    useProjectUI.getState().show({ type: "link", projectId: p.id, hostId });
    return;
  }
  void openProjectTab({
    projectId: p.id,
    name: p.name,
    hostId,
    workspaceId: w.id,
    cwd: binding.rootCwd,
  }).catch((error) => projectError(error, w));
}
