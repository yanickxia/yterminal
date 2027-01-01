import { useEffect, useState } from "react";
import { useWorkspaceStore } from "../stores/workspace-store";
import { useProjectStore, useProjectUI, selectProject } from "../stores/project-store";
import { hostOf, matchesBinding, projectFor, projectMembers } from "../lib/projects";
import { projectHost, useProjectHosts } from "../lib/project-hosts";
import type { WorkspaceAgentStatus } from "../lib/workspace-agents";

interface Props {
  rail?: boolean;
  attention: Map<string, number>;
  agents: Map<string, WorkspaceAgentStatus>;
}

export function ProjectList({ rail, attention, agents }: Props) {
  const workspaces = useWorkspaceStore((s) => s.workspaces);
  const active = useWorkspaceStore((s) => s.activeWorkspace());
  const emptyId = useWorkspaceStore((s) => s.emptyProject?.id);
  const setActive = useWorkspaceStore((s) => s.setActiveWorkspace);
  const projects = useProjectStore((s) => s.projects);
  const show = useProjectUI((s) => s.show);
  const hosts = useProjectHosts();
  const selected = emptyId ? projects.find((p) => p.id === emptyId) : projectFor(projects, active);
  const loose = workspaces.filter((w) => !projectFor(projects, w));
  const [expanded, setExpanded] = useState(!selected);
  useEffect(() => {
    if (!selected) setExpanded(true);
  }, [selected?.id, active?.id]);

  function dot(ids: string[]) {
    if (ids.some((id) => attention.has(id))) {
      return (
        <span
          className={rail ? "rail-attention-dot" : "ws-attention-dot"}
          aria-label="Waiting for you"
        />
      );
    }
    const state = ["attention", "waiting", "executing", "unknown"].find((s) =>
      ids.some((id) => agents.get(id)?.state === s),
    );
    return (
      state && (
        <span
          className={(rail ? "rail-agent-dot " : "ws-agent-status-dot ") + state}
          aria-label={state}
        />
      )
    );
  }

  return (
    <>
      {projects.map((p) => {
        const members = projectMembers(p, workspaces);
        const summary =
          p.bindings
            .map((b) => {
              const h = projectHost(hosts, b.hostId);
              const missing = !members.some((w) => matchesBinding(b, w));
              return h.name + (h.status !== "online" ? " (offline)" : missing ? " (missing)" : "");
            })
            .join(" · ") || "No tabs yet";
        const settings = () => show({ type: "settings", projectId: p.id });
        const status = dot(members.map((w) => w.id));
        const active = selected === p;
        if (rail)
          return (
            <button
              key={p.id}
              className={"rail-item" + (active ? " active" : "")}
              title={p.name + " · " + summary}
              onClick={() => selectProject(p)}
              onContextMenu={(e) => {
                e.preventDefault();
                settings();
              }}
            >
              {p.name[0]?.toUpperCase()}
              {status}
            </button>
          );
        return (
          <div
            className={"project-item" + (active ? " active" : "")}
            key={p.id}
            onContextMenu={(e) => {
              e.preventDefault();
              settings();
            }}
          >
            <button
              className="project-open"
              title={p.name + " · " + summary}
              aria-current={active}
              onClick={() => selectProject(p)}
            >
              <svg
                width="16"
                height="16"
                viewBox="0 0 20 20"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.5"
                aria-hidden="true"
              >
                <path d="M2 6V4a1 1 0 0 1 1-1h5l2 2h7a1 1 0 0 1 1 1v9a1 1 0 0 1-1 1H3a1 1 0 0 1-1-1V6Z" />
              </svg>
              <span>
                <strong>{p.name}</strong>
                <small>{summary}</small>
              </span>
              {status}
            </button>
            <button
              className="icon-btn project-more"
              aria-label={"Settings for " + p.name}
              title="Project settings"
              onClick={settings}
            >
              <span>{members.reduce((n, w) => n + w.tabs.length, 0)}</span>
              <span>•••</span>
            </button>
          </div>
        );
      })}
      {!projects.length && !rail && (
        <button className="project-start" onClick={() => show({ type: "create" })}>
          ＋ New project
        </button>
      )}
      {loose.length > 0 && !rail && (
        <button
          className="ws-host-toggle project-unassigned"
          aria-expanded={expanded}
          onClick={() => setExpanded(!expanded)}
        >
          <svg className="ws-host-chevron" viewBox="0 0 12 12" aria-hidden="true">
            <path d="m4 2 4 4-4 4" />
          </svg>
          Unassigned <span className="ws-host-count">{loose.length}</span>
        </button>
      )}
      {(rail || expanded) &&
        loose.map((w) => {
          const h = projectHost(hosts, hostOf(w));
          const assign = () => show({ type: "assign", workspaceId: w.id });
          return (
            <div
              className={rail ? "" : "project-item" + (w === active ? " active" : "")}
              key={w.id}
              onContextMenu={(e) => {
                e.preventDefault();
                assign();
              }}
            >
              <button
                className={rail ? "rail-item" + (w === active ? " active" : "") : "project-open"}
                title={w.name + " · " + h.name}
                onClick={() => setActive(w.id)}
              >
                {rail ? (
                  w.icon || w.name[0]?.toUpperCase()
                ) : (
                  <span>
                    <strong>{w.name}</strong>
                    <small>
                      {h.name}
                      {h.status !== "online" && " · Offline"}
                    </small>
                  </span>
                )}
                {dot([w.id])}
              </button>
              {!rail && (
                <button className="icon-btn" title="Add workspace to project" onClick={assign}>
                  ＋
                </button>
              )}
            </div>
          );
        })}
    </>
  );
}
