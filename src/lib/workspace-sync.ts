import {
  HostRequestError,
  HostTransport,
  localHost,
  resetLocalHost,
  type HostConnectOptions,
} from "./host-transport";
import { logger } from "./logger";
import { isWeb } from "./platform";
import {
  toWorkspaceDocument,
  type WorkspaceDocument,
  type WorkspaceOperation,
} from "./workspace-protocol";
import type { PaneTree, Workspace } from "./types";
import type { PaneRuntimeChange } from "../stores/pane-runtime-store";

interface ProjectionSink {
  replaceHost(hostId: string, workspaces: WorkspaceDocument[]): void;
  upsert(hostId: string, workspace: WorkspaceDocument): void;
  remove(hostId: string, workspaceId: string): void;
  /** Live pane titles/statuses; applied immediately, never deferred. */
  runtime(changes: PaneRuntimeChange[]): void;
}

/** Attempts for an operation whose base revision keeps losing a race. */
const MAX_OPERATION_ATTEMPTS = 4;

let sink: ProjectionSink | undefined;
const LOCAL_HOST_ID = "local";
const hosts = new Map<string, HostTransport>();
const deviceHosts = new Map<string, string>();
const hostTransportListeners = new Map<
  string,
  Set<(transport: HostTransport | undefined) => void>
>();
const owners = new Map<string, string>();
let startPromise: Promise<void> | undefined;
const revisions = new Map<string, number>();
const documents = new Map<string, WorkspaceDocument>();
const queues = new Map<string, Promise<void>>();
// Agent-side updates (OSC cwd, process observations) may arrive while a local
// structural operation is still optimistic. Remember the newest document,
// but do not project its pre-operation tree until that workspace queue drains.
// Runtime titles/statuses bypass this: they never change the tree.
const deferredProjectionHosts = new Map<string, string>();
let localReconnectTimer: ReturnType<typeof setTimeout> | undefined;
let localReconnectAttempt = 0;

export function configureWorkspaceProjection(next: ProjectionSink): void {
  sink = next;
}

export function startWorkspaceSync(initial: Workspace[]): Promise<void> {
  if (startPromise) return startPromise;
  // Seed ownership for cached remote documents before SSH reconnects. This
  // keeps offline file/Git/process operations from ever falling back to the
  // local machine merely because the remote transport is not online yet.
  for (const workspace of initial) {
    const hostId = workspace.hostId ?? LOCAL_HOST_ID;
    owners.set(workspace.id, hostId);
    documents.set(revisionKey(hostId, workspace.id), toWorkspaceDocument(workspace));
  }
  startPromise = (async () => {
    const host = await localHost();
    hosts.set(LOCAL_HOST_ID, host);
    deviceHosts.set(host.hello.deviceId, LOCAL_HOST_ID);
    publishHostTransport(LOCAL_HOST_ID, host);
    subscribeHost(LOCAL_HOST_ID, host);
    const localInitial = initial.filter(
      (workspace) => (workspace.hostId ?? LOCAL_HOST_ID) === LOCAL_HOST_ID
    );
    // The browser cache is a projection. Re-importing it could restore
    // workspaces that another client already deleted.
    const response = await host.request(isWeb ? { method: "list_workspaces" } : {
      method: "import_workspaces",
      params: { workspaces: localInitial.map(toWorkspaceDocument) },
    });
    if (response.kind !== "workspaces") {
      throw new Error(`unexpected workspace import response: ${response.kind}`);
    }
    for (const workspace of response.data.workspaces) {
      remember(LOCAL_HOST_ID, workspace);
    }
    sink?.replaceHost(LOCAL_HOST_ID, response.data.workspaces);
    if (!isWeb) {
      try {
        localStorage.setItem("yterminal-workspaces.agent-migrated", "1");
      } catch {
        /* localStorage unavailable; the agent database is still authoritative */
      }
    }
    logger.info(
      "workspace",
      `agent authority ready workspaces=${response.data.workspaces.length}`
    );
  })().catch((error) => {
    startPromise = undefined;
    logger.error("workspace", `agent sync failed: ${String(error)}`);
    throw error;
  });
  return startPromise;
}

export function queueCreateWorkspace(workspace: Workspace): Promise<void> | undefined {
  // Startup migration imports the complete local snapshot after seeding; any
  // mutation before start is already represented in that snapshot.
  if (!startPromise) return;
  const hostId = workspace.hostId ?? LOCAL_HOST_ID;
  // Claim ownership SYNCHRONOUSLY, before the async create round-trips. The
  // new workspace's first pane constructs its AgentPty the moment the tab
  // renders (same tick) and immediately resolves its transport via
  // `transportForWorkspace` → `owners.get(id)`. If ownership were only set
  // inside the enqueued callback below (next tick), that lookup would miss and
  // fall back to LOCAL — binding a remote pane to the local daemon, so its
  // first take-control hit the wrong agent (`workspace_not_found`) until a
  // restart rebuilt the session with ownership already in place.
  owners.set(workspace.id, hostId);
  return enqueue(workspace.id, async () => {
    try {
      const connection = await requireHost(hostId);
      const response = await connection.request({
        method: "create_workspace",
        params: { workspace: toWorkspaceDocument(workspace) },
      });
      if (response.kind !== "workspace") {
        throw new Error(`unexpected create response: ${response.kind}`);
      }
      if (remember(hostId, response.data.workspace)) {
        projectOrDefer(hostId, response.data.workspace);
      }
    } catch (error) {
      owners.delete(workspace.id);
      sink?.remove(hostId, workspace.id);
      throw error;
    }
  });
}

export function queueWorkspaceOperation(
  workspaceId: string,
  operation: WorkspaceOperation,
  expectedHostId?: string
): Promise<void> | undefined {
  if (!startPromise) return;
  return enqueue(workspaceId, async () => {
    if (expectedHostId && owners.get(workspaceId) !== expectedHostId) {
      throw new Error("Workspace no longer belongs to the selected host.");
    }
    const hostId = owners.get(workspaceId) ?? LOCAL_HOST_ID;
    let refresh = !revisions.has(revisionKey(hostId, workspaceId));
    for (let attempt = 1; ; attempt++) {
      try {
        const connection = await requireHost(hostId);
        const revision = refresh
          ? await refreshWorkspace(hostId, connection, workspaceId)
          : revisions.get(revisionKey(hostId, workspaceId))!;
        const leaseEpoch = await connection.ensureControl(
          workspaceId,
          !expectedHostId && hostId === LOCAL_HOST_ID
        );
        const response = await connection.request({
          method: "apply_workspace_op",
          params: {
            workspace_id: workspaceId,
            base_revision: revision,
            lease_epoch: leaseEpoch,
            operation,
          },
        });
        acceptWorkspaceResponse(hostId, response);
        return;
      } catch (error) {
        const conflict =
          error instanceof HostRequestError &&
          error.code === "workspace_revision_conflict";
        if (!conflict || attempt >= MAX_OPERATION_ATTEMPTS) {
          rollbackWorkspace(hostId, workspaceId);
          throw error;
        }
        // Another client's edit won the race. Refresh the authoritative
        // document and retry, backing off so a busy remote link settles.
        refresh = true;
        await new Promise((resolve) => setTimeout(resolve, 50 * attempt));
      }
    }
  });
}

export function queueDeleteWorkspace(workspaceId: string): void {
  if (!startPromise) return;
  enqueue(workspaceId, async () => {
    const hostId = owners.get(workspaceId) ?? LOCAL_HOST_ID;
    try {
      const connection = await requireHost(hostId);
      const leaseEpoch = await connection.ensureControl(
        workspaceId,
        hostId === LOCAL_HOST_ID
      );
      await connection.request({
        method: "delete_workspace",
        params: { workspace_id: workspaceId, lease_epoch: leaseEpoch },
      });
      revisions.delete(revisionKey(hostId, workspaceId));
      documents.delete(revisionKey(hostId, workspaceId));
      owners.delete(workspaceId);
      sink?.remove(hostId, workspaceId);
    } catch (error) {
      rollbackWorkspace(hostId, workspaceId);
      throw error;
    }
  });
}

function enqueue(workspaceId: string, task: () => Promise<void>): Promise<void> {
  // Callers awaiting a confirmed project mutation need the original error.
  // The shared queue still drains after a failed optimistic operation.
  const previous = queues.get(workspaceId) ?? Promise.resolve();
  const result = previous.then(task);
  const next = result.catch((error) => {
    logger.error(
      "workspace",
      `agent mutation failed workspace=${workspaceId}: ${String(error)}`
    );
  });
  queues.set(workspaceId, next);
  void next.finally(() => {
    if (queues.get(workspaceId) !== next) return;
    queues.delete(workspaceId);
    const hostId = deferredProjectionHosts.get(workspaceId);
    if (!hostId) return;
    deferredProjectionHosts.delete(workspaceId);
    const document = documents.get(revisionKey(hostId, workspaceId));
    if (document) sink?.upsert(hostId, document);
  });
  return result;
}

export async function requireHost(hostId: string): Promise<HostTransport> {
  if (startPromise) await startPromise;
  const host = hosts.get(hostId);
  if (!host) throw new Error(`host is not connected: ${hostId}`);
  return host;
}

async function refreshWorkspace(
  hostId: string,
  connection: HostTransport,
  workspaceId: string
): Promise<number> {
  const response = await connection.request({
    method: "get_workspace",
    params: { workspace_id: workspaceId },
  });
  if (response.kind !== "workspace") {
    throw new Error(`unexpected get response: ${response.kind}`);
  }
  if (remember(hostId, response.data.workspace)) {
    projectOrDefer(hostId, response.data.workspace);
  }
  return response.data.workspace.revision;
}

function acceptWorkspaceResponse(
  hostId: string,
  response: Awaited<ReturnType<HostTransport["request"]>>
): void {
  if (response.kind !== "workspace") {
    throw new Error(`unexpected mutation response: ${response.kind}`);
  }
  if (!remember(hostId, response.data.workspace)) return;
  // The response for an earlier operation can arrive while later optimistic
  // operations are already queued. Projecting that intermediate document
  // would temporarily delete the optimistic additions. In particular,
  // new-tab cwd inheritance queues update_cwd followed by add_tab: the cwd
  // response removed the new tab, and the final add_tab response then kept the
  // old tab active. Keep the newest authoritative document in `documents` and
  // project it only after the whole per-workspace queue drains.
  projectOrDefer(hostId, response.data.workspace);
}

export async function connectRemoteWorkspaceHost(
  hostId: string,
  name: string,
  sshTarget: string,
  options?: Pick<HostConnectOptions, "localForwards" | "installAgent" | "onInstallProgress">
): Promise<HostTransport> {
  const existing = hosts.get(hostId);
  if (existing) return existing;
  const connection = await HostTransport.connect({
    kind: "ssh",
    name,
    sshTarget,
    ...options,
  });
  const duplicateHost = deviceHosts.get(connection.hello.deviceId);
  if (duplicateHost && duplicateHost !== hostId) {
    await connection.disconnect();
    throw new Error(
      `This device is already connected as ${duplicateHost} (device ${connection.hello.deviceId}).`
    );
  }
  hosts.set(hostId, connection);
  deviceHosts.set(connection.hello.deviceId, hostId);
  publishHostTransport(hostId, connection);
  subscribeHost(hostId, connection);
  try {
    const response = await connection.request({ method: "list_workspaces" });
    if (response.kind !== "workspaces") {
      throw new Error(`unexpected remote workspace response: ${response.kind}`);
    }
    for (const workspace of response.data.workspaces) remember(hostId, workspace);
    sink?.replaceHost(hostId, response.data.workspaces);
    return connection;
  } catch (error) {
    hosts.delete(hostId);
    if (deviceHosts.get(connection.hello.deviceId) === hostId) {
      deviceHosts.delete(connection.hello.deviceId);
    }
    publishHostTransport(hostId, undefined);
    await connection.disconnect().catch(() => {});
    throw error;
  }
}

export async function disconnectRemoteWorkspaceHost(hostId: string): Promise<void> {
  const connection = hosts.get(hostId);
  if (!connection || hostId === LOCAL_HOST_ID) return;
  hosts.delete(hostId);
  if (deviceHosts.get(connection.hello.deviceId) === hostId) {
    deviceHosts.delete(connection.hello.deviceId);
  }
  publishHostTransport(hostId, undefined);
  await connection.disconnect();
}

export async function disconnectAllWorkspaceHosts(): Promise<void> {
  const entries = Array.from(hosts.entries());
  hosts.clear();
  deviceHosts.clear();
  for (const [hostId] of entries) publishHostTransport(hostId, undefined);
  resetLocalHost();
  await Promise.all(entries.map(([, connection]) => connection.disconnect().catch(() => {})));
}

export async function forgetRemoteWorkspaceHost(hostId: string): Promise<void> {
  await disconnectRemoteWorkspaceHost(hostId);
  const workspaceIds = Array.from(owners.entries())
    .filter(([, owner]) => owner === hostId)
    .map(([workspaceId]) => workspaceId);
  for (const workspaceId of workspaceIds) {
    deferredProjectionHosts.delete(workspaceId);
    owners.delete(workspaceId);
    revisions.delete(revisionKey(hostId, workspaceId));
    documents.delete(revisionKey(hostId, workspaceId));
    sink?.remove(hostId, workspaceId);
  }
}

export function transportForWorkspace(workspaceId: string): HostTransport | undefined {
  return hosts.get(owners.get(workspaceId) ?? LOCAL_HOST_ID);
}

export function hostIdForWorkspace(workspaceId: string): string {
  return owners.get(workspaceId) ?? LOCAL_HOST_ID;
}

export function isRemoteWorkspace(workspaceId: string): boolean {
  return hostIdForWorkspace(workspaceId) !== LOCAL_HOST_ID;
}

/** Wait until optimistic structural mutations for this workspace reach its agent. */
export async function flushWorkspaceOperations(workspaceId: string): Promise<void> {
  await (queues.get(workspaceId) ?? Promise.resolve());
}

/** Observe future connection replacements for one host profile. */
export function subscribeHostTransport(
  hostId: string,
  listener: (transport: HostTransport | undefined) => void
): () => void {
  let listeners = hostTransportListeners.get(hostId);
  if (!listeners) {
    listeners = new Set();
    hostTransportListeners.set(hostId, listeners);
  }
  listeners.add(listener);
  return () => {
    listeners?.delete(listener);
    if (listeners?.size === 0) hostTransportListeners.delete(hostId);
  };
}

function subscribeHost(hostId: string, connection: HostTransport): void {
  connection.subscribeWorkspaces((event) => {
    if (event.event === "pane_runtime_changed") {
      sink?.runtime(
        event.data.panes.map((pane) => ({
          paneId: pane.pane_id,
          title: pane.title,
          status: pane.status,
        }))
      );
      return;
    }
    if (event.event === "workspace_changed") {
      if (!remember(hostId, event.data.workspace)) return;
      if (queues.has(event.data.workspace.id)) {
        deferredProjectionHosts.set(event.data.workspace.id, hostId);
      } else {
        sink?.upsert(hostId, event.data.workspace);
      }
    } else if (event.event === "workspace_removed") {
      deferredProjectionHosts.delete(event.data.workspace_id);
      revisions.delete(revisionKey(hostId, event.data.workspace_id));
      documents.delete(revisionKey(hostId, event.data.workspace_id));
      owners.delete(event.data.workspace_id);
      sink?.remove(hostId, event.data.workspace_id);
    }
  });
  if (hostId === LOCAL_HOST_ID) {
    connection.subscribeStatus((online, message) => {
      if (online || hosts.get(LOCAL_HOST_ID) !== connection) return;
      logger.warn("workspace", `local agent disconnected: ${message ?? "closed"}`);
      hosts.delete(LOCAL_HOST_ID);
      if (deviceHosts.get(connection.hello.deviceId) === LOCAL_HOST_ID) {
        deviceHosts.delete(connection.hello.deviceId);
      }
      publishHostTransport(LOCAL_HOST_ID, undefined);
      resetLocalHost(connection);
      scheduleLocalReconnect();
    });
  }
}

function scheduleLocalReconnect(): void {
  if (localReconnectTimer) return;
  const delay = [1_000, 2_000, 5_000, 10_000, 30_000][
    Math.min(localReconnectAttempt, 4)
  ];
  localReconnectAttempt += 1;
  localReconnectTimer = setTimeout(() => {
    localReconnectTimer = undefined;
    void reconnectLocalHost();
  }, delay);
}

async function reconnectLocalHost(): Promise<void> {
  let connection: HostTransport | undefined;
  try {
    connection = await localHost();
    hosts.set(LOCAL_HOST_ID, connection);
    deviceHosts.set(connection.hello.deviceId, LOCAL_HOST_ID);
    publishHostTransport(LOCAL_HOST_ID, connection);
    subscribeHost(LOCAL_HOST_ID, connection);
    const response = await connection.request({ method: "list_workspaces" });
    if (response.kind !== "workspaces") {
      throw new Error(`unexpected local workspace response: ${response.kind}`);
    }
    for (const workspace of response.data.workspaces) {
      remember(LOCAL_HOST_ID, workspace);
    }
    sink?.replaceHost(LOCAL_HOST_ID, response.data.workspaces);
    localReconnectAttempt = 0;
    logger.info("workspace", "local agent reconnected");
  } catch (error) {
    await connection?.disconnect().catch(() => {});
    hosts.delete(LOCAL_HOST_ID);
    publishHostTransport(LOCAL_HOST_ID, undefined);
    resetLocalHost();
    logger.warn("workspace", `local agent reconnect failed: ${String(error)}`);
    scheduleLocalReconnect();
  }
}

function remember(hostId: string, workspace: WorkspaceDocument): boolean {
  const key = revisionKey(hostId, workspace.id);
  const currentRevision = revisions.get(key);
  // Request responses and daemon-side OSC updates are produced by different
  // async tasks. Their broadcasts can cross even though SQLite revisions are
  // monotonic, so never let an older document regress the projection.
  if (currentRevision !== undefined && workspace.revision < currentRevision) {
    return false;
  }
  owners.set(workspace.id, hostId);
  revisions.set(key, workspace.revision);
  documents.set(key, workspace);
  // Documents carry the owner's current runtime fields (older owners only
  // deliver them this way). Apply them now, in arrival order, even when the
  // structural projection is deferred behind optimistic operations.
  const changes: PaneRuntimeChange[] = [];
  for (const tab of workspace.tabs) collectRuntime(tab.root, changes);
  if (changes.length > 0) sink?.runtime(changes);
  return true;
}

function collectRuntime(tree: PaneTree, out: PaneRuntimeChange[]): void {
  if (tree.type === "leaf") {
    out.push({
      paneId: tree.id,
      title: tree.runtimeTitle ?? null,
      status: tree.runtimeStatus ?? null,
    });
    return;
  }
  for (const child of tree.children) collectRuntime(child, out);
}

function projectOrDefer(hostId: string, workspace: WorkspaceDocument): void {
  if (queues.has(workspace.id)) {
    deferredProjectionHosts.set(workspace.id, hostId);
    return;
  }
  sink?.upsert(hostId, workspace);
}

function rollbackWorkspace(hostId: string, workspaceId: string): void {
  const document = documents.get(revisionKey(hostId, workspaceId));
  if (document) sink?.upsert(hostId, document);
}

function revisionKey(hostId: string, workspaceId: string): string {
  return `${hostId}:${workspaceId}`;
}

function publishHostTransport(
  hostId: string,
  transport: HostTransport | undefined
): void {
  for (const listener of hostTransportListeners.get(hostId) ?? []) {
    listener(transport);
  }
}
