import { lazy, Suspense, useCallback, useEffect, useState } from "react";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { useWorkspaceStore, ensureSeedWorkspace } from "./stores/workspace-store";
import { useSettingsStore } from "./stores/settings-store";
import { usePaneRuntimeStore } from "./stores/pane-runtime-store";
import { ProjectDialog } from "./components/ProjectDialog";
import { observeProjects, selectProject, useProjectStore, useProjectUI } from "./stores/project-store";
import { projectFor, projectTabs, workspaceTabs } from "./lib/projects";
import { mutateTab } from "./lib/project-actions";
import { WorkspaceSidebar } from "./components/WorkspaceSidebar";
import { TabBar } from "./components/TabBar";
import { PaneRenderer } from "./components/PaneRenderer";
import { SearchBox } from "./components/SearchBox";
import { disposeSession, initShell, addTabInheritingCwd, setOnCommandSettled, pruneSessionsToWorkspaceProjection } from "./lib/terminal-manager";
import { applyAppearance, startAppearanceSync } from "./lib/terminal-appearance";
import { collectLeafIds, findLeaf } from "./lib/pane-tree";
import { pruneScrollback, preloadScrollbacks } from "./lib/scrollback";
import { loadConfigFromDisk, startConfigAutoSave } from "./lib/config";
import { registerSystemFonts } from "./lib/themes";
import { detectSystemFonts } from "./lib/system-fonts";
import { scheduleAutoCheck } from "./lib/updater-auto-check";
import { useUpdaterStore } from "./stores/updater-store";
import { WorkspaceStatusBar } from "./components/WorkspaceStatusBar";
import { AppDivider } from "./components/AppDivider";
import { useViewerStore } from "./stores/viewer-store";
import { useAiStore } from "./stores/ai-store";
import { useGitStore } from "./stores/git-store";
import { useHostStore } from "./stores/host-store";
import { useLayoutStore } from "./stores/layout-store";
import { clearAttention } from "./stores/attention-store";
import { logger, installGlobalErrorLogging, setVerbose } from "./lib/logger";
import { matchAppShortcut } from "./lib/app-shortcut";
import { detectIsMac } from "./lib/link-modifier";
import {
  configureWorkspaceProjection,
  startWorkspaceSync,
} from "./lib/workspace-sync";
import { startConfiguredRemoteHosts } from "./lib/remote-host-manager";
import { isWeb } from "./lib/platform";

// Platform detected once at module load (same source as the link modifier).
// Drives the shortcut modifier split: Cmd on macOS, Ctrl+Shift elsewhere.
const isMac = detectIsMac();
const compactTitlebar = isMac && isTauri();

// Panels that are closed most of the time load on first use, keeping
// highlight.js/markdown and the settings UI out of the startup bundle.
const FileViewer = lazy(() =>
  import("./components/FileViewer").then((m) => ({ default: m.FileViewer }))
);
const AiSidebar = lazy(() =>
  import("./components/AiSidebar").then((m) => ({ default: m.AiSidebar }))
);
const GitSidebar = lazy(() =>
  import("./components/GitSidebar").then((m) => ({ default: m.GitSidebar }))
);
const WorkspacePalette = lazy(() =>
  import("./components/WorkspacePalette").then((m) => ({ default: m.WorkspacePalette }))
);
const AgentOverview = lazy(() =>
  import("./components/AgentOverview").then((m) => ({ default: m.AgentOverview }))
);
const UpdateDialog = lazy(() =>
  import("./components/UpdateDialog").then((m) => ({ default: m.UpdateDialog }))
);

/** Drop runtime titles/statuses of panes that left the projection. */
function retainLivePaneRuntime(): void {
  const live = new Set<string>();
  for (const workspace of useWorkspaceStore.getState().workspaces) {
    for (const tab of workspace.tabs) {
      for (const id of collectLeafIds(tab.root)) live.add(id);
    }
  }
  usePaneRuntimeStore.getState().retain(live);
}

export default function App() {
  // Only the active workspace drives this component. The projection keeps
  // unchanged workspaces' identity, so updates elsewhere do not re-render the
  // terminal area; handlers read anything else from the store on demand.
  const ws = useWorkspaceStore((s) =>
    s.workspaces.find((w) => w.id === s.activeWorkspaceId)
  );
  const addWorkspace = useWorkspaceStore((s) => s.addWorkspace);
  const closePane = useWorkspaceStore((s) => s.closePane);
  const setActivePane = useWorkspaceStore((s) => s.setActivePane);
  const resizeSplit = useWorkspaceStore((s) => s.resizeSplit);

  // gate the UI until the real login shell is resolved, so the first pane
  // doesn't spawn against a fallback shell before $SHELL is known.
  const [ready, setReady] = useState(false);
  const [startupError, setStartupError] = useState<string | null>(null);
  // when set, the in-terminal search box is open for this pane id
  const [searchPaneId, setSearchPaneId] = useState<string | null>(null);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [overviewOpen, setOverviewOpen] = useState(false);
  const [updateDialogOpen, setUpdateDialogOpen] = useState(false);
  const aiOpen = useAiStore((s) => !isWeb && s.open);
  const aiWidth = useLayoutStore((s) => s.aiWidth);
  const setAiWidth = useLayoutStore((s) => s.setAiWidth);
  const gitOpen = useGitStore((s) => s.open);
  const gitWidth = useLayoutStore((s) => s.gitWidth);
  const setGitWidth = useLayoutStore((s) => s.setGitWidth);
  const sidebarWidth = useLayoutStore((s) => s.sidebarWidth);
  const setSidebarWidth = useLayoutStore((s) => s.setSidebarWidth);
  const sidebarCollapsed = useLayoutStore((s) => s.sidebarCollapsed);
  const projectView = useLayoutStore((s) => s.projectView);
  const projects = useProjectStore((s) => s.projects);
  const emptyId = useWorkspaceStore((s) => s.emptyProject?.id);
  const emptyProject = projectView && emptyId ? projects.find((p) => p.id === emptyId) : undefined;
  const openFirstTab = useCallback(() => {
    if (emptyId) useProjectUI.getState().show({ type: "link", projectId: emptyId });
  }, [emptyId]);

  useEffect(observeProjects, []);

  useEffect(() => {
    let cancelled = false;
    const stopSync: Array<() => void> = [];
    (async () => {
      installGlobalErrorLogging();
      // The persisted user setting is the source of truth for verbosity (the
      // backend's flag resets to its default each launch). Push it both ways.
      const wantVerbose = useSettingsStore.getState().debugVerbose;
      setVerbose(wantVerbose);
      try {
        if (!isWeb) await invoke("set_log_verbose", { verbose: wantVerbose });
      } catch {
        /* non-Tauri — ignore */
      }
      logger.info("app", "startup begin");
      await initShell();
      if (cancelled) return;
      // load appearance from the on-disk JSON config (synced/hand-editable);
      // falls back to localStorage-persisted settings if the file is absent.
      // A saved system-font id that isn't catalogued yet is preserved as-is
      // (config.ts keeps any non-empty string), so we can defer font detection
      // to after the UI is up.
      await loadConfigFromDisk();
      if (cancelled) return;
      // Prime the in-memory scrollback cache from SQLite BEFORE any pane mounts,
      // so loadScrollback (which the React lifecycle calls synchronously) sees
      // the saved data. Also handles the one-time localStorage migration.
      if (!isWeb) await preloadScrollbacks();
      if (cancelled) return;
      if (!isWeb) ensureSeedWorkspace();
      configureWorkspaceProjection({
        replaceHost: (hostId, documents) => {
          useWorkspaceStore.getState().applyAgentSnapshot(hostId, documents);
          pruneSessionsToWorkspaceProjection();
          retainLivePaneRuntime();
        },
        upsert: (hostId, document) => {
          useWorkspaceStore.getState().applyAgentWorkspace(hostId, document);
          pruneSessionsToWorkspaceProjection();
        },
        remove: (hostId, workspaceId) => {
          useWorkspaceStore.getState().removeAgentWorkspace(hostId, workspaceId);
          pruneSessionsToWorkspaceProjection();
          retainLivePaneRuntime();
        },
        runtime: (changes) => usePaneRuntimeStore.getState().apply(changes),
      });
      await startWorkspaceSync(useWorkspaceStore.getState().workspaces);
      if (cancelled) return;
      // Load every face before the first terminal opens. Otherwise open() can
      // measure fallback metrics and WebGL can bake fallback glyphs on macOS.
      await applyAppearance();
      if (cancelled) return;
      stopSync.push(startAppearanceSync(), startConfigAutoSave());
      // drop scrollback snapshots whose panes no longer exist in the store
      const live = new Set<string>();
      for (const w of useWorkspaceStore.getState().workspaces) {
        for (const t of w.tabs) for (const id of collectLeafIds(t.root)) live.add(id);
      }
      pruneScrollback(live);
      setReady(true);
      logger.info("app", "startup ready");
      startConfiguredRemoteHosts();
      if (isWeb) return;
      scheduleAutoCheck();

      // probe installed monospace fonts in the background — the native call is
      // cached to disk on the Rust side so subsequent launches are ~instant,
      // but the very first one can take 1-2s. Off the critical path: the
      // Settings picker reads getAllFonts() on open, which sees the updated
      // list once this resolves.
      detectSystemFonts().then((fonts) => {
        if (!cancelled) registerSystemFonts(fonts);
      });
    })().catch((error) => {
      if (cancelled) return;
      const message = String(error);
      logger.error("app", `startup failed: ${message}`);
      setStartupError(message);
    });
    return () => {
      cancelled = true;
      for (const stop of stopSync) stop();
    };
  }, []);

  // Suppress the WKWebView native context menu (Cut/Copy/Paste/Spelling/…)
  // globally. macOS treats Ctrl+click — and sometimes Ctrl-modified keys on
  // editable text — as a secondary click, which would otherwise pop the
  // system menu on top of the terminal. Our own right-click menus (TabBar,
  // WorkspaceSidebar) handle onContextMenu themselves, so blocking the
  // default here doesn't break them.
  useEffect(() => {
    const block = (e: MouseEvent) => e.preventDefault();
    window.addEventListener("contextmenu", block);
    return () => window.removeEventListener("contextmenu", block);
  }, []);

  // re-read the config file whenever the window regains focus, so syncing the
  // file in (git pull / Dropbox / hand edit) updates the running app live. Also
  // refresh the git sidebar — the working tree may have changed in another app.
  useEffect(() => {
    if (!ready) return;
    async function reload() {
      // Appearance follows through startAppearanceSync when the file
      // actually changed a setting.
      await loadConfigFromDisk();
      void useGitStore.getState().refresh();
    }
    window.addEventListener("focus", reload);
    return () => window.removeEventListener("focus", reload);
  }, [ready]);

  // Auto-refresh the git sidebar after every command: the shell emits OSC 7 on
  // each prompt, which terminal-manager debounces into this callback. The store
  // skips refreshes when both the Git panel and project status bar are hidden.
  useEffect(() => {
    setOnCommandSettled(() => {
      void useGitStore.getState().refresh();
    });
    return () => setOnCommandSettled(null);
  }, []);

  // Foreground only the decisions that need the user: a manually discovered
  // update, and the install/restart prompt after any background download.
  useEffect(() => {
    return useUpdaterStore.subscribe((s, prev) => {
      if (
        s.state === "available" &&
        prev.state !== "available" &&
        !s.backgroundDownload
      ) {
        setUpdateDialogOpen(true);
      }
      if (s.state === "ready" && prev.state !== "ready") {
        setUpdateDialogOpen(true);
      }
    });
  }, []);

  const activeTab = ws?.tabs.find((t) => t.id === ws.activeTabId);
  const activeHostStatus = useHostStore((s) =>
    ws?.hostId && ws.hostId !== "local" ? s.runtime[ws.hostId]?.status ?? "offline" : "online"
  );
  const activeCwd = projectView && activeTab && findLeaf(activeTab.root, activeTab.activePaneId)?.cwd;
  const project = projectView ? projectFor(projects, ws) : undefined;
  const members = useWorkspaceStore((s) => project ? s.workspaces : null);
  const visibleTabs = project && members ? projectTabs(project, members) : ws ? workspaceTabs(ws) : [];

  // keyboard shortcuts: split / close pane
  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      // All bindings classified in one pure place. macOS uses Cmd(+Shift for
      // sub-variants); Linux/Windows use Ctrl+Shift(+Alt for sub-variants) —
      // bare Ctrl+letter is deliberately NOT matched so terminal control chars
      // (Ctrl+W delete-word, Ctrl+T, …) still reach the shell. See app-shortcut.ts.
      if (useProjectUI.getState().dialog) return;
      const sc = matchAppShortcut(e, isMac);
      if (!sc) return;
      // `consume` marks the shortcut as handled: preventDefault stops the
      // OS/webview default, and stopPropagation is what makes these bindings
      // work at all — the listener is registered in the CAPTURE phase (below)
      // so it runs on `window` before the focused xterm textarea, and halting
      // propagation here keeps xterm from also acting on the keystroke.
      const consume = () => {
        e.preventDefault();
        e.stopPropagation();
      };
      const store = useWorkspaceStore.getState();
      const { workspaces, activeWorkspaceId } = store;
      const ws = workspaces.find((w) => w.id === activeWorkspaceId);
      const { projectView } = useLayoutStore.getState();
      const { projects } = useProjectStore.getState();
      const emptyProject = store.emptyProject;
      switch (sc.action) {
        case "palette":
          consume();
          setOverviewOpen(false);
          setPaletteOpen((open) => !open);
          return;
        case "overview":
          consume();
          setPaletteOpen(false);
          setOverviewOpen((open) => !open);
          return;
        case "aiSidebar":
          if (isWeb) return;
          consume();
          useAiStore.getState().toggleOpen();
          return;
        case "newWorkspace":
          consume();
          if (projectView) useProjectUI.getState().show({ type: "create" });
          else store.addWorkspace();
          return;
        case "newTab":
          consume();
          if (ws) void addTabInheritingCwd(ws.id);
          else if (emptyProject) useProjectUI.getState().show({ type: "link", projectId: emptyProject.id });
          return;
        case "switchWorkspace": {
          // Projects precede unassigned workspaces in the project sidebar.
          if (projectView) {
            const p = projects[sc.n - 1];
            const loose = workspaces.filter((w) => !projectFor(projects, w))[sc.n - 1 - projects.length];
            if (p || loose) consume();
            if (p) selectProject(p);
            else if (loose) store.setActiveWorkspace(loose.id);
            return;
          }
          const target = workspaces[sc.n - 1];
          if (target) {
            consume();
            store.setActiveWorkspace(target.id);
          }
          return;
        }
        case "switchTab": {
          // A project tab can belong to another workspace.
          if (!ws) return;
          const active = projectView ? projectFor(projects, ws) : undefined;
          const target = (active ? projectTabs(active, workspaces) : workspaceTabs(ws))[sc.n - 1];
          if (target) {
            consume();
            store.setActiveTab(target.workspace.id, target.tab.id);
          }
          return;
        }
      }
      // Remaining actions need an active tab.
      if (emptyProject) {
        consume();
        return;
      }
      if (!ws || !ws.activeTabId) return;
      const curTab = ws.tabs.find((t) => t.id === ws.activeTabId);
      if (projectView && curTab && (sc.action === "closeCascade" || sc.action === "closePane" || sc.action === "split")) {
        consume();
        mutateTab(ws, () => {
          if (sc.action === "split") {
            if (!curTab.file) store.splitActivePane(ws.id, curTab.id, sc.column ? "column" : "row");
          } else if (curTab.file) {
            useViewerStore.getState().drop(curTab.id);
            store.removeTab(ws.id, curTab.id);
          } else {
            disposeSession(curTab.activePaneId);
            store.closePane(ws.id, curTab.id, curTab.activePaneId);
          }
        });
        return;
      }
      // File-viewer tabs have no shell: split/search don't apply, and close
      // skips session disposal (just forgets the cached content).
      if (curTab?.file) {
        if (sc.action === "closeCascade" || sc.action === "closePane") {
          consume();
          useViewerStore.getState().drop(curTab.id);
          if (ws.tabs.length > 1 || workspaces.length > 1) {
            store.removeTab(ws.id, ws.activeTabId);
          }
        }
        return;
      }
      switch (sc.action) {
        case "split":
          consume();
          store.splitActivePane(ws.id, ws.activeTabId, sc.column ? "column" : "row");
          return;
        case "search": {
          // open in-terminal search for the focused pane
          consume();
          if (curTab) setSearchPaneId(curTab.activePaneId);
          return;
        }
        case "closePane": {
          // close the focused pane
          consume();
          if (curTab) {
            disposeSession(curTab.activePaneId);
            store.closePane(ws.id, ws.activeTabId, curTab.activePaneId);
          }
          return;
        }
        case "closeCascade": {
          // cascade close — pane → tab → workspace.
          consume();
          if (!curTab) return;
          const leafIds = collectLeafIds(curTab.root);
          if (leafIds.length > 1) {
            disposeSession(curTab.activePaneId);
            store.closePane(ws.id, ws.activeTabId, curTab.activePaneId);
          } else if (ws.tabs.length > 1) {
            for (const id of leafIds) disposeSession(id);
            store.removeTab(ws.id, ws.activeTabId);
          } else if (workspaces.length > 1) {
            for (const t of ws.tabs)
              for (const id of collectLeafIds(t.root)) disposeSession(id);
            store.removeWorkspace(ws.id);
          }
          return;
        }
      }
    }
    // Capture phase (true): run on `window` before the focused xterm textarea.
    // Only Cmd (mac) / Ctrl+Shift(+Alt) (Linux/Win) chords are consumed; every
    // other key — including bare Ctrl+letter control chars — passes through to
    // the terminal untouched. See matchAppShortcut.
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, []);

  // Whenever the active tab changes (switch via click / Cmd+K / new tab), its
  // focused pane is now on screen, so acknowledge any pending attention on it.
  useEffect(() => {
    if (activeTab?.activePaneId) clearAttention(activeTab.activePaneId);
  }, [activeTab?.id, activeTab?.activePaneId]);

  // Recompute git status when the active tab (or its focused pane) changes, and
  // when the git sidebar is opened — the panel tracks the active tab's cwd. The
  // project status bar also follows the active pane while the panel is closed.
  useEffect(() => {
    if (ready) void useGitStore.getState().refresh();
  }, [ready, activeTab?.id, activeTab?.activePaneId, gitOpen, projectView, activeCwd, activeHostStatus]);

  // Stable callbacks passed into PaneRenderer / PaneTerminal. Fresh identities
  // would defeat their memoization. Terminals refit themselves through a
  // ResizeObserver whenever splits, sidebars or dividers change their size.
  const wsId = ws?.id;
  const tabId = activeTab?.id;
  const onFocusPane = useCallback(
    (paneId: string) => {
      if (!wsId || !tabId) return;
      // focusing a pane acknowledges any pending attention flag on it
      clearAttention(paneId);
      setActivePane(wsId, tabId, paneId);
    },
    [wsId, tabId, setActivePane]
  );
  const onExitPane = useCallback(
    (paneId: string) => {
      if (!wsId || !tabId) return;
      // shell exited -> tear down its session and close the pane
      disposeSession(paneId);
      closePane(wsId, tabId, paneId);
    },
    [wsId, tabId, closePane]
  );
  const onResizePane = useCallback(
    (splitId: string, sizes: number[]) => {
      if (!wsId || !tabId) return;
      resizeSplit(wsId, tabId, splitId, sizes);
    },
    [wsId, tabId, resizeSplit]
  );

  return (
    <div className={`app${compactTitlebar ? " compact-titlebar" : ""}${sidebarCollapsed ? " sidebar-collapsed" : ""}`}>
      <ProjectDialog />
      <WorkspaceSidebar onOpenPalette={() => setPaletteOpen(true)} />
      {!sidebarCollapsed && (
        <AppDivider
          side="left"
          onDrag={(dx) => setSidebarWidth(sidebarWidth + dx)}
        />
      )}
      <div className="main">
        {compactTitlebar && (!ready || (!ws && !emptyProject)) && (
          <div className="titlebar-drag" data-tauri-drag-region="" aria-hidden="true" />
        )}
        {!ready ? (
          <div className="empty">
            {startupError ? `Agent startup failed: ${startupError}` : "Starting…"}
          </div>
        ) : emptyProject ? (
          <>
            <div className="tabbar">
              <button className="icon-btn tab-add" title="Open first tab" onClick={openFirstTab}>+</button>
              <div className="tabbar-spacer" data-tauri-drag-region="" aria-hidden="true" />
            </div>
            <div className="empty project-empty">
              <h2>{emptyProject.name}</h2>
              <p>Choose a host and working directory for your first tab.</p>
              <button className="settings-action-btn" onClick={openFirstTab}>
                Open first tab <kbd>{isMac ? "⌘T" : "Ctrl+Shift+T"}</kbd>
              </button>
            </div>
          </>
        ) : ws ? (
          <>
            <TabBar workspace={ws} entries={visibleTabs} project={project} />
            <div className="terminal-area">
              {activeTab ? (
                activeTab.file ? (
                  <Suspense fallback={null}>
                    <FileViewer
                      tabId={activeTab.id}
                      file={activeTab.file}
                      workspaceId={ws.id}
                    />
                  </Suspense>
                ) : (
                  <PaneRenderer
                    node={activeTab.root}
                    activePaneId={activeTab.activePaneId}
                    onFocusPane={onFocusPane}
                    onExitPane={onExitPane}
                    onResize={onResizePane}
                  />
                )
              ) : (
                <div className="empty">No tab. Press + to open a shell.</div>
              )}
              {searchPaneId &&
                activeTab &&
                collectLeafIds(activeTab.root).includes(searchPaneId) && (
                  <SearchBox
                    key={searchPaneId}
                    paneId={searchPaneId}
                    onClose={() => setSearchPaneId(null)}
                  />
                )}
            </div>
            <WorkspaceStatusBar onOpenOverview={() => setOverviewOpen(true)} />
          </>
        ) : (
          <div className="empty">
            {projectView ? (
              <button type="button" className="settings-action-btn" onClick={() => useProjectUI.getState().show({ type: "create" })}>
                Open a project
              </button>
            ) : isWeb ? (
              <button type="button" className="settings-action-btn" onClick={() => addWorkspace()}>
                New workspace
              </button>
            ) : "No workspace."}
          </div>
        )}
      </div>
      {gitOpen && (
        <AppDivider
          side="right"
          onDrag={(dx) => setGitWidth(gitWidth - dx)}
        />
      )}
      <Suspense fallback={null}>
        {gitOpen && <GitSidebar />}
      </Suspense>
      {aiOpen && (
        <AppDivider
          side="right"
          onDrag={(dx) => setAiWidth(aiWidth - dx)}
        />
      )}
      <Suspense fallback={null}>
        {aiOpen && <AiSidebar />}
        {paletteOpen && (
          <WorkspacePalette
            onClose={() => setPaletteOpen(false)}
            onOpenOverview={() => setOverviewOpen(true)}
          />
        )}
        {overviewOpen && <AgentOverview onClose={() => setOverviewOpen(false)} />}
        {updateDialogOpen && (
          <UpdateDialog
            open={updateDialogOpen}
            onClose={() => setUpdateDialogOpen(false)}
          />
        )}
      </Suspense>
    </div>
  );
}
