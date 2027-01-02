import { create } from "zustand";
import { persist } from "zustand/middleware";
import {
  adjacentTab,
  matchesBinding,
  migrateProjects,
  projectFor,
  projectTarget,
  reconcileProjects,
  tabKey,
  unassignedWorkspaces,
  withoutWorkspace,
  type Project,
  type ProjectBinding,
} from "../lib/projects";
import type { Workspace } from "../lib/types";
import { uid } from "../lib/uid";
import { useLayoutStore } from "./layout-store";
import { useWorkspaceStore } from "./workspace-store";

interface ProjectState {
  projects: Project[];
  createEmpty: (name: string) => void;
  assign: (
    projectId: string | undefined,
    name: string,
    binding: ProjectBinding,
    tabId: string,
  ) => void;
  edit: (id: string, patch: Partial<Pick<Project, "name" | "bindings">>) => void;
  reorder: (id: string, keys: string[]) => void;
  unassign: (id: string, key: string) => void;
  unlink: (id: string, binding: ProjectBinding) => void;
  remove: (id: string) => void;
}

function newProject(name: string): Project {
  if (!name.trim()) throw new Error("Enter a project name.");
  return { id: uid("project"), name: name.trim(), bindings: [], order: [] };
}

function withoutTab(p: Project, key: string) {
  return p.order.includes(key) ? { ...p, order: p.order.filter((id) => id !== key) } : p;
}

export const useProjectStore = create<ProjectState>()(
  persist(
    (set) => ({
      projects: [],
      createEmpty: (name) => {
        const project = newProject(name);
        set(({ projects }) => ({ projects: [...projects, project] }));
        selectProject(project);
      },
      assign: (id, name, binding, tabId) =>
        set(({ projects }) => {
          const w = useWorkspaceStore.getState().workspaces.find((w) => matchesBinding(binding, w));
          if (!w?.tabs.some((t) => t.id === tabId)) throw new Error("Tab no longer available.");
          const target = id ? projects.find((p) => p.id === id) : newProject(name);
          if (!target) throw new Error("Project no longer available.");
          const key = tabKey(w, tabId);
          const all = id ? projects : [...projects, target];
          return {
            projects: all.map((p) => {
              if (p !== target) return withoutTab(p, key);
              const known = p.bindings.some((b) => matchesBinding(b, w));
              return {
                ...p,
                bindings: known ? p.bindings : [...p.bindings, binding],
                order: p.order.includes(key) ? p.order : [...p.order, key],
                lastTab: key,
              };
            }),
          };
        }),
      edit: (id, patch) =>
        set(({ projects }) => ({
          projects: projects.map((p) => (p.id === id ? { ...p, ...patch } : p)),
        })),
      reorder: (id, keys) =>
        set(({ projects }) => ({
          projects: projects.map((p) => {
            if (p.id !== id) return p;
            const visible = new Set(keys);
            if (visible.size !== keys.length) return p;
            const sorted = keys.filter((key) => p.order.includes(key));
            let index = 0;
            return {
              ...p,
              order: p.order.map((key) => (visible.has(key) ? sorted[index++] : key)),
            };
          }),
        })),
      unassign: (id, key) =>
        set(({ projects }) => ({
          projects: projects.map((p) => (p.id === id ? withoutTab(p, key) : p)),
        })),
      unlink: (id, binding) =>
        set(({ projects }) => ({
          projects: projects.map((p) => (p.id === id ? withoutWorkspace(p, binding) : p)),
        })),
      remove: (id) => {
        const ws = useWorkspaceStore.getState();
        if (ws.emptyProject?.id === id) ws.setEmptyProject(null);
        set(({ projects }) => ({ projects: projects.filter((p) => p.id !== id) }));
      },
    }),
    {
      name: "yterminal.projects",
      version: 2,
      migrate: (state) => ({
        projects: migrateProjects(
          (state as ProjectState).projects,
          useWorkspaceStore.getState().workspaces,
        ),
      }),
    },
  ),
);

export type ProjectDialog =
  | { type: "create" }
  | { type: "assign"; workspaceId: string; tabId: string }
  | { type: "link"; projectId: string; hostId?: string }
  | { type: "settings"; projectId: string }
  | { type: "control"; workspaceId: string }
  | { type: "error"; message: string; projectId?: string };

export const useProjectUI = create<{
  dialog?: ProjectDialog;
  show: (dialog?: ProjectDialog) => void;
}>((set) => ({ show: (dialog) => set({ dialog }) }));

export function selectProject(p: Project) {
  const store = useWorkspaceStore.getState();
  const target = projectTarget(p, store.workspaces);
  if (target) store.setActiveTab(target.workspace.id, target.tab.id);
  else store.setEmptyProject(p.id);
}

export function selectUnassigned(w: Workspace) {
  const store = useWorkspaceStore.getState();
  if (w.activeTabId) store.setActiveTab(w.id, w.activeTabId);
  else store.setActiveWorkspace(w.id);
}

export function observeProjects() {
  function restoreWorkspace() {
    const ws = useWorkspaceStore.getState();
    if (!ws.emptyProject) return;
    const p = useProjectStore.getState().projects.find((p) => p.id === ws.emptyProject?.id);
    if (!useLayoutStore.getState().projectView || !p) ws.setEmptyProject(null);
    else if (projectTarget(p, ws.workspaces)) selectProject(p);
  }
  restoreWorkspace();
  const stopLayout = useLayoutStore.subscribe((state, before) => {
    if (before.projectView && !state.projectView) restoreWorkspace();
  });
  const stopWorkspaces = useWorkspaceStore.subscribe((state, before) => {
    const { projects } = useProjectStore.getState();
    if (!projects.length) return;
    const active = before.workspaces.find((w) => w.id === before.activeWorkspaceId);
    const current = state.workspaces.find((w) => w.id === before.activeWorkspaceId);
    const closed =
      useLayoutStore.getState().projectView &&
      active?.activeTabId &&
      !current?.tabs.some((t) => t.id === active.activeTabId);
    const p = closed ? projectFor(projects, active) : undefined;
    const neighbor = p && active && adjacentTab(p, before.workspaces, state.workspaces, active);
    // The workspace's default fallback may be a sibling belonging to another project.
    const selected = state.activeWorkspace();
    const key = closed
      ? neighbor?.id
      : selected?.activeTabId
        ? tabKey(selected, selected.activeTabId)
        : undefined;
    const next = reconcileProjects(projects, before.workspaces, state.workspaces, key);
    if (next !== projects) useProjectStore.setState({ projects: next });
    if (state.emptyProject) {
      restoreWorkspace();
    } else if (closed && active) {
      if (p) {
        if (neighbor) state.setActiveTab(neighbor.workspace.id, neighbor.tab.id);
        else state.setEmptyProject(p.id);
      } else if (current && projectFor(next, current)) {
        const [loose] = unassignedWorkspaces(next, [current]);
        if (loose) selectUnassigned(loose);
      }
    }
  });
  return () => {
    stopLayout();
    stopWorkspaces();
  };
}
