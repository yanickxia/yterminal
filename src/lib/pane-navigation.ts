// Shared "jump to this pane" action for the agent list, the workspace status
// bar and the agent overview, which each used to carry their own copy.

import { useWorkspaceStore } from "../stores/workspace-store";
import { clearAttentionMany } from "../stores/attention-store";
import { collectLeafIds } from "./pane-tree";
import { focusSession, scrollSessionToBottom } from "./terminal-manager";

/**
 * Activate a pane's workspace, tab and split, acknowledge the tab's attention
 * and scroll to the newest output (the prompt an agent is blocked on). Focus
 * follows on the next frame, once the pane is attached again.
 */
export function navigateToPane(
  workspaceId: string,
  tabId: string,
  paneId: string
): void {
  const store = useWorkspaceStore.getState();
  store.setActiveWorkspace(workspaceId);
  store.setActiveTab(workspaceId, tabId);
  store.setActivePane(workspaceId, tabId, paneId);
  const tab = useWorkspaceStore
    .getState()
    .workspaces.find((w) => w.id === workspaceId)
    ?.tabs.find((t) => t.id === tabId);
  if (tab) clearAttentionMany(collectLeafIds(tab.root));
  scrollSessionToBottom(paneId);
  requestAnimationFrame(() => {
    const current = useWorkspaceStore.getState().activeWorkspace();
    const activeTab = current?.tabs.find((t) => t.id === current.activeTabId);
    if (activeTab?.activePaneId === paneId) focusSession(paneId);
  });
}
