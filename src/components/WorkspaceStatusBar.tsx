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
import { workspaceNavigationCopy } from "../lib/workspace-navigation-copy";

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

export function WorkspaceStatusBar({
  onOpenOverview,
}: {
  onOpenOverview: () => void;
}) {
  const activeWorkspaceId = useWorkspaceStore((s) => s.activeWorkspaceId);
  const workspaces = useWorkspaceStore((s) => s.workspaces);
  const observations = useAgentPtyStore((s) => s.observations);
  const runtime = usePaneRuntimeView();

  const workspace = workspaces.find((w) => w.id === activeWorkspaceId);
  const summary = workspaceAgentSummary(workspace, observations, runtime);
  if (summary.total === 0) return null;

  function jumpTo(tabId: string, paneId: string) {
    if (workspace) navigateToPane(workspace.id, tabId, paneId);
  }

  return (
    <div className="ws-statusbar" role="status" aria-live="polite">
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
    </div>
  );
}
