import { workspaceNavigationCopy } from "../lib/workspace-navigation-copy";
import { useLayoutStore } from "../stores/layout-store";
import { useGitStore } from "../stores/git-store";
import { hostOf, type TabEntry } from "../lib/projects";
import { projectHost, useProjectHosts } from "../lib/project-hosts";
import { findLeaf } from "../lib/pane-tree";
import { useWorkspaceStore } from "../stores/workspace-store";
import { useAgentPtyStore } from "../stores/agent-pty-store";
import { usePaneRuntimeView } from "../stores/pane-runtime-store";
import {
  workspaceAgentSummary,
  type AgentKind,
  type AgentRunState,
} from "../lib/workspace-agents";
import { navigateToPane } from "../lib/pane-navigation";
import { detectIsMac } from "../lib/link-modifier";

// Platform detected once at module load (same canonical source as App.tsx and
// the link modifier), so the overview-button tooltip shows the right chord.
const isMac = detectIsMac();

/** Short display label per agent kind. */
const KIND_LABEL: Record<AgentKind, string> = {
  claude: "Claude",
  codex: "Codex",
  opencode: "opencode",
};

/** Human words for each run-state, used in chip tooltips. */
const STATE_WORD: Record<AgentRunState, string> = {
  executing: "working",
  waiting: "waiting for input",
  unknown: "status unknown",
  attention: "waiting for you",
};

export function WorkspaceStatusBar({ entries, onOpenOverview }: { entries: TabEntry[]; onOpenOverview: () => void }) {
  const activeWorkspaceId = useWorkspaceStore((s) => s.activeWorkspaceId);
  const workspaces = useWorkspaceStore((s) => s.workspaces);
  const observations = useAgentPtyStore((s) => s.observations);
  const runtime = usePaneRuntimeView();

  const workspace = workspaces.find((w) => w.id === activeWorkspaceId);
  const projectView = useLayoutStore((s) => s.projectView);
  const summary = workspaceAgentSummary(
    projectView && workspace ? { ...workspace, tabs: entries.map((entry) => entry.tab) } : workspace,
    observations,
    runtime,
  );
  const hosts = useProjectHosts();
  const git = useGitStore();
  if (!workspace || (!projectView && summary.total === 0)) return null;
  const host = projectHost(hosts, hostOf(workspace));
  const tab = workspace.tabs.find((t) => t.id === workspace.activeTabId);
  const cwd = tab && (tab.file?.path ?? findLeaf(tab.root, tab.activePaneId)?.cwd ?? tab.cwd);
  const branch =
    host.status === "online" &&
    git.workspaceId === workspace.id &&
    !git.loading &&
    git.cwd === cwd &&
    git.status.branch;

  function jumpTo(tabId: string, paneId: string) {
    const owner = entries.find(({ tab }) => tab.id === tabId && findLeaf(tab.root, paneId));
    if (owner) navigateToPane(owner.workspace.id, tabId, paneId);
  }

  return (
    <div className="ws-statusbar" role="status" aria-live="polite">
      {projectView && (
        <>
          <span className={`remote-status ${host.status}`} />
          <span>
            {host.name}
            {host.status !== "online" && " · Offline"}
          </span>
          <span className="project-workspace" title={workspace.name}>{workspace.name}</span>
          {cwd && (
            <span className="project-path" title={cwd}>
              <bdi dir="ltr">{cwd}</bdi>
            </span>
          )}
          {branch && (
            <span>
              ⑂ {branch}
              {git.status.files.length > 0 && "*"}
            </span>
          )}
        </>
      )}
      {summary.total > 0 && (
        <>
          <span className="ws-statusbar-summary">
            <span className="ws-statusbar-title">Agents</span>
            <span className="ws-statusbar-count">{summary.total}</span>
            {summary.attention + summary.waiting > 0 && (
              <span className="ws-statusbar-attention">
                {summary.attention + summary.waiting} waiting
              </span>
            )}
          </span>
          <button
            type="button"
            className="ws-statusbar-overview"
            title={`${workspaceNavigationCopy().openAgentOverview} (${isMac ? "⌘O" : "Ctrl+Shift+O"})`}
            onClick={onOpenOverview}
          >
            ⤢
          </button>
          <div className="ws-statusbar-chips">
            {summary.entries.map((e) => (
              <button
                key={e.paneId}
                type="button"
                className={"ws-agent-chip " + e.state}
                title={`${e.agentName ? `${e.agentName} · ` : ""}${KIND_LABEL[e.kind]} in ${e.tabName} — ${
                  STATE_WORD[e.state]
                } (${e.command})`}
                onClick={() => jumpTo(e.tabId, e.paneId)}
              >
                <span className={"ws-agent-dot " + e.state} aria-hidden="true" />
                <span className="ws-agent-kind">{KIND_LABEL[e.kind]}</span>
                {e.tabIcon && <span className="ws-agent-icon">{e.tabIcon}</span>}
                <span className="ws-agent-tab">{e.agentName ?? e.tabName}</span>
              </button>
            ))}
          </div>
        </>
      )}
    </div>
  );
}
