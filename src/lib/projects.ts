import type { Tab, Workspace } from "./types";

export interface ProjectBinding {
  hostId: string;
  workspaceId: string;
  rootCwd: string;
}

export interface Project {
  id: string;
  name: string;
  bindings: ProjectBinding[];
  order: string[];
  lastTab?: string;
  lastWorkspaceId?: string;
}

export interface TabEntry {
  id: string;
  workspace: Workspace;
  tab: Tab;
}

export function hostOf(w: Workspace) {
  return w.hostId ?? "local";
}

export function matchesBinding(b: ProjectBinding, w: Workspace) {
  return b.hostId === hostOf(w) && b.workspaceId === w.id;
}

export function projectFor(projects: Project[], w?: Workspace) {
  return w && projects.find((p) => p.bindings.some((b) => matchesBinding(b, w)));
}

export function projectMembers(p: Project, workspaces: Workspace[]) {
  return p.bindings.flatMap((b) => workspaces.filter((w) => matchesBinding(b, w)));
}

export function tabKey(w: Workspace, tabId: string) {
  return JSON.stringify([hostOf(w), w.id, tabId]);
}

export function workspaceTabs(workspace: Workspace): TabEntry[] {
  return workspace.tabs.map((tab) => ({ workspace, tab, id: tabKey(workspace, tab.id) }));
}

export function projectTabs(p: Project, workspaces: Workspace[]): TabEntry[] {
  const order = new Map(p.order.map((key, index) => [key, index]));
  const rank = (id: string) => order.get(id) ?? order.size;
  return projectMembers(p, workspaces)
    .flatMap(workspaceTabs)
    .sort((a, b) => Number(!!b.tab.pinned) - Number(!!a.tab.pinned) || rank(a.id) - rank(b.id));
}

export function projectTarget(p: Project, workspaces: Workspace[]) {
  const tabs = projectTabs(p, workspaces);
  const target = tabs.find((entry) => entry.id === p.lastTab) ?? tabs[0];
  const members = projectMembers(p, workspaces);
  const workspace =
    target?.workspace ?? members.find((w) => w.id === p.lastWorkspaceId) ?? members[0];
  return { workspace, tab: target?.tab };
}

export function reconcileProjects(
  projects: Project[],
  workspaces: Workspace[],
  activeId: string | null,
) {
  let changed = false;
  const active = workspaces.find((w) => w.id === activeId);
  const next = projects.map((p) => {
    const tabs = projectTabs(p, workspaces);
    const selected = active && p.bindings.some((b) => matchesBinding(b, active)) ? active : undefined;
    const lastWorkspaceId = selected?.id ?? p.lastWorkspaceId;
    const lastTab = selected?.activeTabId ? tabKey(selected, selected.activeTabId) : p.lastTab;
    if (
      lastTab === p.lastTab &&
      lastWorkspaceId === p.lastWorkspaceId &&
      tabs.length === p.order.length &&
      tabs.every((t, i) => t.id === p.order[i])
    )
      return p;
    changed = true;
    return { ...p, order: tabs.map((t) => t.id), lastTab, lastWorkspaceId };
  });
  return changed ? next : projects;
}

export function adjacentTab(p: Project, old: Workspace[], next: Workspace[], previous: Workspace) {
  if (!previous.activeTabId) return;
  const id = tabKey(previous, previous.activeTabId);
  const remaining = new Map(projectTabs(p, next).map((t) => [t.id, t]));
  if (remaining.has(id)) return;
  const entries = projectTabs(p, old);
  const index = entries.findIndex((t) => t.id === id);
  const neighbor = [...entries.slice(index + 1), ...entries.slice(0, index).reverse()].find((t) =>
    remaining.has(t.id),
  );
  return neighbor && remaining.get(neighbor.id);
}
