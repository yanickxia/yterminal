import { useEffect, useMemo, useState } from "react";
import { useWorkspaceStore } from "../stores/workspace-store";
import {
  useProjectStore,
  useProjectUI,
  selectProject,
  selectUnassigned,
} from "../stores/project-store";
import { hostOf, projectFor, groupWorkspaces } from "../lib/projects";
import { projectHost, useProjectHosts } from "../lib/project-hosts";
import { workspacesAgentStatus } from "../lib/workspace-agents";
import { tabsNeedingAttention } from "../lib/attention";
import { useAttentionStore } from "../stores/attention-store";
import { useAgentPtyStore } from "../stores/agent-pty-store";
import { usePaneRuntimeStore } from "../stores/pane-runtime-store";
import type { Workspace } from "../lib/types";

export function ProjectList({ rail }: { rail?: boolean }) {
  const waiting = useAttentionStore((s) => s.waiting);
  const observations = useAgentPtyStore((s) => s.observations);
  const statuses = usePaneRuntimeStore((s) => s.statuses);
  const workspaces = useWorkspaceStore((s) => s.workspaces);
  const active = useWorkspaceStore((s) => s.activeWorkspace());
  const emptyId = useWorkspaceStore((s) => s.emptyProject?.id);
  const projects = useProjectStore((s) => s.projects);
  const show = useProjectUI((s) => s.show);
  const hosts = useProjectHosts();
  const selected = emptyId ? projects.find((p) => p.id === emptyId) : projectFor(projects, active);
  const groups = useMemo(() => groupWorkspaces(projects, workspaces), [projects, workspaces]);
  const loose = groups.get(undefined) ?? [];
  const [expanded, setExpanded] = useState(!selected);
  useEffect(() => {
    if (!selected) setExpanded(true);
  }, [selected?.id, active?.id]);

  function dot(group: Workspace[]) {
    if (tabsNeedingAttention(group, waiting).length) {
      return (
        <span
          className={rail ? "rail-attention-dot" : "ws-attention-dot"}
          aria-label="Waiting for you"
        />
      );
    }
    const agents = workspacesAgentStatus(group, observations, { statuses });
    const state = ["attention", "waiting", "executing", "unknown"].find((s) =>
      group.some((w) => agents.get(w.id)?.state === s),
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
        const members = groups.get(p.id) ?? [];
        const summary =
          [...new Set(members.map(hostOf))]
            .map((id) => {
              const h = projectHost(hosts, id);
              return h.name + (h.status === "online" ? "" : " (offline)");
            })
            .join(" · ") || "No tabs yet";
        const settings = () => show({ type: "settings", projectId: p.id });
        const status = dot(members);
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
          Unassigned{" "}
          <span className="ws-host-count">{loose.reduce((n, w) => n + w.tabs.length, 0)}</span>
        </button>
      )}
      {(rail || expanded) &&
        loose.map((w) => {
          const h = projectHost(hosts, hostOf(w));
          const isActive = !selected && w.id === active?.id;
          return (
            <div className={rail ? "" : "project-item" + (isActive ? " active" : "")} key={w.id}>
              <button
                className={rail ? "rail-item" + (isActive ? " active" : "") : "project-open"}
                title={w.name + " · " + h.name}
                onClick={() => selectUnassigned(w)}
              >
                {rail ? (
                  w.icon || w.name[0]?.toUpperCase()
                ) : (
                  <span>
                    <strong>{w.name}</strong>
                    <small>
                      {h.name} · {w.tabs.length} {w.tabs.length === 1 ? "tab" : "tabs"}
                      {h.status !== "online" && " · Offline"}
                    </small>
                  </span>
                )}
                {dot([w])}
              </button>
            </div>
          );
        })}
    </>
  );
}
