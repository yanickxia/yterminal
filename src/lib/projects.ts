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
  // The ordered keys are the membership list. A directory preference never grants membership.
  order: string[];
  lastTab?: string;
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

export function tabKey(w: Workspace, tabId: string) {
  return JSON.stringify([hostOf(w), w.id, tabId]);
}

export function projectFor(projects: Project[], w?: Workspace, tabId = w?.activeTabId) {
  if (!w || !tabId) return;
  const id = tabKey(w, tabId);
  return projects.find((p) => p.order.includes(id));
}

export function workspaceTabs(workspace: Workspace): TabEntry[] {
  return workspace.tabs.map((tab) => ({ workspace, tab, id: tabKey(workspace, tab.id) }));
}

export function projectTabs(p: Project, workspaces: Workspace[]): TabEntry[] {
  const entries = new Map(workspaces.flatMap(workspaceTabs).map((entry) => [entry.id, entry]));
  const tabs: TabEntry[] = [];
  for (const key of p.order) {
    const entry = entries.get(key);
    if (entry) tabs.push(entry);
  }
  return tabs.sort((a, b) => Number(!!b.tab.pinned) - Number(!!a.tab.pinned));
}

// Sidebar badges must use only the tabs visible in that group. These filtered
// workspaces are for display and navigation only, never for agent operations.
export function groupWorkspaces(projects: Project[], workspaces: Workspace[]) {
  const membership = new Map<string, string>();
  for (const p of projects) for (const key of p.order) membership.set(key, p.id);
  const groups = new Map<string | undefined, Workspace[]>();
  for (const w of workspaces) {
    const byProject = new Map<string | undefined, Tab[]>();
    if (!w.tabs.length) byProject.set(undefined, []);
    for (const tab of w.tabs) {
      const id = membership.get(tabKey(w, tab.id));
      const tabs = byProject.get(id) ?? [];
      tabs.push(tab);
      byProject.set(id, tabs);
    }
    for (const [id, tabs] of byProject) {
      const members = groups.get(id) ?? [];
      const activeTabId = tabs.find((t) => t.id === w.activeTabId)?.id ?? tabs[0]?.id ?? null;
      members.push({ ...w, tabs, activeTabId });
      groups.set(id, members);
    }
  }
  return groups;
}

export function unassignedWorkspaces(projects: Project[], workspaces: Workspace[]) {
  return groupWorkspaces(projects, workspaces).get(undefined) ?? [];
}

export function visibleTabEntries(
  projects: Project[],
  workspaces: Workspace[],
  w: Workspace,
  projectView: boolean,
) {
  if (!projectView) return workspaceTabs(w);
  const p = projectFor(projects, w);
  if (p) return projectTabs(p, workspaces);
  const assigned = new Set(projects.flatMap((p) => p.order));
  return workspaceTabs(w).filter((entry) => !assigned.has(entry.id));
}

export function projectTarget(p: Project, workspaces: Workspace[]) {
  const tabs = projectTabs(p, workspaces);
  return tabs.find((entry) => entry.id === p.lastTab) ?? tabs[0];
}

// v1 already persisted the composite keys in display order. A stale order can
// briefly outlive an unlink, so only keep keys from still-linked workspaces.
export function migrateProjects(projects: Project[], workspaces: Workspace[]): Project[] {
  return projects.map(({ id, name, bindings, order, lastTab }) => {
    const keys = new Set(order.filter((key) => bindings.some((b) => belongsTo(key, b))));
    for (const w of workspaces) {
      if (bindings.some((b) => matchesBinding(b, w))) {
        for (const tab of w.tabs) keys.add(tabKey(w, tab.id));
      }
    }
    return { id, name, bindings, order: [...keys], lastTab };
  });
}

function belongsTo(key: string, b: ProjectBinding) {
  try {
    const parts: unknown = JSON.parse(key);
    return Array.isArray(parts) && parts[0] === b.hostId && parts[1] === b.workspaceId;
  } catch {
    return false;
  }
}

export function withoutWorkspace(p: Project, binding: ProjectBinding) {
  return {
    ...p,
    bindings: p.bindings.filter(
      (b) => b.hostId !== binding.hostId || b.workspaceId !== binding.workspaceId,
    ),
    order: p.order.filter((key) => !belongsTo(key, binding)),
  };
}

export function reconcileProjects(
  projects: Project[],
  before: Workspace[],
  workspaces: Workspace[],
  key: string | undefined,
) {
  // A host may not have loaded yet. Only prune tabs we actually saw disappear.
  const removed = new Set<string>();
  if (before !== workspaces) {
    const next = new Map(workspaces.map((w) => [w.id, w]));
    for (const w of before) {
      const current = next.get(w.id);
      if (current?.tabs === w.tabs) continue;
      const ids = new Set(
        current && hostOf(current) === hostOf(w) ? current.tabs.map((t) => t.id) : [],
      );
      for (const tab of w.tabs) if (!ids.has(tab.id)) removed.add(tabKey(w, tab.id));
    }
  }
  let changed = false;
  const next = projects.map((p) => {
    const previous = p.lastTab && removed.has(p.lastTab) ? undefined : p.lastTab;
    const lastTab = key && p.order.includes(key) ? key : previous;
    const order = removed.size ? p.order.filter((id) => !removed.has(id)) : p.order;
    if (lastTab === p.lastTab && order.length === p.order.length) return p;
    changed = true;
    return { ...p, order, lastTab };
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
