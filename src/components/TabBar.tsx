import { useState, useRef, useEffect, type MouseEvent } from "react";
import { useLayoutStore } from "../stores/layout-store";
import { useProjectStore, useProjectUI } from "../stores/project-store";
import { projectHost, useProjectHosts } from "../lib/project-hosts";
import { hostOf, tabKey, projectFor, type Project, type TabEntry } from "../lib/projects";
import { mutateTab, projectError } from "../lib/project-actions";
import { reconnectRemoteHost } from "../lib/remote-host-manager";
import { useHostStore } from "../stores/host-store";
import { insertAtAnchor, useWorkspaceStore } from "../stores/workspace-store";
import type { Tab, Workspace } from "../lib/types";
import {
  addTabInheritingCwd,
  disposeSession,
  reapplyPaneTitle,
  unloadSession,
} from "../lib/terminal-manager";
import { collectLeafIds } from "../lib/pane-tree";
import { useViewerStore } from "../stores/viewer-store";
import { EmojiPicker } from "./EmojiPicker";
import { ContextMenu, type MenuItem } from "./ContextMenu";
import { defaultTabIcon, tabDisplayName } from "../lib/tab-title";
import { usePaneRuntimeStore } from "../stores/pane-runtime-store";
import { useSettingsStore } from "../stores/settings-store";

function currentTabName(tab: Tab): string {
  return tabDisplayName(
    tab,
    usePaneRuntimeStore.getState().titles[tab.activePaneId],
    useSettingsStore.getState().autoTabTitle
  );
}

// Its own component so a live title (an agent spinner rewrites it several
// times a second) re-renders one label instead of the whole tab strip.
function TabLabel({ tab }: { tab: Tab }) {
  const title = usePaneRuntimeStore((s) => s.titles[tab.activePaneId]);
  const autoTabTitle = useSettingsStore((s) => s.autoTabTitle);
  return <span className="tab-name">{tabDisplayName(tab, title, autoTabTitle)}</span>;
}

export function TabBar({
  workspace,
  entries,
  project,
}: {
  workspace: Workspace;
  entries: TabEntry[];
  project?: Project;
}) {
  const projectView = useLayoutStore((s) => s.projectView);
  const hosts = useProjectHosts();
  const show = useProjectUI((s) => s.show);
  const { projects, reorder, unassign } = useProjectStore();
  const [picker, setPicker] = useState<{ x: number; y: number } | null>(null);
  const activeKey = workspace.activeTabId && tabKey(workspace, workspace.activeTabId);
  const activeRef = useRef<HTMLDivElement>(null);
  const trackRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    setPicker(null);
    const track = trackRef.current;
    const active = activeRef.current;
    if (!track || !active || !projectView) return;
    const reveal = () => active.scrollIntoView({ block: "nearest", inline: "nearest" });
    reveal();
    const observer = new ResizeObserver(reveal);
    observer.observe(track);
    return () => observer.disconnect();
  }, [activeKey, projectView]);
  const setActiveTab = useWorkspaceStore((s) => s.setActiveTab);
  const removeTab = useWorkspaceStore((s) => s.removeTab);
  const renameTab = useWorkspaceStore((s) => s.renameTab);
  const clearTabCustomName = useWorkspaceStore((s) => s.clearTabCustomName);
  const setTabIcon = useWorkspaceStore((s) => s.setTabIcon);
  const splitActivePane = useWorkspaceStore((s) => s.splitActivePane);
  const reorderTab = useWorkspaceStore((s) => s.reorderTab);
  const toggleTabPin = useWorkspaceStore((s) => s.toggleTabPin);
  const closeOtherTabs = useWorkspaceStore((s) => s.closeOtherTabs);
  const closeTabsBefore = useWorkspaceStore((s) => s.closeTabsBefore);
  const closeTabsAfter = useWorkspaceStore((s) => s.closeTabsAfter);

  const [editingId, setEditingId] = useState<string | null>(null);
  const [draft, setDraft] = useState("");
  const [dragId, setDragId] = useState<string | null>(null);
  // The drop target plus which side of it the cursor is on. Encoding "anchor +
  // side" (instead of a single index) gives symmetric drop semantics: the left
  // half of any tab inserts before it, the right half after it.
  const [over, setOver] = useState<{
    id: string;
    side: "before" | "after";
  } | null>(null);
  // manual double-click detection: WebKit (macOS WKWebView) does NOT fire the
  // native `dblclick` event on `draggable` elements, so we time consecutive
  // clicks ourselves to trigger rename.
  const lastClick = useRef<{ id: string; t: number }>({ id: "", t: 0 });
  // id of the tab whose emoji picker is open (null = none), plus the screen
  // anchor (bottom-left of the trigger) so the fixed-position popover lands
  // under the icon and isn't clipped by the tab bar's horizontal scroll.
  const [iconPicker, setIconPicker] = useState<{
    id: string;
    anchor: { x: number; y: number };
  } | null>(null);
  const [ctxMenu, setCtxMenu] = useState<{
    tabId: string;
    x: number;
    y: number;
  } | null>(null);
  const menuEntry = entries.find((e) => e.id === ctxMenu?.tabId);

  function hostItems(p: Project): MenuItem[] {
    return [
      ...hosts.map((h) => {
        const online = h.status === "online";
        return {
          label: h.name + " · " + (online ? "Online" : h.status),
          detail: online ? "Choose workspace…" : "Reconnect…",
          disabled: h.status === "connecting",
          onClick: async () => {
            if (!online) {
              await reconnectRemoteHost(h.id);
              const state = useHostStore.getState().runtime[h.id];
              if (state?.status !== "online") {
                projectError(new Error(state?.message ?? "Host is offline."));
                return;
              }
            }
            show({ type: "link", projectId: p.id, hostId: h.id });
          },
        };
      }),
      { separator: true },
      { label: "Project settings…", onClick: () => show({ type: "settings", projectId: p.id }) },
    ];
  }

  function toggleIconPicker(tabId: string, e: MouseEvent) {
    e.stopPropagation();
    if (iconPicker?.id === tabId) {
      setIconPicker(null);
      return;
    }
    const r = e.currentTarget.getBoundingClientRect();
    setIconPicker({ id: tabId, anchor: { x: r.left, y: r.bottom } });
  }

  function commitRename({ workspace: owner, tab }: TabEntry) {
    const trimmed = draft.trim();
    setEditingId(null);
    mutateTab(owner, () => {
      if (trimmed) renameTab(owner.id, tab.id, trimmed);
      else {
        clearTabCustomName(owner.id, tab.id);
        if (!tab.file) reapplyPaneTitle(tab.activePaneId);
      }
    });
  }

  function beginEdit(tabId: string, name: string) {
    setEditingId(tabId);
    setDraft(name);
  }

  // single click activates the tab; a second click on the same tab within
  // 400ms enters rename mode (manual dblclick because draggable swallows it).
  function onTabClick({ id: tabId, tab, workspace: owner }: TabEntry) {
    setActiveTab(owner.id, tab.id);
    const now = Date.now();
    const prev = lastClick.current;
    if (prev.id === tabId && now - prev.t < 400) {
      beginEdit(tabId, currentTabName(tab));
      lastClick.current = { id: "", t: 0 };
    } else {
      lastClick.current = { id: tabId, t: now };
    }
  }

  function closeTab({ workspace: owner, tab }: TabEntry) {
    mutateTab(owner, () => {
      if (tab.file) useViewerStore.getState().drop(tab.id);
      else for (const paneId of collectLeafIds(tab.root)) disposeSession(paneId);
      removeTab(owner.id, tab.id);
    });
  }

  function unloadTab(tab: Tab) {
    if (tab.file) {
      useViewerStore.getState().drop(tab.id);
      return;
    }
    for (const paneId of collectLeafIds(tab.root)) unloadSession(paneId);
  }

  /** Dispose all sessions in a set of tabs (used by bulk-close menu items). */
  function disposeTabs(tabs: Tab[]) {
    for (const t of tabs) {
      if (t.file) {
        useViewerStore.getState().drop(t.id);
        continue;
      }
      for (const paneId of collectLeafIds(t.root)) disposeSession(paneId);
    }
  }

  function buildMenu(entry: TabEntry): MenuItem[] {
    const { workspace: owner, tab } = entry;
    const member = projectFor(projects, owner, tab.id);
    const isRemoteWorkspace = hostOf(owner) !== "local";
    const idx = owner.tabs.findIndex((t) => t.id === tab.id);
    const closableOthers = owner.tabs.filter((t) => t.id !== tab.id && !t.pinned);
    const closableBefore = owner.tabs.filter((t, i) => i < idx && !t.pinned);
    const closableAfter = owner.tabs.filter((t, i) => i > idx && !t.pinned);
    const items: MenuItem[] = [
      {
        label: tab.pinned ? "Unpin" : "Pin",
        onClick: () => toggleTabPin(owner.id, tab.id),
      },
      {
        label: "Rename",
        onClick: () => beginEdit(entry.id, currentTabName(tab)),
      },
      ...(isRemoteWorkspace && !tab.file
        ? [
            {
              label: "Unload From This Device",
              disabled: entry.id === activeKey,
              onClick: () => unloadTab(tab),
            },
          ]
        : []),
      // Only meaningful for a manually-renamed terminal tab: dropping customName
      // hands the name back to the shell/agent title stream (OSC 0/2), so e.g.
      // Claude can drive it again. File tabs have no title stream.
      ...(tab.customName !== undefined && !tab.file
        ? [
            {
              label: "Use Auto Name",
              onClick: () =>
                mutateTab(owner, () => {
                  clearTabCustomName(owner.id, tab.id);
                  reapplyPaneTitle(tab.activePaneId);
                }),
            },
          ]
        : []),
      { separator: true },
      {
        label: member ? "Move to Project…" : "Add to Project…",
        onClick: () => show({ type: "assign", workspaceId: owner.id, tabId: tab.id }),
      },
      ...(member ? [{
        label: "Remove from Project",
        detail: member.name,
        onClick: () => unassign(member.id, entry.id),
      }] : []),
      { separator: true },
      {
        label: "Close",
        danger: true,
        onClick: () => closeTab(entry),
      },
    ];
    if (projectView) return items;
    return [
      ...items,
      {
        label: "Close Others",
        disabled: closableOthers.length === 0,
        onClick: () => {
          disposeTabs(closableOthers);
          closeOtherTabs(owner.id, tab.id);
        },
      },
      {
        label: "Close Before",
        disabled: closableBefore.length === 0,
        onClick: () => {
          disposeTabs(closableBefore);
          closeTabsBefore(owner.id, tab.id);
        },
      },
      {
        label: "Close After",
        disabled: closableAfter.length === 0,
        onClick: () => {
          disposeTabs(closableAfter);
          closeTabsAfter(owner.id, tab.id);
        },
      },
    ];
  }

  function onDrop(targetId: string, side: "before" | "after") {
    if (dragId && dragId !== targetId) {
      if (project) {
        const order = insertAtAnchor(entries, dragId, targetId, side).map((entry) => entry.id);
        reorder(project.id, order);
      } else {
        const from = entries.find((e) => e.id === dragId);
        const to = entries.find((e) => e.id === targetId);
        if (from && to) reorderTab(workspace.id, from.tab.id, to.tab.id, side);
      }
    }
    setDragId(null);
    setOver(null);
  }

  return (
    <div className={"tabbar" + (projectView ? " project-tabs" : "")}>
      <div ref={trackRef} className="tab-track">
        {entries.map((entry) => {
          const { tab: t, id: key, workspace: owner } = entry;
          const host = projectHost(hosts, hostOf(owner));
          const isRemoteWorkspace = host.id !== "local";
          const isOver = over?.id === key && dragId && key !== dragId;
          const dragSrc = dragId ? entries.find((x) => x.id === dragId)?.tab : null;
          // Cross-segment drops (pinned vs unpinned) are rejected — see store.
          // We mirror that here so the indicator stays hidden and the dropEffect
          // shows "no entry" before the user even releases.
          const allowed = !dragSrc || Boolean(dragSrc.pinned) === Boolean(t.pinned);
          return (
            <div
              key={key}
              ref={key === activeKey ? activeRef : undefined}
              className={
                "tab" +
                (key === activeKey ? " active" : "") +
                (key === dragId ? " dragging" : "") +
                (isOver && allowed && over!.side === "before" ? " drag-over-before" : "") +
                (isOver && allowed && over!.side === "after" ? " drag-over-after" : "") +
                (t.pinned ? " pinned" : "")
              }
              draggable={editingId !== key}
              onDragStart={(e) => {
                setDragId(key);
                e.dataTransfer.effectAllowed = "move";
                // WebKit (WKWebView) silently cancels the drop event unless
                // setData was called at least once during dragstart. The actual
                // payload doesn't matter — we read state from React, not from
                // dataTransfer — but the call has to happen.
                e.dataTransfer.setData("text/plain", key);
              }}
              onDragOver={(e) => {
                if (!allowed) {
                  e.preventDefault();
                  e.dataTransfer.dropEffect = "none";
                  if (over) setOver(null);
                  return;
                }
                e.preventDefault();
                e.dataTransfer.dropEffect = "move";
                const r = e.currentTarget.getBoundingClientRect();
                const side: "before" | "after" =
                  e.clientX < r.left + r.width / 2 ? "before" : "after";
                if (over?.id !== key || over?.side !== side) {
                  setOver({ id: key, side });
                }
              }}
              onDrop={(e) => {
                e.preventDefault();
                if (!allowed || !over) {
                  setDragId(null);
                  setOver(null);
                  return;
                }
                onDrop(key, over.side);
              }}
              onDragEnd={() => {
                setDragId(null);
                setOver(null);
              }}
              onClick={() => onTabClick(entry)}
              onDoubleClick={() => beginEdit(key, currentTabName(t))}
              onContextMenu={(e) => {
                e.preventDefault();
                setCtxMenu({ tabId: key, x: e.clientX, y: e.clientY });
              }}
            >
              {editingId === key ? (
                <input
                  autoFocus
                  className="tab-rename"
                  value={draft}
                  onChange={(e) => setDraft(e.target.value)}
                  onBlur={() => commitRename(entry)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") commitRename(entry);
                    if (e.key === "Escape") setEditingId(null);
                  }}
                  onClick={(e) => e.stopPropagation()}
                />
              ) : (
                <>
                  {t.pinned && (
                    <span className="tab-pin" title="Pinned">
                      📌
                    </span>
                  )}
                  {t.icon ? (
                    <button
                      className="tab-icon"
                      title="Right-click to change icon"
                      onContextMenu={(e) => {
                        e.preventDefault();
                        e.stopPropagation();
                        toggleIconPicker(key, e);
                      }}
                    >
                      {t.icon}
                    </button>
                  ) : t.file ? (
                    <span className="tab-icon tab-icon-type" title="File">
                      {defaultTabIcon(t)}
                    </span>
                  ) : (
                    <button
                      className="tab-icon tab-icon-type"
                      title="Terminal — right-click to set icon"
                      onContextMenu={(e) => {
                        e.preventDefault();
                        e.stopPropagation();
                        toggleIconPicker(key, e);
                      }}
                    >
                      {defaultTabIcon(t)}
                    </button>
                  )}
                  <TabLabel tab={t} />
                  {projectView && (
                    <span
                      className={
                        "tab-host " +
                        (isRemoteWorkspace ? "remote" : "local") +
                        (host.status === "online" ? "" : " offline")
                      }
                      data-tint={hosts.indexOf(host) % 4}
                      title={host.name + " · " + host.status + " · " + owner.name}
                    >
                      {host.name}
                      {host.status !== "online" && " · Offline"}
                    </span>
                  )}
                  {!projectView && isRemoteWorkspace && !t.file && (
                    <button
                      className="icon-btn tab-unload"
                      title={
                        key === activeKey
                          ? "Switch away before unloading this remote tab"
                          : "Unload this remote tab from this device"
                      }
                      disabled={key === activeKey}
                      onClick={(e) => {
                        e.stopPropagation();
                        unloadTab(t);
                      }}
                    >
                      ⏏
                    </button>
                  )}
                  <button
                    className="icon-btn tab-close"
                    title="Close tab"
                    onClick={(e) => {
                      e.stopPropagation();
                      closeTab(entry);
                    }}
                  >
                    ×
                  </button>
                  {iconPicker?.id === key && (
                    <EmojiPicker
                      anchor={iconPicker.anchor}
                      onPick={(emoji) => mutateTab(owner, () => setTabIcon(owner.id, t.id, emoji))}
                      onClose={() => setIconPicker(null)}
                    />
                  )}
                </>
              )}
            </div>
          );
        })}
      </div>
      <button
        className="icon-btn tab-add"
        title={
          projectView ? "New tab on " + projectHost(hosts, hostOf(workspace)).name : "New tab (⌘T)"
        }
        onClick={() => addTabInheritingCwd(workspace.id)}
      >
        +
      </button>

      {project && (
        <button
          className="icon-btn project-picker"
          title="New tab on a host or workspace"
          aria-haspopup="true"
          aria-expanded={!!picker}
          onClick={(e) => {
            const rect = e.currentTarget.getBoundingClientRect();
            setPicker({ x: rect.left - 28, y: rect.bottom + 5 });
          }}
        >
          ⌄
        </button>
      )}
      {project && picker && (
        <ContextMenu
          items={hostItems(project)}
          x={picker.x}
          y={picker.y}
          onClose={() => setPicker(null)}
        />
      )}
      <div className="tabbar-spacer" data-tauri-drag-region="" aria-hidden="true" />

      {workspace.activeTabId && !workspace.tabs.find((t) => t.id === workspace.activeTabId)?.file && (
        <>
          <button
            className="icon-btn"
            title="Split right (Cmd/Ctrl+D)"
            onClick={() =>
              mutateTab(workspace, () => splitActivePane(workspace.id, workspace.activeTabId!, "row"))
            }
          >
            ▮▮
          </button>
          <button
            className="icon-btn"
            title="Split down (Cmd/Ctrl+Shift+D)"
            onClick={() =>
              mutateTab(workspace, () =>
                splitActivePane(workspace.id, workspace.activeTabId!, "column"),
              )
            }
          >
            ⬓
          </button>
        </>
      )}

      {ctxMenu && menuEntry && (
        <ContextMenu
          items={buildMenu(menuEntry)}
          x={ctxMenu.x}
          y={ctxMenu.y}
          onClose={() => setCtxMenu(null)}
        />
      )}
    </div>
  );
}
