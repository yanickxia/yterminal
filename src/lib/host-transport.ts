import { Channel, invoke } from "@tauri-apps/api/core";
import { isWeb } from "./platform";
import { connectWebHost } from "./web-host-connection";
import { deliverBinaryEvents } from "./ui-frames";
import type { SshLocalForward } from "../stores/host-store";
import type { UpdaterNetworkOptions } from "./updater-native";
import type {
  WorkspaceDocument,
  WorkspaceOperation,
} from "./workspace-protocol";

export interface AgentHello {
  selectedProtocol: number;
  agentVersion: string;
  deviceId: string;
  hostname: string;
  os: string;
  arch: string;
  capabilities: string[];
}

export interface RemoteProcessInfo {
  pid: number;
  ppid: number;
  argv: string[];
}

export interface RemoteGitFile {
  path: string;
  status: string;
  insertions: number;
  deletions: number;
}

export interface RemoteGitStatus {
  isRepo: boolean;
  branch: string;
  root: string;
  files: RemoteGitFile[];
}

export interface RemoteSessionInfo {
  sessionId: string;
  paneId: string;
  workspaceId: string;
  state: "running" | "exited" | "lost";
  pid: number | null;
  cwd: string | null;
  cols: number;
  rows: number;
  headSeq: number;
  exitCode: number | null;
}

export type HostRequest =
  | { method: "ping" }
  | { method: "agent_status" }
  | { method: "set_draining"; params: { draining: boolean } }
  | { method: "shutdown_agent" }
  | { method: "list_workspaces" }
  | { method: "get_workspace"; params: { workspace_id: string } }
  | {
      method: "import_workspaces";
      params: { workspaces: WorkspaceDocument[] };
    }
  | {
      method: "create_workspace";
      params: { workspace: WorkspaceDocument };
    }
  | {
      method: "apply_workspace_op";
      params: {
        workspace_id: string;
        base_revision: number;
        lease_epoch: number;
        operation: WorkspaceOperation;
      };
    }
  | {
      method: "delete_workspace";
      params: { workspace_id: string; lease_epoch: number };
    }
  | { method: "get_cwd"; params: { session_id: string } }
  | { method: "home_dir" }
  | { method: "process_tree"; params: { session_id: string } }
  | {
      method: "resolve_agent_session";
      params: { kind: string; cwd: string; pid: number };
    }
  | { method: "git_status"; params: { dir: string } }
  | { method: "git_diff"; params: { dir: string; path: string } }
  | { method: "validate_directory"; params: { path: string } }
  | { method: "path_is_file"; params: { path: string } }
  | {
      method: "read_text_file";
      params: { path: string; offset: number; max_bytes: number };
    }
  | { method: "list_sessions" }
  | {
      method: "spawn_session";
      params: {
        workspace_id: string;
        pane_id: string;
        lease_epoch: number;
        file: string;
        args: string[];
        cols: number;
        rows: number;
        cwd: string | null;
        env: Record<string, string>;
      };
    }
  | {
      method: "attach_session";
      params: {
        session_id: string;
        after_seq: number | null;
        cols: number;
        rows: number;
      };
    }
  | { method: "detach_session"; params: { session_id: string } }
  | {
      method: "input";
      params: { session_id: string; lease_epoch: number; bytes: number[] };
    }
  | {
      method: "resize";
      params: {
        session_id: string;
        lease_epoch: number;
        cols: number;
        rows: number;
      };
    }
  | {
      method: "kill_session";
      params: { session_id: string; lease_epoch: number };
    }
  | {
      method: "acquire_control";
      params: { workspace_id: string; force: boolean };
    }
  | {
      method: "release_control";
      params: { workspace_id: string; lease_epoch: number };
    }
  | {
      method: "control_heartbeat";
      params: { workspace_id: string; lease_epoch: number };
    }
  | {
      method: "checkpoint_begin";
      params: {
        session_id: string;
        lease_epoch: number;
        through_seq: number;
        total_bytes: number;
      };
    }
  | {
      method: "checkpoint_chunk";
      params: { session_id: string; bytes: number[] };
    }
  | { method: "checkpoint_end"; params: { session_id: string } };

export type HostResponse =
  | { kind: "pong" }
  | { kind: "ack" }
  | {
      kind: "agent_status";
      data: {
        draining: boolean;
        running_sessions: number;
        database_bytes: number;
        journal_bytes: number;
        checkpoint_bytes: number;
        dropped_journal_chunks: number;
      };
    }
  | { kind: "workspaces"; data: { workspaces: WorkspaceDocument[] } }
  | { kind: "workspace"; data: { workspace: WorkspaceDocument } }
  | { kind: "cwd"; data: { cwd: string | null } }
  | { kind: "home_directory"; data: { path: string | null } }
  | {
      kind: "processes";
      data: {
        processes: RemoteProcessInfo[];
        agent_process?: { pid: number; instanceId: string };
      };
    }
  | { kind: "agent_session"; data: { session_id: string | null } }
  | { kind: "git_status"; data: { status: RemoteGitStatus } }
  | { kind: "text"; data: { text: string } }
  | { kind: "boolean"; data: { value: boolean } }
  | {
      kind: "file_chunk";
      data: {
        bytes: number[] | Uint8Array;
        total_bytes: number;
        eof: boolean;
      };
    }
  | {
      kind: "session_spawned";
      data: { session_id: string; pid: number | null };
    }
  | { kind: "sessions"; data: { sessions: RemoteSessionInfo[] } }
  | {
      kind: "control_acquired";
      data: { workspace_id: string; lease_epoch: number };
    };

export interface PaneRuntimeUpdate {
  pane_id: string;
  title: string | null;
  status: "working" | "idle" | "permission" | "unknown" | "background" | null;
}

export type AgentEvent =
  | {
      event: "workspace_changed";
      data: { workspace: WorkspaceDocument };
    }
  | { event: "workspace_removed"; data: { workspace_id: string } }
  | {
      event: "pane_runtime_changed";
      data: { workspace_id: string; panes: PaneRuntimeUpdate[] };
    }
  | {
      event: "replay_begin";
      data: {
        session_id: string;
        reset: boolean;
        base_seq: number;
        head_seq: number;
      };
    }
  | {
      event: "checkpoint_chunk";
      data: { session_id: string; bytes: number[] | Uint8Array };
    }
  | {
      event: "output";
      data: {
        session_id: string;
        start_seq: number;
        bytes: number[] | Uint8Array;
      };
    }
  | {
      event: "replay_end";
      data: { session_id: string; next_seq: number };
    }
  | {
      event: "size_changed";
      data: { session_id: string; cols: number; rows: number };
    }
  | {
      event: "exited";
      data: { session_id: string; exit_code: number };
    }
  | {
      event: "control_changed";
      data: {
        workspace_id: string;
        controller_client_id: string | null;
        lease_epoch: number;
      };
    }
  | { event: "warning"; data: { code: string; message: string } };

export type HostEvent =
  | { type: "agent"; payload: AgentEvent }
  | { type: "diagnostic"; payload: { message: string } }
  | { type: "disconnected"; payload: { message: string } };

type HostChannelEvent = HostEvent | { type: "install_progress"; payload: { message: string } };

export interface HostConnectOptions {
  kind: "local" | "ssh";
  name?: string;
  sshTarget?: string;
  localForwards?: readonly SshLocalForward[];
  installAgent?: UpdaterNetworkOptions;
  onInstallProgress?: (message: string) => void;
}

export class HostRequestError extends Error {
  readonly code: string;
  readonly retryable: boolean;

  constructor(code: string, message: string, retryable = false) {
    super(message);
    this.name = "HostRequestError";
    this.code = code;
    this.retryable = retryable;
  }
}

interface HostConnectionInfo {
  connectionId: string;
  hello: AgentHello;
}

export interface HostConnection {
  info: HostConnectionInfo;
  request(request: HostRequest): Promise<HostResponse>;
  notify(request: HostRequest): Promise<void>;
  /**
   * Send a binary `ui-frames` request (PTY input or a checkpoint chunk).
   * `wait` resolves with the agent's response; otherwise with null once sent.
   */
  sendBytes(frame: Uint8Array, wait: boolean): Promise<HostResponse | null>;
  disconnect(): Promise<void>;
}

async function connectDesktopHost(
  options: HostConnectOptions,
  onEvent: (event: HostEvent) => void
): Promise<HostConnection> {
  const channel = new Channel<HostChannelEvent | ArrayBuffer>();
  channel.onmessage = (event) => {
    if (event instanceof ArrayBuffer) deliverBinaryEvents(event, onEvent);
    else if (event.type === "install_progress") options.onInstallProgress?.(event.payload.message);
    else onEvent(event);
  };
  const info = await invoke<HostConnectionInfo>("host_connect", {
    options: {
      kind: options.kind,
      name: options.name ?? "yterminal",
      sshTarget: options.sshTarget ?? null,
      localForwards: options.localForwards,
      installAgent: options.installAgent,
    },
    onEvent: channel,
  });
  const connectionId = info.connectionId;
  return {
    info,
    request: (request) => invoke<HostResponse>("host_request", { connectionId, request }),
    notify: (request) => invoke<void>("host_notify", { connectionId, request }),
    sendBytes: (frame, wait) =>
      invoke<HostResponse | null>("host_send_bytes", frame, {
        headers: {
          "x-yterminal-connection": connectionId,
          "x-yterminal-mode": wait ? "request" : "notify",
        },
      }),
    disconnect: async () => {
      channel.onmessage = () => {};
      await invoke("host_disconnect", { connectionId });
    },
  };
}

type SessionListener = (event: AgentEvent) => void;
type StatusListener = (online: boolean, message?: string) => void;
type WorkspaceListener = (event: AgentEvent) => void;
type ControlListener = (leaseEpoch: number | null) => void;
const CONTROL_REQUEST_TIMEOUT_MS = 8_000;

export class HostTransport {
  readonly connectionId: string;
  readonly hello: AgentHello;
  private readonly sessionListeners = new Map<string, Set<SessionListener>>();
  private readonly statusListeners = new Set<StatusListener>();
  private readonly workspaceListeners = new Set<WorkspaceListener>();
  private readonly controlListeners = new Map<string, Set<ControlListener>>();
  private readonly leases = new Map<string, number>();
  private heartbeat: ReturnType<typeof setInterval> | undefined;
  private online = true;
  private notifyQueue: Promise<void> = Promise.resolve();

  private constructor(private readonly connection: HostConnection) {
    this.connectionId = connection.info.connectionId;
    this.hello = connection.info.hello;
    this.heartbeat = setInterval(() => {
      for (const [workspaceId, leaseEpoch] of this.leases) {
        void this.request({
          method: "control_heartbeat",
          params: { workspace_id: workspaceId, lease_epoch: leaseEpoch },
        }).catch((error) => {
          if (
            error instanceof HostRequestError &&
            [
              "stale_control_lease",
              "control_expired",
              "control_required",
            ].includes(error.code)
          ) {
            this.clearLease(workspaceId);
          }
        });
      }
    }, 5_000);
  }

  static async connect(options: HostConnectOptions): Promise<HostTransport> {
    let transport: HostTransport | undefined;
    // Preserve events delivered between handshake and construction.
    const earlyEvents: HostEvent[] = [];
    const connect = isWeb ? connectWebHost : connectDesktopHost;
    const connection = await connect(options, (event) => {
      if (transport) transport.handleEvent(event);
      else earlyEvents.push(event);
    });
    transport = new HostTransport(connection);
    for (const event of earlyEvents) transport.handleEvent(event);
    return transport;
  }

  async request(request: HostRequest): Promise<HostResponse> {
    try {
      return await this.connection.request(request);
    } catch (error) {
      throw normalizeHostError(error);
    }
  }

  async notify(request: HostRequest): Promise<void> {
    return this.enqueueNotify(() => this.connection.notify(request));
  }

  /** Fire-and-forget binary request, ordered with JSON notifications. */
  async notifyBytes(frame: Uint8Array): Promise<void> {
    return this.enqueueNotify(async () => {
      await this.connection.sendBytes(frame, false);
    });
  }

  /** Binary request whose agent response (or error) is awaited. */
  async requestBytes(frame: Uint8Array): Promise<HostResponse> {
    try {
      const response = await this.connection.sendBytes(frame, true);
      if (!response) throw new Error("missing response to a binary request");
      return response;
    } catch (error) {
      throw normalizeHostError(error);
    }
  }

  private enqueueNotify(send: () => Promise<void>): Promise<void> {
    const next = this.notifyQueue.then(send);
    this.notifyQueue = next.catch(() => {
      /* keep a failed send from poisoning later reconnect-era notifications */
    });
    return next;
  }

  async ensureControl(workspaceId: string, force = false): Promise<number> {
    const current = this.leases.get(workspaceId);
    if (current !== undefined && !force) return current;
    const response = await withTimeout(
      this.request({
        method: "acquire_control",
        params: { workspace_id: workspaceId, force },
      }),
      CONTROL_REQUEST_TIMEOUT_MS,
      `acquire control timed out for workspace ${workspaceId}`
    );
    if (response.kind !== "control_acquired") {
      throw new Error(`unexpected control response: ${response.kind}`);
    }
    this.leases.set(workspaceId, response.data.lease_epoch);
    for (const listener of this.controlListeners.get(workspaceId) ?? []) {
      listener(response.data.lease_epoch);
    }
    return response.data.lease_epoch;
  }

  /**
   * Drop a lease after an acknowledged agent request proves it is stale.
   *
   * `expectedLeaseEpoch` prevents a late response from an older resize from
   * clearing a lease that this transport acquired in the meantime. When the
   * cache is already empty we still notify subscribers: AgentPty may have
   * optimistically retained the epoch even though the transport missed (or
   * has not yet processed) the corresponding control_changed event.
   */
  invalidateControlLease(
    workspaceId: string,
    expectedLeaseEpoch: number
  ): boolean {
    const current = this.leases.get(workspaceId);
    if (current !== undefined && current !== expectedLeaseEpoch) return false;
    this.clearLease(workspaceId, true);
    return true;
  }

  subscribeSession(sessionId: string, listener: SessionListener): () => void {
    let listeners = this.sessionListeners.get(sessionId);
    if (!listeners) {
      listeners = new Set();
      this.sessionListeners.set(sessionId, listeners);
    }
    listeners.add(listener);
    return () => {
      listeners?.delete(listener);
      if (listeners?.size === 0) this.sessionListeners.delete(sessionId);
    };
  }

  subscribeStatus(listener: StatusListener): () => void {
    this.statusListeners.add(listener);
    listener(this.online);
    return () => this.statusListeners.delete(listener);
  }

  subscribeWorkspaces(listener: WorkspaceListener): () => void {
    this.workspaceListeners.add(listener);
    return () => this.workspaceListeners.delete(listener);
  }

  subscribeControl(workspaceId: string, listener: ControlListener): () => void {
    let listeners = this.controlListeners.get(workspaceId);
    if (!listeners) {
      listeners = new Set();
      this.controlListeners.set(workspaceId, listeners);
    }
    listeners.add(listener);
    const current = this.leases.get(workspaceId);
    if (current !== undefined) listener(current);
    return () => {
      listeners?.delete(listener);
      if (listeners?.size === 0) this.controlListeners.delete(workspaceId);
    };
  }

  async disconnect(): Promise<void> {
    if (this.heartbeat) clearInterval(this.heartbeat);
    this.heartbeat = undefined;
    await this.connection.disconnect();
    this.setOnline(false, "disconnected");
  }

  private handleEvent(event: HostEvent): void {
    if (event.type === "disconnected") {
      if (this.heartbeat) clearInterval(this.heartbeat);
      this.heartbeat = undefined;
      this.setOnline(false, event.payload.message);
      return;
    }
    if (event.type === "diagnostic") {
      console.warn("SSH/agent diagnostic", event.payload.message);
      return;
    }
    const body = event.payload;
    if (
      body.event === "workspace_changed" ||
      body.event === "workspace_removed" ||
      body.event === "pane_runtime_changed"
    ) {
      for (const listener of this.workspaceListeners) listener(body);
      return;
    }
    if (body.event === "control_changed") {
      const current = this.leases.get(body.data.workspace_id);
      const stillOurs =
        body.data.controller_client_id !== null &&
        current !== undefined &&
        current === body.data.lease_epoch;
      if (!stillOurs) {
        // A transport can receive a foreign takeover before its own acquire
        // response has populated `leases` (or after a reconnect cleared that
        // cache). Notify subscribers even when there is no cached lease to
        // delete; otherwise AgentPty can remain writable for one event and
        // discard the new controller's immediately-following size_changed.
        this.clearLease(body.data.workspace_id, true);
      }
      return;
    }
    if (body.event === "warning") {
      console.warn(`agent ${body.data.code}: ${body.data.message}`);
      if (body.data.code === "slow_client_detached") {
        this.setOnline(false, body.data.message);
      }
      return;
    }
    const sessionId = body.data.session_id;
    for (const listener of this.sessionListeners.get(sessionId) ?? []) {
      listener(body);
    }
  }

  private setOnline(online: boolean, message?: string): void {
    if (this.online === online && !message) return;
    this.online = online;
    for (const listener of this.statusListeners) listener(online, message);
  }

  private clearLease(workspaceId: string, notifyWithoutLease = false): void {
    const deleted = this.leases.delete(workspaceId);
    if (!deleted && !notifyWithoutLease) return;
    for (const listener of this.controlListeners.get(workspaceId) ?? []) {
      listener(null);
    }
  }
}

function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  message: string
): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new HostRequestError("request_timeout", message, true));
    }, timeoutMs);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      }
    );
  });
}

function normalizeHostError(error: unknown): HostRequestError {
  if (typeof error === "string" && error.trim().startsWith("{")) {
    try {
      return normalizeHostError(JSON.parse(error));
    } catch {
      /* fall through to the plain string */
    }
  }
  if (error && typeof error === "object") {
    const value = error as {
      code?: unknown;
      message?: unknown;
      retryable?: unknown;
    };
    if (typeof value.code === "string") {
      return new HostRequestError(
        value.code,
        typeof value.message === "string" ? value.message : value.code,
        value.retryable === true
      );
    }
  }
  return new HostRequestError("host_request_failed", String(error));
}

let localHostPromise: Promise<HostTransport> | undefined;
let localHostTransport: HostTransport | undefined;

export function localHost(): Promise<HostTransport> {
  if (!localHostPromise) {
    localHostPromise = HostTransport.connect({
      kind: "local",
      name: isWeb ? "Web browser" : "Local GUI",
    })
      .then((transport) => {
        localHostTransport = transport;
        return transport;
      })
      .catch((error) => {
        localHostPromise = undefined;
        localHostTransport = undefined;
        throw error;
      });
  }
  return localHostPromise;
}

export function resetLocalHost(disconnected?: HostTransport): void {
  if (disconnected && localHostTransport !== disconnected) return;
  localHostPromise = undefined;
  localHostTransport = undefined;
}
