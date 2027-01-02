import { useEffect, useRef, useState } from "react";
import { useLayoutStore } from "../stores/layout-store";
import { useWorkspaceStore } from "../stores/workspace-store";
import {
  useProjectStore,
  useProjectUI,
  type ProjectDialog as Dialog,
} from "../stores/project-store";
import { hostOf, matchesBinding, projectFor } from "../lib/projects";
import { projectHost, useProjectHosts } from "../lib/project-hosts";
import { openProjectTab, resolveProjectCwd, uncategorizedWorkspace } from "../lib/project-actions";
import { HostRequestError } from "../lib/host-transport";
import { requireHost } from "../lib/workspace-sync";
import { takeControlOfWorkspace } from "../lib/terminal-manager";
import { reconnectRemoteHost } from "../lib/remote-host-manager";
import { useHostStore } from "../stores/host-store";

export function ProjectDialog() {
  const dialog = useProjectUI((s) => s.dialog);
  return dialog ? <Editor key={JSON.stringify(dialog)} dialog={dialog} /> : null;
}

function Editor({ dialog }: { dialog: Dialog }) {
  const ref = useRef<HTMLDialogElement>(null);
  const show = useProjectUI((s) => s.show);
  const workspaces = useWorkspaceStore((s) => s.workspaces);
  const { projects, createEmpty, assign, edit, unlink, remove } = useProjectStore();
  const hosts = useProjectHosts();
  const project =
    "projectId" in dialog ? projects.find((p) => p.id === dialog.projectId) : undefined;
  const target =
    "workspaceId" in dialog ? workspaces.find((w) => w.id === dialog.workspaceId) : undefined;
  const targetTab =
    dialog.type === "assign" ? target?.tabs.find((t) => t.id === dialog.tabId) : undefined;
  const source = targetTab && projectFor(projects, target, targetTab.id);
  const firstTab = dialog.type === "link" && !dialog.hostId;
  const [hostId, setHostId] = useState(() => {
    if (dialog.type === "create") return "";
    if (dialog.type === "link") return dialog.hostId ?? "local";
    return target ? hostOf(target) : "local";
  });
  const withoutHost = dialog.type === "create" && !hostId;
  const opening = !withoutHost && (dialog.type === "link" || dialog.type === "create");
  const host = projectHost(hosts, hostId);
  const fallback = uncategorizedWorkspace(workspaces, hostId);
  const candidates = workspaces.filter((w) => hostOf(w) === hostId && w !== fallback);
  function startingDirectory(host: string, workspaceId?: string) {
    const w = workspaceId
      ? workspaces.find((w) => w.id === workspaceId && hostOf(w) === host)
      : uncategorizedWorkspace(workspaces, host);
    const saved = w && project?.bindings.find((b) => matchesBinding(b, w));
    if (saved) return saved.rootCwd;
    return workspaceId ? (w?.tabs.find((t) => t.id === w.activeTabId)?.cwd ?? "~") : "~";
  }
  const [name, setName] = useState(project?.name ?? target?.name ?? "");
  const [existing, setExisting] = useState("");
  const [projectId, setProjectId] = useState(project?.id ?? "");
  const [cwd, setCwd] = useState(() => startingDirectory(hostId));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [confirmRemove, setConfirmRemove] = useState(false);
  const [unlinked, setUnlinked] = useState<string[]>([]);
  const [paths, setPaths] = useState<Record<string, string>>({});
  const [needsControl, setNeedsControl] = useState(false);
  const destination = existing || fallback?.id;
  useEffect(() => {
    const element = ref.current!;
    element.showModal();
    return () => element.close();
  }, []);

  async function perform(action: () => Promise<void>, close = true) {
    if (busy) return;
    setError("");
    setBusy(true);
    try {
      await action();
      if (close) show();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      if (err instanceof HostRequestError && err.code === "control_held") setNeedsControl(true);
    } finally {
      setBusy(false);
    }
  }

  function submit() {
    void perform(async () => {
      if (dialog.type === "control") return takeControlOfWorkspace(dialog.workspaceId);
      if (dialog.type === "error") return;
      if (dialog.type === "settings") {
        if (!project) return;
        if (confirmRemove) return remove(project.id);
        if (!name.trim()) throw new Error("Enter a project name.");
        const changes = project.bindings.filter(
          (b) =>
            !unlinked.includes(b.workspaceId) &&
            paths[b.workspaceId] !== undefined &&
            paths[b.workspaceId].trim() !== b.rootCwd,
        );
        for (const b of changes) {
          await resolveProjectCwd(await requireHost(b.hostId), paths[b.workspaceId]);
        }
        const latest = useProjectStore.getState().projects.find((p) => p.id === project.id);
        if (!latest) throw new Error("Project no longer available.");
        edit(project.id, {
          name: name.trim(),
          bindings: latest.bindings.map((b) =>
            changes.includes(b) ? { ...b, rootCwd: paths[b.workspaceId].trim() } : b,
          ),
        });
        for (const b of project.bindings) {
          if (unlinked.includes(b.workspaceId)) unlink(project.id, b);
        }
        return;
      }
      if (!projectId && !name.trim()) throw new Error("Enter a project name.");
      if (withoutHost) return createEmpty(name);
      if (dialog.type === "assign") {
        if (!target || !targetTab) throw new Error("Tab no longer available.");
        assign(
          projectId || undefined,
          name,
          {
            workspaceId: target.id,
            hostId,
            rootCwd: targetTab.cwd ?? "~",
          },
          targetTab.id,
        );
        useLayoutStore.getState().setProjectView(true);
        useWorkspaceStore.getState().setActiveTab(target.id, targetTab.id);
        return;
      }
      await openProjectTab({
        projectId: projectId || undefined,
        name: name.trim(),
        hostId,
        cwd,
        workspaceId: existing || undefined,
      });
    });
  }

  const titles = {
    create: "New project",
    assign: source ? "Move tab to project" : "Add tab to project",
    link: firstTab ? "Open first tab" : "Open on " + host.name,
    settings: "Project settings",
    error: "Project action failed",
    control: "Read-only workspace",
  };
  const labels = {
    create: withoutHost ? "Create project" : "Open project",
    assign: source ? "Move tab" : "Add to project",
    link: "Open tab",
    settings: confirmRemove ? "Remove project" : "Save",
    error: "OK",
    control: "Take control",
  };
  const nameField = (
    <label>
      Project name
      <input
        autoFocus
        required
        maxLength={80}
        value={name}
        placeholder="my-project"
        onChange={(e) => setName(e.target.value)}
      />
    </label>
  );
  return (
    <dialog
      ref={ref}
      className="project-dialog"
      aria-labelledby="project-dialog-title"
      onCancel={(e) => {
        e.preventDefault();
        if (!busy) show();
      }}
    >
      <form
        onSubmit={(e) => {
          e.preventDefault();
          submit();
        }}
      >
        <h2 id="project-dialog-title">{titles[dialog.type]}</h2>
        <fieldset disabled={busy}>
          {dialog.type === "error" ? (
            <>
              <p>{dialog.message}</p>
              {project && (
                <button
                  type="button"
                  onClick={() => show({ type: "settings", projectId: project.id })}
                >
                  Project settings…
                </button>
              )}
            </>
          ) : dialog.type === "control" ? (
            <p>
              Take control of {target?.name} on {host.name}? The other client will become read-only.
              Retry the action after taking control.
            </p>
          ) : dialog.type === "settings" ? (
            confirmRemove ? (
              <p>
                Remove {project?.name} from this device? All workspaces and running sessions will
                remain available in By Host.
              </p>
            ) : (
              <>
                {nameField}
                <p>
                  Set a starting directory for each workspace. Unlink removes its tabs from this
                  project and keeps the sessions running.
                </p>
                {project?.bindings.map((b) => {
                  const h = projectHost(hosts, b.hostId);
                  const pending = unlinked.includes(b.workspaceId);
                  const w = workspaces.find((item) => matchesBinding(b, item));
                  return (
                    <div key={b.workspaceId} className="project-binding">
                      <label>
                        {h.name} · {w?.name ?? "Workspace unavailable"} · {h.status}
                        {w && (
                          <input
                            value={paths[b.workspaceId] ?? b.rootCwd}
                            required
                            disabled={pending || h.status !== "online"}
                            onChange={(e) =>
                              setPaths({ ...paths, [b.workspaceId]: e.target.value })
                            }
                          />
                        )}
                      </label>
                      <button
                        type="button"
                        onClick={() =>
                          setUnlinked(
                            pending
                              ? unlinked.filter((id) => id !== b.workspaceId)
                              : [...unlinked, b.workspaceId],
                          )
                        }
                      >
                        {pending ? "Undo" : "Unlink"}
                      </button>
                    </div>
                  );
                })}
                {project && hosts.length > 0 && (
                  <label>
                    Open a new tab
                    <select
                      value=""
                      disabled={
                        !!unlinked.length || !!Object.keys(paths).length || name !== project.name
                      }
                      onChange={(e) =>
                        show({ type: "link", hostId: e.target.value, projectId: project.id })
                      }
                    >
                      <option disabled value="">
                        Select host…
                      </option>
                      {hosts.map((h) => (
                        <option key={h.id} value={h.id}>
                          {h.name} · {h.status}
                        </option>
                      ))}
                    </select>
                  </label>
                )}
                <button
                  className="project-danger"
                  type="button"
                  onClick={() => setConfirmRemove(true)}
                >
                  Remove project…
                </button>
              </>
            )
          ) : (
            <>
              {dialog.type === "assign" && (
                <label>
                  Project
                  <select value={projectId} onChange={(e) => setProjectId(e.target.value)}>
                    <option value="">New project…</option>
                    {projects
                      .filter((p) => p !== source)
                      .map((p) => (
                        <option key={p.id} value={p.id}>
                          {p.name}
                        </option>
                      ))}
                  </select>
                </label>
              )}
              {!projectId && nameField}
              {dialog.type === "create" || firstTab ? (
                <label>
                  {firstTab ? "Host" : "Host (optional)"}
                  <select
                    autoFocus={firstTab}
                    value={hostId}
                    onChange={(e) => {
                      setHostId(e.target.value);
                      setExisting("");
                      setCwd(startingDirectory(e.target.value));
                      setError("");
                      setNeedsControl(false);
                    }}
                  >
                    {!firstTab && <option value="">Choose when opening a tab</option>}
                    {hosts.map((h) => (
                      <option key={h.id} value={h.id}>
                        {h.name} · {h.status}
                      </option>
                    ))}
                  </select>
                </label>
              ) : (
                <p>
                  {targetTab
                    ? [targetTab.customName || targetTab.name, target?.name, host.name].join(" · ")
                    : [project?.name, host.name].join(" · ")}
                </p>
              )}
              {opening && (
                <label>
                  Workspace (optional)
                  <select
                    value={existing}
                    onChange={(e) => {
                      setExisting(e.target.value);
                      setCwd(startingDirectory(hostId, e.target.value));
                      setError("");
                      setNeedsControl(false);
                    }}
                  >
                    <option value="">{fallback?.name ?? "Uncategorized"}</option>
                    {candidates.map((w) => (
                      <option key={w.id} value={w.id}>
                        {w.name} · {w.tabs.length} {w.tabs.length === 1 ? "tab" : "tabs"}
                      </option>
                    ))}
                  </select>
                </label>
              )}
              {opening && existing && <p>Only the new tab will join this project.</p>}
              {opening && (
                <label>
                  Starting directory on {host.name}
                  <input
                    required
                    spellCheck={false}
                    value={cwd}
                    onChange={(e) => setCwd(e.target.value)}
                    placeholder="~/code/my-project"
                  />
                </label>
              )}
              {opening && host.status !== "online" && (
                <button
                  type="button"
                  disabled={host.status === "connecting"}
                  onClick={() =>
                    void perform(async () => {
                      await reconnectRemoteHost(host.id);
                      const state = useHostStore.getState().runtime[host.id];
                      if (state?.status !== "online")
                        throw new Error(state?.message || "Host is offline");
                    }, false)
                  }
                >
                  {host.status === "connecting" ? "Connecting…" : "Reconnect " + host.name}
                </button>
              )}
              {needsControl && destination && (
                <button
                  type="button"
                  onClick={() =>
                    void perform(async () => {
                      await takeControlOfWorkspace(destination);
                      setNeedsControl(false);
                    }, false)
                  }
                >
                  Take control
                </button>
              )}
            </>
          )}
          {error && <p role="alert">{error}</p>}
          <div className="project-buttons">
            {dialog.type !== "error" && (
              <button type="button" onClick={() => show()}>
                Cancel
              </button>
            )}
            <button
              className={confirmRemove ? "project-danger" : "project-primary"}
              type="submit"
              disabled={
                (opening && host.status !== "online") || (dialog.type === "assign" && !targetTab)
              }
            >
              {busy ? "Working…" : labels[dialog.type]}
            </button>
          </div>
        </fieldset>
      </form>
    </dialog>
  );
}
