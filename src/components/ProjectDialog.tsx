import { useEffect, useRef, useState } from "react";
import { useWorkspaceStore } from "../stores/workspace-store";
import { useProjectStore, useProjectUI, type ProjectDialog as Dialog } from "../stores/project-store";
import { hostOf, matchesBinding, projectFor, type Project } from "../lib/projects";
import { projectHost, useProjectHosts } from "../lib/project-hosts";
import { openProjectTab, resolveProjectCwd } from "../lib/project-actions";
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
  const { projects, createEmpty, link, edit, unlink, remove } = useProjectStore();
  const hosts = useProjectHosts();
  const project = "projectId" in dialog ? projects.find((p) => p.id === dialog.projectId) : undefined;
  const target =
    "workspaceId" in dialog ? workspaces.find((w) => w.id === dialog.workspaceId) : undefined;
  const firstTab = dialog.type === "link" && !dialog.hostId;
  const [hostId, setHostId] = useState(() => {
    if (dialog.type === "create") return "";
    if (dialog.type === "link") return dialog.hostId ?? "local";
    return target ? hostOf(target) : "local";
  });
  const withoutHost = dialog.type === "create" && !hostId;
  const host = projectHost(hosts, hostId);
  const [name, setName] = useState(project?.name ?? target?.name ?? "");
  const [existing, setExisting] = useState(target?.id ?? "");
  const [projectId, setProjectId] = useState(project?.id ?? "");
  const [cwd, setCwd] = useState(
    project?.bindings.find((b) => b.hostId === hostId)?.rootCwd ??
      target?.tabs.find((t) => t.id === target.activeTabId)?.cwd ??
      "~",
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [confirmRemove, setConfirmRemove] = useState(false);
  const [unlinked, setUnlinked] = useState<string[]>([]);
  const [paths, setPaths] = useState<Record<string, string>>({});
  const [needsControl, setNeedsControl] = useState(false);
  const candidates = workspaces.filter((w) => hostOf(w) === hostId && !projectFor(projects, w));
  const free = (p: Project) => !p.bindings.some((b) => b.hostId === hostId);
  const current = workspaces.find((w) => w.id === existing);
  const available = hosts.filter(
    (h) =>
      !project?.bindings.some(
        (b) => b.hostId === h.id && workspaces.some((w) => matchesBinding(b, w)),
      ),
  );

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
            !unlinked.includes(b.hostId) &&
            paths[b.hostId] !== undefined &&
            paths[b.hostId].trim() !== b.rootCwd,
        );
        for (const b of changes) {
          await resolveProjectCwd(await requireHost(b.hostId), paths[b.hostId]);
        }
        for (const b of changes) link(project.id, name, { ...b, rootCwd: paths[b.hostId].trim() });
        for (const id of unlinked) unlink(project.id, id);
        edit(project.id, { name: name.trim() });
        return;
      }
      if (!projectId && !name.trim()) throw new Error("Enter a project name.");
      if (withoutHost) return createEmpty(name);
      await openProjectTab({
        projectId: projectId || undefined,
        name: name.trim(),
        hostId,
        cwd,
        workspaceId: existing || undefined,
        linkOnly: dialog.type === "assign",
      });
    });
  }

  const titles = {
    create: "New project",
    assign: "Add workspace to project",
    link: firstTab ? "Open first tab" : "Open on " + host.name,
    settings: "Project settings",
    error: "Project action failed",
    control: "Read-only workspace",
  };
  const labels = {
    create: withoutHost ? "Create project" : "Open project",
    assign: "Add to project",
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
                  Starting directories for new tabs. Unlinking keeps the workspace and its sessions.
                </p>
                {project?.bindings.map((b) => {
                  const h = projectHost(hosts, b.hostId);
                  const pending = unlinked.includes(b.hostId);
                  const w = workspaces.find((item) => matchesBinding(b, item));
                  return (
                    <div key={b.hostId} className="project-binding">
                      <label>
                        {h.name} · {w?.name ?? "Workspace unavailable"} · {h.status}
                        {w && (
                          <input
                            value={paths[b.hostId] ?? b.rootCwd}
                            required
                            disabled={pending || h.status !== "online"}
                            onChange={(e) => setPaths({ ...paths, [b.hostId]: e.target.value })}
                          />
                        )}
                      </label>
                      <button
                        type="button"
                        onClick={() =>
                          setUnlinked(
                            pending ? unlinked.filter((id) => id !== h.id) : [...unlinked, h.id],
                          )
                        }
                      >
                        {pending ? "Undo" : "Unlink"}
                      </button>
                    </div>
                  );
                })}
                {project && available.length > 0 && (
                  <label>
                    Open on another host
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
                      {available.map((h) => (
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
                    {projects.filter(free).map((p) => (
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
                      setCwd("~");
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
                  {project?.name ?? target?.name} · {host.name}
                </p>
              )}
              {dialog.type === "link" && candidates.length > 0 && (
                <label>
                  Workspace
                  <select
                    value={existing}
                    onChange={(e) => {
                      const selected = candidates.find((w) => w.id === e.target.value);
                      setExisting(e.target.value);
                      setCwd(selected?.tabs.find((t) => t.id === selected.activeTabId)?.cwd ?? "~");
                      setNeedsControl(false);
                    }}
                  >
                    <option value="">Create a new workspace</option>
                    {candidates.map((w) => (
                      <option key={w.id} value={w.id}>
                        {w.name} · {w.tabs.length} tabs
                      </option>
                    ))}
                  </select>
                </label>
              )}
              {current && <p>All {current.tabs.length} existing tabs will join the project.</p>}
              {!withoutHost && (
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
              {!withoutHost && host.status !== "online" && (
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
              {needsControl && existing && (
                <button
                  type="button"
                  onClick={() =>
                    void perform(async () => {
                      await takeControlOfWorkspace(existing);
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
                !withoutHost && ["create", "link", "assign"].includes(dialog.type) && host.status !== "online"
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
