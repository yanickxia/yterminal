import { create } from "zustand";
import { persist } from "zustand/middleware";
import {
  adjacentTab,
  matchesBinding,
  projectFor,
  projectTarget,
  reconcileProjects,
  type Project,
  type ProjectBinding,
} from "../lib/projects";
import { uid } from "../lib/uid";
import { useLayoutStore } from "./layout-store";
import { useWorkspaceStore } from "./workspace-store";

interface ProjectState {
  projects: Project[];
  createEmpty: (name: string) => void;
  link: (projectId: string | undefined, name: string, binding: ProjectBinding) => void;
  edit: (id: string, patch: Partial<Pick<Project, "name" | "order">>) => void;
  unlink: (id: string, hostId: string) => void;
  remove: (id: string) => void;
}

export const useProjectStore = create<ProjectState>()(
  persist(
    (set) => ({
      projects: [],
      createEmpty: (name) => {
        if (!name.trim()) throw new Error("Enter a project name.");
        const project: Project = { id: uid("project"), name: name.trim(), bindings: [], order: [] };
        set(({ projects }) => ({ projects: [...projects, project] }));
        selectProject(project);
      },
      link: (id, name, binding) =>
        set(({ projects }) => {
          const { workspaces } = useWorkspaceStore.getState();
          const w = workspaces.find((w) => matchesBinding(binding, w));
          if (!w) throw new Error("Workspace no longer available.");
          const existing = projects.find((p) => p.id === id);
          const owner = projectFor(projects, w);
          if (id && !existing) throw new Error("Project no longer available.");
          if (owner && owner !== existing)
            throw new Error("Workspace already belongs to " + owner.name);
          const current = existing?.bindings.find((b) => b.hostId === binding.hostId);
          if (
            current &&
            !matchesBinding(current, w) &&
            workspaces.some((ws) => matchesBinding(current, ws))
          ) {
            throw new Error("This host is already linked. Unlink its workspace first.");
          }
          const next = existing
            ? projects.map((p) =>
                p !== existing
                  ? p
                  : {
                      ...p,
                      bindings: current
                        ? p.bindings.map((b) => (b === current ? binding : b))
                        : [...p.bindings, binding],
                    },
              )
            : [...projects, { id: uid("project"), name, bindings: [binding], order: [] }];
          return { projects: reconcileProjects(next, workspaces, null) };
        }),
      edit: (id, patch) =>
        set(({ projects }) => ({
          projects: projects.map((p) => (p.id === id ? { ...p, ...patch } : p)),
        })),
      unlink: (id, hostId) =>
        set(({ projects }) => ({
          projects: projects.map((p) =>
            p.id !== id
              ? p
              : {
                  ...p,
                  bindings: p.bindings.filter((b) => b.hostId !== hostId),
                },
          ),
        })),
      remove: (id) => {
        const ws = useWorkspaceStore.getState();
        if (ws.emptyProject?.id === id) ws.setEmptyProject(null);
        set(({ projects }) => ({ projects: projects.filter((p) => p.id !== id) }));
      },
    }),
    { name: "yterminal.projects", version: 1 },
  ),
);

export type ProjectDialog =
  | { type: "create" }
  | { type: "assign"; workspaceId: string }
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
  if (!p.bindings.length) {
    store.setEmptyProject(p.id);
    return;
  }
  const { workspace, tab } = projectTarget(p, store.workspaces);
  if (!workspace) useProjectUI.getState().show({ type: "settings", projectId: p.id });
  else if (tab) store.setActiveTab(workspace.id, tab.id);
  else store.setActiveWorkspace(workspace.id);
}

// Follow the real selection, including palette, agent jumps and daemon events.
// An offline host keeps its cached workspace; missing members keep their bindings.
export function observeProjects() {
  // The view and project list live in separate caches. Recover a stale
  // selection on startup and restore the real terminal when leaving By Project.
  function restoreWorkspace() {
    const ws = useWorkspaceStore.getState();
    if (!ws.emptyProject) return;
    const p = useProjectStore.getState().projects.find((p) => p.id === ws.emptyProject?.id);
    if (!useLayoutStore.getState().projectView || !p || p.bindings.length) ws.setEmptyProject(null);
  }
  restoreWorkspace();
  const stopLayout = useLayoutStore.subscribe((state, before) => {
    if (before.projectView && !state.projectView) restoreWorkspace();
  });
  const stopWorkspaces = useWorkspaceStore.subscribe((state, before) => {
    const { projects } = useProjectStore.getState();
    if (!projects.length) return;
    const active = before.workspaces.find((w) => w.id === before.activeWorkspaceId);
    const p = projectFor(projects, active);
    if (
      active &&
      p &&
      useLayoutStore.getState().projectView &&
      active.activeTabId &&
      !state.workspaces.find((w) => w.id === active.id)?.tabs.some((t) => t.id === active.activeTabId)
    ) {
      const neighbor = adjacentTab(p, before.workspaces, state.workspaces, active);
      if (neighbor) {
        state.setActiveTab(neighbor.workspace.id, neighbor.tab.id);
        return;
      }
    }
    const next = reconcileProjects(projects, state.workspaces, state.activeWorkspaceId);
    if (next !== projects) useProjectStore.setState({ projects: next });
  });
  return () => {
    stopLayout();
    stopWorkspaces();
  };
}
