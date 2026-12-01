use super::agent_status::title_status;
use super::host_services;
use super::osc::{OscParser, OscUpdate};
use super::process_termination::PtyProcessSession;
use super::repository::{AgentRepository, PersistedOutputChunk};
use crate::remote_protocol::{
    EventBody, EventFrame, PaneRuntimeUpdate, RemoteAgentProcess, RemoteError, RemoteProcessInfo,
    SessionInfo, SessionState, WireMessage, MAX_CHECKPOINT_CHUNK_BYTES,
};
use crate::workspace::{PaneAgentSummary, PaneTree, WorkspaceDocument, WorkspaceOperation};
use portable_pty::{native_pty_system, ChildKiller, CommandBuilder, MasterPty, PtySize};
use serde_bytes::ByteBuf;
use std::collections::{BTreeMap, HashMap, HashSet, VecDeque};
use std::ffi::OsString;
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::sync::mpsc as std_mpsc;
use std::sync::{Arc, Mutex as StdMutex, MutexGuard as StdMutexGuard};
use std::time::{Duration, Instant};
use tokio::sync::broadcast;
use tokio::sync::{mpsc, oneshot, Mutex, Notify, RwLock};
use uuid::Uuid;

const READ_CHUNK: usize = 4096;
const READ_CHANNEL_CAP: usize = 64;
const MAX_IN_MEMORY_JOURNAL_BYTES: usize = 8 * 1024 * 1024;
const SUBSCRIBER_SEND_TIMEOUT: Duration = Duration::from_secs(5);
/// Live events buffered per attached (client, session) while its replay is
/// still being sent, and afterwards while the connection drains.
const SUBSCRIBER_QUEUE_CAPACITY: usize = 512;
/// Input that a program has not read yet. A larger paste is rejected rather
/// than letting one blocked PTY stall the whole client connection.
const MAX_PENDING_INPUT_BYTES: usize = 16 * 1024 * 1024;
/// Agent spinners rewrite the title every frame; clients only need the latest
/// value a few times per second.
const RUNTIME_FLUSH_INTERVAL: Duration = Duration::from_millis(250);
const SESSION_LOOKUP_BASE_BACKOFF: Duration = Duration::from_secs(2);
const SESSION_LOOKUP_MAX_BACKOFF: Duration = Duration::from_secs(60);

#[derive(Debug, Clone)]
struct OutputChunk {
    start_seq: u64,
    data: Arc<[u8]>,
}

impl OutputChunk {
    fn end_seq(&self) -> u64 {
        self.start_seq.saturating_add(self.data.len() as u64)
    }
}

#[derive(Debug, Clone)]
struct Checkpoint {
    through_seq: u64,
    ansi: Arc<[u8]>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct ReplayPlan {
    reset: bool,
    base_seq: u64,
    include_checkpoint: bool,
    history_truncated: bool,
}

fn replay_plan(
    after_seq: Option<u64>,
    journal_start: u64,
    head_seq: u64,
    checkpoint_seq: Option<u64>,
) -> ReplayPlan {
    if after_seq
        .map(|seq| seq >= journal_start && seq <= head_seq)
        .unwrap_or(false)
    {
        return ReplayPlan {
            reset: false,
            base_seq: after_seq.unwrap(),
            include_checkpoint: false,
            history_truncated: false,
        };
    }
    if let Some(checkpoint_seq) = checkpoint_seq.filter(|seq| *seq >= journal_start) {
        return ReplayPlan {
            reset: true,
            base_seq: checkpoint_seq,
            include_checkpoint: true,
            history_truncated: false,
        };
    }
    if journal_start > 0 {
        return ReplayPlan {
            reset: true,
            base_seq: journal_start,
            include_checkpoint: false,
            history_truncated: true,
        };
    }
    ReplayPlan {
        // `after_seq=None` means the client has no agent-confirmed renderer
        // state. Its xterm may contain a legacy/offline snapshot, so the agent
        // must authoritatively reset it before replaying from sequence zero.
        reset: true,
        base_seq: 0,
        include_checkpoint: false,
        history_truncated: false,
    }
}

/// Extend the always-contiguous in-memory tail with as much of the persisted
/// journal as can be proven contiguous. A dropped disk-queue chunk stops the
/// extension; attach will then report `history_truncated` rather than replay a
/// stream with a hidden sequence gap.
fn extend_journal_backwards(
    retained: Vec<OutputChunk>,
    persisted: Vec<PersistedOutputChunk>,
    head_seq: u64,
) -> Vec<OutputChunk> {
    let mut result = VecDeque::from(retained);
    let mut start = result
        .front()
        .map(|chunk| chunk.start_seq)
        .unwrap_or(head_seq);
    for chunk in persisted.into_iter().rev() {
        if chunk.start_seq >= start {
            continue;
        }
        let end = chunk.start_seq.saturating_add(chunk.data.len() as u64);
        if end < start {
            // Because rows are ordered, every earlier chunk ends even farther
            // from the retained tail. The missing range is a real disk gap.
            break;
        }
        let prefix_len = start.saturating_sub(chunk.start_seq) as usize;
        if prefix_len == 0 || prefix_len > chunk.data.len() {
            continue;
        }
        result.push_front(OutputChunk {
            start_seq: chunk.start_seq,
            data: chunk.data[..prefix_len].into(),
        });
        start = chunk.start_seq;
    }
    result.into_iter().collect()
}

/// One client's live stream for one session. Events are queued here and a
/// forwarder task moves them to the connection, so a replay can be sent
/// without holding the session lock and a slow client never blocks the PTY.
/// Replaced, detached and slow subscriptions abort their forwarder so stale
/// buffered events never interleave with a later replay; a session that
/// simply ends drops its sender and lets the forwarder drain (Exited).
struct Subscriber {
    generation: u64,
    tx: mpsc::Sender<WireMessage>,
    outgoing: mpsc::Sender<WireMessage>,
    forwarder: tokio::task::AbortHandle,
}


struct SessionData {
    state: SessionState,
    exit_code: Option<u32>,
    cols: u16,
    rows: u16,
    head_seq: u64,
    journal: VecDeque<OutputChunk>,
    journal_bytes: usize,
    checkpoint: Option<Checkpoint>,
    subscribers: HashMap<String, Subscriber>,
    osc: OscParser,
    osc_cwd_seen: bool,
    last_osc_cwd: Option<String>,
    reader_done: bool,
    input_line: String,
    recent_submits: VecDeque<String>,
    detected_agent_pid: Option<u32>,
    detected_agent: Option<PaneAgentSummary>,
    agent_title: Option<String>,
    session_lookup_failures: u32,
    next_session_lookup: Option<Instant>,
}

struct InputQueue {
    tx: mpsc::UnboundedSender<Vec<u8>>,
    pending_bytes: Arc<AtomicUsize>,
}

struct ManagedSession {
    id: String,
    workspace_id: String,
    pane_id: String,
    cwd: Option<String>,
    pid: Option<u32>,
    process_session: Option<PtyProcessSession>,
    // Only the master is kept. Holding the slave in the daemon prevents Linux
    // from ever reporting EOF on the master after the shell exits.
    master: StdMutex<Box<dyn MasterPty + Send>>,
    killer: Mutex<Box<dyn ChildKiller + Send + Sync>>,
    termination: Mutex<()>,
    input: InputQueue,
    data: Mutex<SessionData>,
}

/// A document or runtime change for every connected client.
#[derive(Debug, Clone)]
pub enum WorkspaceUpdate {
    Document(WorkspaceDocument),
    Runtime {
        workspace_id: String,
        panes: Vec<PaneRuntimeUpdate>,
    },
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
struct PaneRuntime {
    title: Option<String>,
    status: Option<String>,
}

/// Pane titles and agent statuses live only in memory. They change on every
/// spinner frame, so persisting them as revisioned document edits rewrote the
/// workspace row and invalidated every client's optimistic base revision.
#[derive(Default)]
struct RuntimeOverlay {
    panes: HashMap<String, HashMap<String, PaneRuntime>>,
    dirty: HashMap<String, HashSet<String>>,
}

impl RuntimeOverlay {
    fn update(&mut self, workspace_id: &str, pane_id: &str, f: impl FnOnce(&mut PaneRuntime)) -> bool {
        let panes = self.panes.entry(workspace_id.to_string()).or_default();
        let runtime = panes.entry(pane_id.to_string()).or_default();
        let before = runtime.clone();
        f(runtime);
        let changed = *runtime != before;
        if *runtime == PaneRuntime::default() {
            panes.remove(pane_id);
            if panes.is_empty() {
                self.panes.remove(workspace_id);
            }
        }
        if changed {
            self.dirty
                .entry(workspace_id.to_string())
                .or_default()
                .insert(pane_id.to_string());
        }
        changed
    }

    fn get(&self, workspace_id: &str, pane_id: &str) -> PaneRuntime {
        self.panes
            .get(workspace_id)
            .and_then(|panes| panes.get(pane_id))
            .cloned()
            .unwrap_or_default()
    }

    fn take_dirty(&mut self) -> Vec<(String, Vec<PaneRuntimeUpdate>)> {
        let dirty = std::mem::take(&mut self.dirty);
        dirty
            .into_iter()
            .map(|(workspace_id, panes)| {
                let mut updates = panes
                    .into_iter()
                    .map(|pane_id| {
                        let runtime = self.get(&workspace_id, &pane_id);
                        PaneRuntimeUpdate {
                            pane_id,
                            title: runtime.title,
                            status: runtime.status,
                        }
                    })
                    .collect::<Vec<_>>();
                updates.sort_by(|a, b| a.pane_id.cmp(&b.pane_id));
                (workspace_id, updates)
            })
            .collect()
    }

    fn forget_panes(&mut self, workspace_id: &str, pane_ids: &[String]) {
        if let Some(panes) = self.panes.get_mut(workspace_id) {
            for pane_id in pane_ids {
                panes.remove(pane_id);
            }
            if panes.is_empty() {
                self.panes.remove(workspace_id);
            }
        }
        if let Some(dirty) = self.dirty.get_mut(workspace_id) {
            for pane_id in pane_ids {
                dirty.remove(pane_id);
            }
            if dirty.is_empty() {
                self.dirty.remove(workspace_id);
            }
        }
    }

    fn forget_workspace(&mut self, workspace_id: &str) {
        self.panes.remove(workspace_id);
        self.dirty.remove(workspace_id);
    }

    fn decorate(&self, document: &mut WorkspaceDocument) {
        fn walk(tree: &mut PaneTree, panes: Option<&HashMap<String, PaneRuntime>>) {
            match tree {
                PaneTree::Leaf {
                    id,
                    runtime_title,
                    runtime_status,
                    ..
                } => {
                    let runtime = panes.and_then(|panes| panes.get(id));
                    *runtime_title = runtime.and_then(|runtime| runtime.title.clone());
                    *runtime_status = runtime.and_then(|runtime| runtime.status.clone());
                }
                PaneTree::Split { children, .. } => {
                    for child in children {
                        walk(child, panes);
                    }
                }
            }
        }
        let panes = self.panes.get(&document.id);
        for tab in &mut document.tabs {
            walk(&mut tab.root, panes);
        }
    }
}

struct SessionManagerInner {
    repository: Arc<AgentRepository>,
    sessions: RwLock<HashMap<String, Arc<ManagedSession>>>,
    workspace_updates: broadcast::Sender<WorkspaceUpdate>,
    runtime: StdMutex<RuntimeOverlay>,
    runtime_dirty: Notify,
    cwd_tx: std_mpsc::Sender<CwdWork>,
}

impl SessionManagerInner {
    fn runtime(&self) -> StdMutexGuard<'_, RuntimeOverlay> {
        self.runtime.lock().unwrap_or_else(|error| error.into_inner())
    }

    fn update_runtime(
        &self,
        workspace_id: &str,
        pane_id: &str,
        f: impl FnOnce(&mut PaneRuntime),
    ) {
        if self.runtime().update(workspace_id, pane_id, f) {
            self.runtime_dirty.notify_one();
        }
    }
}

struct CwdWork {
    workspace_id: String,
    pane_id: String,
    cwd: String,
}

struct ObservedHostState {
    detected_pid: Option<u32>,
    agent: Option<PaneAgentSummary>,
    status: Option<String>,
    session_lookup: SessionLookup,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum SessionLookup {
    NotNeeded,
    Found,
    Missing,
}

struct HostObservationInput {
    workspace_id: String,
    pane_id: String,
    pid: u32,
    recent_submits: Vec<String>,
    cached_pid: Option<u32>,
    cached_agent: Option<PaneAgentSummary>,
    osc_cwd_seen: bool,
    agent_title: Option<String>,
    foreground_pgid: Option<i32>,
    allow_session_lookup: bool,
}

#[derive(Clone)]
pub struct SessionManager {
    inner: Arc<SessionManagerInner>,
}

pub struct SpawnRequest {
    pub workspace_id: String,
    pub pane_id: String,
    pub file: String,
    pub args: Vec<String>,
    pub cols: u16,
    pub rows: u16,
    pub cwd: Option<String>,
    pub env: BTreeMap<String, String>,
}

enum ReadEvent {
    Data(Vec<u8>),
    Eof,
    Error(String),
}

struct SpawnedPty {
    master: Box<dyn MasterPty + Send>,
    writer: Box<dyn std::io::Write + Send>,
    reader: Box<dyn std::io::Read + Send>,
    child: Box<dyn portable_pty::Child + Send + Sync>,
    killer: Box<dyn ChildKiller + Send + Sync>,
    pid: Option<u32>,
    process_session: Option<PtyProcessSession>,
}

struct AttachSnapshot {
    journal: Vec<OutputChunk>,
    head_seq: u64,
    checkpoint: Option<Checkpoint>,
    cols: u16,
    rows: u16,
    exit_code: Option<u32>,
}

static SUBSCRIBER_GENERATION: AtomicU64 = AtomicU64::new(1);

impl SessionManager {
    pub fn new(repository: Arc<AgentRepository>) -> Self {
        let (workspace_updates, _) = broadcast::channel(256);
        let (cwd_tx, cwd_rx) = std_mpsc::channel::<CwdWork>();
        let manager = Self {
            inner: Arc::new(SessionManagerInner {
                repository,
                sessions: RwLock::new(HashMap::new()),
                workspace_updates,
                runtime: StdMutex::new(RuntimeOverlay::default()),
                runtime_dirty: Notify::new(),
                cwd_tx,
            }),
        };
        let cwd_repository = manager.inner.repository.clone();
        let cwd_updates = manager.inner.workspace_updates.clone();
        std::thread::Builder::new()
            .name("yterminal-agent-cwd".into())
            .spawn(move || cwd_worker(cwd_repository, cwd_rx, cwd_updates))
            .expect("spawn yterminal agent cwd worker");
        manager.start_host_snapshot_loop();
        manager.start_runtime_flusher();
        manager
    }

    fn start_host_snapshot_loop(&self) {
        let manager = self.clone();
        tokio::spawn(async move {
            let mut interval = tokio::time::interval(Duration::from_secs(2));
            interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
            loop {
                interval.tick().await;
                manager.snapshot_host_state().await;
            }
        });
    }

    fn start_runtime_flusher(&self) {
        let inner = self.inner.clone();
        tokio::spawn(async move {
            loop {
                inner.runtime_dirty.notified().await;
                tokio::time::sleep(RUNTIME_FLUSH_INTERVAL).await;
                let batches = inner.runtime().take_dirty();
                for (workspace_id, panes) in batches {
                    if panes.is_empty() {
                        continue;
                    }
                    let _ = inner.workspace_updates.send(WorkspaceUpdate::Runtime {
                        workspace_id,
                        panes,
                    });
                }
            }
        });
    }

    pub fn subscribe_workspace_updates(&self) -> broadcast::Receiver<WorkspaceUpdate> {
        self.inner.workspace_updates.subscribe()
    }

    pub fn publish_document(&self, workspace: WorkspaceDocument) {
        let _ = self
            .inner
            .workspace_updates
            .send(WorkspaceUpdate::Document(workspace));
    }

    /// Overlay the in-memory pane titles/statuses on a stored document. Every
    /// document served to a client goes through this; stored runtime fields
    /// from older daemons are therefore never shown as current.
    pub fn decorate(&self, document: &mut WorkspaceDocument) {
        self.inner.runtime().decorate(document);
    }

    /// Runtime operations sent by older clients update the overlay instead of
    /// the revisioned document. Returns false for structural operations.
    pub fn apply_runtime_operation(&self, workspace_id: &str, operation: &WorkspaceOperation) -> bool {
        match operation {
            WorkspaceOperation::SetPaneRuntimeTitle { pane_id, title } => {
                let title = title.clone().filter(|title| !title.is_empty());
                self.inner
                    .update_runtime(workspace_id, pane_id, |runtime| runtime.title = title);
                true
            }
            WorkspaceOperation::SetPaneRuntimeStatus { pane_id, status } => {
                let status = status.clone();
                self.inner
                    .update_runtime(workspace_id, pane_id, |runtime| runtime.status = status);
                true
            }
            _ => false,
        }
    }

    pub fn forget_panes(&self, workspace_id: &str, pane_ids: &[String]) {
        self.inner.runtime().forget_panes(workspace_id, pane_ids);
    }

    pub fn forget_workspace(&self, workspace_id: &str) {
        self.inner.runtime().forget_workspace(workspace_id);
    }

    pub async fn spawn(&self, req: SpawnRequest) -> Result<(String, Option<u32>), RemoteError> {
        if req.cols == 0 || req.rows == 0 {
            return Err(RemoteError::new(
                "invalid_size",
                "PTY size must be non-zero",
            ));
        }
        // Reopening the GUI calls spawn for every visible pane because the
        // legacy frontend does not yet persist agent session UUIDs. Treat
        // (workspace,pane) as an idempotency key while a session is live so
        // the call attaches to the daemon-owned process instead of creating a
        // duplicate shell.
        let existing = self
            .inner
            .sessions
            .read()
            .await
            .values()
            .filter(|session| {
                session.workspace_id == req.workspace_id && session.pane_id == req.pane_id
            })
            .cloned()
            .collect::<Vec<_>>();
        for session in existing {
            if session.data.lock().await.state == SessionState::Running {
                return Ok((session.id.clone(), session.pid));
            }
        }

        let spawn_cwd = req
            .cwd
            .clone()
            .or_else(|| std::env::var_os("HOME").map(|home| home.to_string_lossy().into_owned()));
        let (file, args, env, cols, rows) = (req.file, req.args, req.env, req.cols, req.rows);
        let pty_cwd = spawn_cwd.clone();
        // openpty, fork/exec and the PTY session probe are blocking syscalls.
        let spawned = tokio::task::spawn_blocking(move || {
            open_pty_process(cols, rows, file, args, pty_cwd, env)
        })
        .await
        .map_err(|error| RemoteError::new("spawn_failed", error.to_string()))??;
        let SpawnedPty {
            master,
            writer,
            reader,
            child,
            killer,
            pid,
            process_session,
        } = spawned;
        let child = Arc::new(StdMutex::new(child));
        let id = Uuid::new_v4().to_string();

        let (input_tx, input_rx) = mpsc::unbounded_channel();
        let pending_bytes = Arc::new(AtomicUsize::new(0));
        let writer_pending = pending_bytes.clone();
        std::thread::Builder::new()
            .name(format!("agent-pty-writer-{id}"))
            .spawn(move || writer_loop(writer, input_rx, writer_pending))
            .map_err(|e| RemoteError::new("writer_thread_failed", e.to_string()))?;

        let (read_tx, mut read_rx) = mpsc::channel(READ_CHANNEL_CAP);
        std::thread::Builder::new()
            .name(format!("agent-pty-reader-{id}"))
            .spawn(move || reader_loop(reader, read_tx))
            .map_err(|e| RemoteError::new("reader_thread_failed", e.to_string()))?;

        let session = Arc::new(ManagedSession {
            id: id.clone(),
            workspace_id: req.workspace_id.clone(),
            pane_id: req.pane_id.clone(),
            cwd: spawn_cwd.clone(),
            pid,
            process_session,
            master: StdMutex::new(master),
            killer: Mutex::new(killer),
            termination: Mutex::new(()),
            input: InputQueue {
                tx: input_tx,
                pending_bytes,
            },
            data: Mutex::new(SessionData {
                state: SessionState::Running,
                exit_code: None,
                cols,
                rows,
                head_seq: 0,
                journal: VecDeque::new(),
                journal_bytes: 0,
                checkpoint: None,
                subscribers: HashMap::new(),
                osc: OscParser::default(),
                osc_cwd_seen: false,
                last_osc_cwd: None,
                reader_done: false,
                input_line: String::new(),
                recent_submits: VecDeque::new(),
                detected_agent_pid: None,
                detected_agent: None,
                agent_title: None,
                session_lookup_failures: 0,
                next_session_lookup: None,
            }),
        });

        {
            let repository = self.inner.repository.clone();
            let (session_id, workspace_id, pane_id) =
                (id.clone(), req.workspace_id.clone(), req.pane_id.clone());
            let record_cwd = spawn_cwd.clone();
            tokio::task::spawn_blocking(move || {
                repository.record_session_spawn(
                    &session_id,
                    &workspace_id,
                    &pane_id,
                    pid,
                    record_cwd.as_deref(),
                    cols,
                    rows,
                )
            })
            .await
            .map_err(|error| RemoteError::new("database_failed", error.to_string()))?
            .map_err(|e| RemoteError::new("database_failed", e))?;
        }

        // Hot-restart inheritance: a pane respawned after the daemon restarted
        // gets a brand-new session id with an empty journal, so a fresh attach
        // (reopened GUI, remote reconnect, CLI) would see no scrollback. Seed
        // this session with the predecessor's persisted checkpoint so an
        // `after_seq=None` replay renders the prior screen, then sequences live
        // output after it. Best-effort: a read failure just yields empty
        // scrollback rather than blocking the spawn. Runs before the output
        // consumer task starts, so head_seq cannot have advanced yet.
        match self
            .inner
            .repository
            .load_pane_inheritance(req.workspace_id.clone(), req.pane_id.clone(), id.clone())
            .await
        {
            Ok(Some(inherited)) if !inherited.ansi.is_empty() => {
                let mut data = session.data.lock().await;
                if data.head_seq == 0 && data.journal.is_empty() {
                    data.head_seq = inherited.through_seq;
                    let ansi: Arc<[u8]> = inherited.ansi.into();
                    // Persist a checkpoint for THIS session at the inherited
                    // base so a second restart before any new checkpoint still
                    // inherits the same screen.
                    match self
                        .inner
                        .repository
                        .save_checkpoint(id.clone(), inherited.through_seq, ansi.clone())
                        .await
                    {
                        Ok(()) => {
                            // The new session now owns the inherited screen, so
                            // superseded sessions of this pane are dead weight.
                            let repository = self.inner.repository.clone();
                            let (workspace_id, pane_id, keep) =
                                (req.workspace_id.clone(), req.pane_id.clone(), id.clone());
                            tokio::spawn(async move {
                                if let Err(error) = repository
                                    .purge_pane_history(workspace_id, pane_id, keep)
                                    .await
                                {
                                    eprintln!("yterminal-agent pane history purge failed: {error}");
                                }
                            });
                        }
                        Err(error) => eprintln!(
                            "yterminal-agent inherit checkpoint persist failed session={id}: {error}"
                        ),
                    }
                    data.checkpoint = Some(Checkpoint {
                        through_seq: inherited.through_seq,
                        ansi,
                    });
                }
            }
            Ok(_) => {}
            Err(error) => {
                eprintln!(
                    "yterminal-agent inherit checkpoint read failed pane={}: {error}",
                    req.pane_id
                );
            }
        }

        self.inner
            .sessions
            .write()
            .await
            .insert(id.clone(), session.clone());

        let output_session = session.clone();
        let inner = self.inner.clone();
        tokio::spawn(async move {
            while let Some(event) = read_rx.recv().await {
                match event {
                    ReadEvent::Data(bytes) => {
                        let bytes: Arc<[u8]> = bytes.into();
                        let (start_seq, title, cwd, slow_subscribers) = {
                            let mut data = output_session.data.lock().await;
                            let mut title = None;
                            let mut cwd = None;
                            for update in data.osc.push(&bytes) {
                                match update {
                                    OscUpdate::Title(value) => {
                                        data.agent_title = Some(value.clone());
                                        title = Some(value);
                                    }
                                    OscUpdate::Cwd(value) => {
                                        data.osc_cwd_seen = true;
                                        if data.last_osc_cwd.as_deref() != Some(value.as_str()) {
                                            data.last_osc_cwd = Some(value.clone());
                                            cwd = Some(value);
                                        }
                                    }
                                }
                            }
                            let start_seq = data.head_seq;
                            data.head_seq = data.head_seq.saturating_add(bytes.len() as u64);
                            data.journal.push_back(OutputChunk {
                                start_seq,
                                data: bytes.clone(),
                            });
                            data.journal_bytes = data.journal_bytes.saturating_add(bytes.len());
                            while data.journal_bytes > MAX_IN_MEMORY_JOURNAL_BYTES {
                                let Some(removed) = data.journal.pop_front() else {
                                    break;
                                };
                                data.journal_bytes =
                                    data.journal_bytes.saturating_sub(removed.data.len());
                            }
                            let slow_subscribers = if data.subscribers.is_empty() {
                                Vec::new()
                            } else {
                                let message = WireMessage::Event(EventFrame {
                                    body: EventBody::Output {
                                        session_id: output_session.id.clone(),
                                        start_seq,
                                        bytes: ByteBuf::from(bytes.to_vec()),
                                    },
                                });
                                // A client that cannot keep up is detached from
                                // this live stream. It can reconnect using its last
                                // acknowledged sequence and replay from the journal.
                                fan_out(&mut data.subscribers, &message)
                            };
                            (start_seq, title, cwd, slow_subscribers)
                        };
                        let _ = inner.repository.enqueue_output(
                            output_session.id.clone(),
                            start_seq,
                            bytes,
                        );
                        warn_slow_subscribers(&output_session.id, slow_subscribers);
                        if let Some(title) = title {
                            let title = (!title.is_empty()).then_some(title);
                            inner.update_runtime(
                                &output_session.workspace_id,
                                &output_session.pane_id,
                                |runtime| runtime.title = title,
                            );
                        }
                        if let Some(cwd) = cwd {
                            let _ = inner.cwd_tx.send(CwdWork {
                                workspace_id: output_session.workspace_id.clone(),
                                pane_id: output_session.pane_id.clone(),
                                cwd,
                            });
                        }
                    }
                    ReadEvent::Eof => {
                        output_session.data.lock().await.reader_done = true;
                        break;
                    }
                    ReadEvent::Error(message) => {
                        let warning = WireMessage::Event(EventFrame {
                            body: EventBody::Warning {
                                code: "pty_read_failed".into(),
                                message,
                            },
                        });
                        let mut data = output_session.data.lock().await;
                        let slow = fan_out(&mut data.subscribers, &warning);
                        data.reader_done = true;
                        drop(data);
                        warn_slow_subscribers(&output_session.id, slow);
                        break;
                    }
                }
            }
        });

        let wait_session = session;
        let exit_inner = self.inner.clone();
        tokio::spawn(async move {
            let waited = tokio::task::spawn_blocking(move || {
                let mut child = child.lock().map_err(|e| e.to_string())?;
                child.wait().map_err(|e| e.to_string())
            })
            .await;
            let exit_code = match waited {
                Ok(Ok(status)) => status.exit_code(),
                Ok(Err(message)) => {
                    eprintln!("yterminal-agent wait failed: {message}");
                    1
                }
                Err(message) => {
                    eprintln!("yterminal-agent wait task failed: {message}");
                    1
                }
            };
            let event = WireMessage::Event(EventFrame {
                body: EventBody::Exited {
                    session_id: wait_session.id.clone(),
                    exit_code,
                },
            });
            let slow = {
                let mut data = wait_session.data.lock().await;
                if data.state != SessionState::Running {
                    return;
                }
                data.state = SessionState::Exited;
                data.exit_code = Some(exit_code);
                fan_out(&mut data.subscribers, &event)
            };
            warn_slow_subscribers(&wait_session.id, slow);
            let repository = exit_inner.repository.clone();
            let workspace_id = wait_session.workspace_id.clone();
            let pane_id = wait_session.pane_id.clone();
            let session_id = wait_session.id.clone();
            let cleared = tokio::task::spawn_blocking(move || {
                let _ = repository.mark_exit(&session_id, exit_code);
                let current = repository.get_workspace(&workspace_id).ok()?;
                fn owns_session(tree: &PaneTree, pane: &str, session: &str) -> bool {
                    match tree {
                        PaneTree::Leaf { id, session_id, .. } => {
                            id == pane && session_id.as_deref() == Some(session)
                        }
                        PaneTree::Split { children, .. } => children
                            .iter()
                            .any(|child| owns_session(child, pane, session)),
                    }
                }
                if !current
                    .tabs
                    .iter()
                    .any(|tab| owns_session(&tab.root, &pane_id, &session_id))
                {
                    return None;
                }
                Some(apply_internal_operations(
                    &repository,
                    &workspace_id,
                    current,
                    vec![WorkspaceOperation::SetPaneAgent {
                        pane_id,
                        agent: None,
                    }],
                ))
            })
            .await;
            if let Ok(Some(workspace)) = cleared {
                exit_inner.update_runtime(
                    &wait_session.workspace_id,
                    &wait_session.pane_id,
                    |runtime| runtime.status = None,
                );
                if let Some(workspace) = workspace {
                    let _ = exit_inner
                        .workspace_updates
                        .send(WorkspaceUpdate::Document(workspace));
                }
            }
        });

        Ok((id, pid))
    }

    /// Keep cwd and coding-agent metadata authoritative even while no GUI is
    /// attached. OSC updates remain the fast path; this periodic process-tree
    /// snapshot covers shells/tools that do not emit those sequences. One
    /// process enumeration is shared by every pane observed in the tick.
    async fn snapshot_host_state(&self) {
        let sessions = self
            .inner
            .sessions
            .read()
            .await
            .values()
            .cloned()
            .collect::<Vec<_>>();
        let now = Instant::now();
        let mut inputs = Vec::new();
        for session in sessions {
            let data = session.data.lock().await;
            if data.state != SessionState::Running {
                continue;
            }
            let Some(pid) = session.pid else { continue };
            let input = HostObservationInput {
                workspace_id: session.workspace_id.clone(),
                pane_id: session.pane_id.clone(),
                pid,
                recent_submits: data.recent_submits.iter().cloned().collect(),
                cached_pid: data.detected_agent_pid,
                cached_agent: data.detected_agent.clone(),
                osc_cwd_seen: data.osc_cwd_seen,
                agent_title: data.agent_title.clone(),
                foreground_pgid: None,
                allow_session_lookup: data.next_session_lookup.is_none_or(|at| now >= at),
            };
            drop(data);
            inputs.push((session, input));
        }
        if inputs.is_empty() {
            return;
        }
        let repository = self.inner.repository.clone();
        let Ok(observations) = tokio::task::spawn_blocking(move || {
            let all = host_services::process_snapshot();
            inputs
                .into_iter()
                .map(|(session, mut input)| {
                    input.foreground_pgid = session
                        .master
                        .lock()
                        .ok()
                        .and_then(|master| master.process_group_leader());
                    let observed = observe_host_state(&repository, input, &all);
                    (session, observed)
                })
                .collect::<Vec<_>>()
        })
        .await
        else {
            return;
        };
        for (session, observed) in observations {
            let Ok((observed, workspace)) = observed else {
                continue;
            };
            {
                let mut data = session.data.lock().await;
                if data.state != SessionState::Running {
                    continue;
                }
                if data.detected_agent_pid != observed.detected_pid {
                    data.agent_title = None;
                    data.session_lookup_failures = 0;
                    data.next_session_lookup = None;
                }
                data.detected_agent_pid = observed.detected_pid;
                data.detected_agent = observed.agent;
                match observed.session_lookup {
                    SessionLookup::Missing => {
                        // lsof/proc scans are comparatively expensive; an agent
                        // that has not written a transcript yet is retried with
                        // exponential backoff instead of on every tick.
                        data.session_lookup_failures = data.session_lookup_failures.saturating_add(1);
                        let backoff = SESSION_LOOKUP_BASE_BACKOFF
                            .saturating_mul(1u32 << data.session_lookup_failures.min(5))
                            .min(SESSION_LOOKUP_MAX_BACKOFF);
                        data.next_session_lookup = Some(Instant::now() + backoff);
                    }
                    SessionLookup::Found => {
                        data.session_lookup_failures = 0;
                        data.next_session_lookup = None;
                    }
                    SessionLookup::NotNeeded => {}
                }
            }
            let status = observed.status;
            self.inner
                .update_runtime(&session.workspace_id, &session.pane_id, |runtime| {
                    runtime.status = status
                });
            if let Some(workspace) = workspace {
                let _ = self
                    .inner
                    .workspace_updates
                    .send(WorkspaceUpdate::Document(workspace));
            }
        }
    }

    pub async fn list(&self) -> Vec<SessionInfo> {
        let sessions = self
            .inner
            .sessions
            .read()
            .await
            .values()
            .cloned()
            .collect::<Vec<_>>();
        let mut result = Vec::with_capacity(sessions.len());
        for session in sessions {
            let data = session.data.lock().await;
            result.push(SessionInfo {
                session_id: session.id.clone(),
                pane_id: session.pane_id.clone(),
                workspace_id: session.workspace_id.clone(),
                state: data.state,
                pid: session.pid,
                cwd: session.cwd.clone(),
                cols: data.cols,
                rows: data.rows,
                head_seq: data.head_seq,
                exit_code: data.exit_code,
            });
        }
        result
    }

    pub async fn running_count(&self) -> u32 {
        let sessions = self
            .inner
            .sessions
            .read()
            .await
            .values()
            .cloned()
            .collect::<Vec<_>>();
        let mut count = 0;
        for session in sessions {
            if session.data.lock().await.state == SessionState::Running {
                count += 1;
            }
        }
        count
    }

    async fn get(&self, session_id: &str) -> Result<Arc<ManagedSession>, RemoteError> {
        self.inner
            .sessions
            .read()
            .await
            .get(session_id)
            .cloned()
            .ok_or_else(|| RemoteError::new("session_not_found", session_id))
    }

    pub async fn workspace_id(&self, session_id: &str) -> Result<String, RemoteError> {
        Ok(self.get(session_id).await?.workspace_id.clone())
    }

    pub async fn pid(&self, session_id: &str) -> Result<u32, RemoteError> {
        self.get(session_id)
            .await?
            .pid
            .ok_or_else(|| RemoteError::new("session_pid_unavailable", session_id))
    }

    pub async fn agent_process(&self, session_id: &str) -> Option<RemoteAgentProcess> {
        let session = self.get(session_id).await.ok()?;
        let data = session.data.lock().await;
        if data.state != SessionState::Running {
            return None;
        }
        Some(RemoteAgentProcess {
            pid: data.detected_agent_pid?,
            instance_id: data.detected_agent.as_ref()?.instance_id.clone()?,
        })
    }

    /// Queue input for the PTY writer thread without waiting for the program
    /// to read it. Ordering per session is preserved by the queue.
    pub async fn input(&self, session_id: &str, bytes: Vec<u8>) -> Result<(), RemoteError> {
        let session = self.get(session_id).await?;
        {
            let mut data = session.data.lock().await;
            if data.state != SessionState::Running {
                return Err(RemoteError::new("session_exited", session_id));
            }
            record_input(&mut data, &bytes);
        }
        let len = bytes.len();
        let queued = session.input.pending_bytes.fetch_add(len, Ordering::AcqRel);
        if queued.saturating_add(len) > MAX_PENDING_INPUT_BYTES {
            session.input.pending_bytes.fetch_sub(len, Ordering::AcqRel);
            return Err(RemoteError::retryable(
                "input_backpressure",
                format!("{session_id} has {queued} unread input bytes"),
            ));
        }
        session.input.tx.send(bytes).map_err(|_| {
            session.input.pending_bytes.fetch_sub(len, Ordering::AcqRel);
            RemoteError::new("pty_writer_closed", session_id)
        })
    }

    pub async fn resize(&self, session_id: &str, cols: u16, rows: u16) -> Result<(), RemoteError> {
        if cols == 0 || rows == 0 {
            return Err(RemoteError::new(
                "invalid_size",
                "PTY size must be non-zero",
            ));
        }
        let session = self.get(session_id).await?;
        {
            let data = session.data.lock().await;
            if data.cols == cols && data.rows == rows {
                return Ok(());
            }
        }
        session
            .master
            .lock()
            .map_err(|e| RemoteError::new("resize_failed", e.to_string()))?
            .resize(PtySize {
                rows,
                cols,
                pixel_width: 0,
                pixel_height: 0,
            })
            .map_err(|e| RemoteError::new("resize_failed", e.to_string()))?;
        let event = WireMessage::Event(EventFrame {
            body: EventBody::SizeChanged {
                session_id: session.id.clone(),
                cols,
                rows,
            },
        });
        let slow = {
            let mut data = session.data.lock().await;
            data.cols = cols;
            data.rows = rows;
            fan_out(&mut data.subscribers, &event)
        };
        warn_slow_subscribers(&session.id, slow);
        Ok(())
    }

    pub async fn kill(&self, session_id: &str) -> Result<(), RemoteError> {
        let session = self.get(session_id).await?;
        Self::terminate_session_processes(&session).await
    }

    pub async fn terminate_workspace(&self, workspace_id: &str) -> Vec<String> {
        let sessions = self
            .inner
            .sessions
            .read()
            .await
            .values()
            .filter(|session| session.workspace_id == workspace_id)
            .cloned()
            .collect::<Vec<_>>();
        self.terminate_sessions(sessions).await
    }

    pub async fn terminate_panes(&self, workspace_id: &str, pane_ids: &[String]) -> Vec<String> {
        let pane_ids = pane_ids
            .iter()
            .map(String::as_str)
            .collect::<std::collections::HashSet<_>>();
        let sessions = self
            .inner
            .sessions
            .read()
            .await
            .values()
            .filter(|session| {
                session.workspace_id == workspace_id && pane_ids.contains(session.pane_id.as_str())
            })
            .cloned()
            .collect::<Vec<_>>();
        self.terminate_sessions(sessions).await
    }

    async fn terminate_sessions(&self, sessions: Vec<Arc<ManagedSession>>) -> Vec<String> {
        // Run independent pane shutdowns concurrently. A process that ignores
        // HUP/TERM can consume the full escalation window, and closing a
        // workspace should not multiply that delay by its pane count.
        let mut termination_tasks = Vec::with_capacity(sessions.len());
        for session in sessions {
            termination_tasks.push(tokio::spawn(async move {
                let id = session.id.clone();
                let result = Self::terminate_session_processes(&session).await;
                (id, session, result)
            }));
        }
        let mut terminated = Vec::new();
        for task in termination_tasks {
            match task.await {
                Ok((_, session, Ok(()))) => terminated.push(session),
                Ok((id, _, Err(error))) => {
                    eprintln!(
                        "yterminal-agent terminate failed session={id}: {}",
                        error.message
                    );
                }
                Err(error) => eprintln!("yterminal-agent terminate task failed: {error}"),
            }
        }

        let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
        loop {
            let mut finished = true;
            for session in &terminated {
                let data = session.data.lock().await;
                if data.state == SessionState::Running || !data.reader_done {
                    finished = false;
                    break;
                }
            }
            if finished || tokio::time::Instant::now() >= deadline {
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        let ids = terminated
            .iter()
            .map(|session| session.id.clone())
            .collect::<Vec<_>>();
        let mut live = self.inner.sessions.write().await;
        for id in &ids {
            live.remove(id);
        }
        ids
    }

    async fn terminate_session_processes(session: &Arc<ManagedSession>) -> Result<(), RemoteError> {
        // Direct KillSession and an overlapping RemoveTab can race. Serialize
        // them so a second request observes the first request's confirmed exit
        // instead of reporting ESRCH as a false failure.
        let _termination = session.termination.lock().await;
        if session.data.lock().await.state != SessionState::Running {
            return Ok(());
        }

        if let Some(process_session) = session.process_session {
            let foreground_pgid = session
                .master
                .lock()
                .ok()
                .and_then(|master| master.process_group_leader());
            return process_session
                .terminate(foreground_pgid)
                .await
                .map_err(|error| RemoteError::new("kill_failed", error));
        }

        // process_id is expected on Unix, but retain portable-pty's own
        // signaller as a compatibility fallback if a platform cannot expose
        // the PTY session leader.
        session
            .killer
            .lock()
            .await
            .kill()
            .map_err(|error| RemoteError::new("kill_failed", error.to_string()))
    }

    pub async fn attach(
        &self,
        client_id: &str,
        session_id: &str,
        after_seq: Option<u64>,
        outgoing: mpsc::Sender<WireMessage>,
    ) -> Result<(), RemoteError> {
        let session = self.get(session_id).await?;
        // Subscribe and snapshot atomically under the lock, then send the
        // finite replay without it. Live output produced meanwhile queues in
        // this subscription and is forwarded only after ReplayEnd.
        let (live_tx, mut live_rx) = mpsc::channel::<WireMessage>(SUBSCRIBER_QUEUE_CAPACITY);
        let (start_tx, start_rx) = oneshot::channel::<()>();
        let forward_outgoing = outgoing.clone();
        let forward_client = client_id.to_string();
        let forwarder = tokio::spawn(async move {
            if start_rx.await.is_err() {
                return;
            }
            while let Some(message) = live_rx.recv().await {
                if send_to_client(&forward_outgoing, message, &forward_client)
                    .await
                    .is_err()
                {
                    break;
                }
            }
        });
        let generation = SUBSCRIBER_GENERATION.fetch_add(1, Ordering::Relaxed);
        let snapshot = {
            let mut data = session.data.lock().await;
            let snapshot = AttachSnapshot {
                journal: data.journal.iter().cloned().collect(),
                head_seq: data.head_seq,
                checkpoint: data.checkpoint.clone(),
                cols: data.cols,
                rows: data.rows,
                exit_code: (data.state == SessionState::Exited)
                    .then(|| data.exit_code.unwrap_or(1)),
            };
            if let Some(previous) = data.subscribers.insert(
                client_id.to_string(),
                Subscriber {
                    generation,
                    tx: live_tx,
                    outgoing: outgoing.clone(),
                    forwarder: forwarder.abort_handle(),
                },
            ) {
                previous.forwarder.abort();
            }
            snapshot
        };
        match self
            .send_replay(&session, client_id, after_seq, &outgoing, snapshot)
            .await
        {
            Ok(()) => {
                let _ = start_tx.send(());
                Ok(())
            }
            Err(error) => {
                let mut data = session.data.lock().await;
                if data
                    .subscribers
                    .get(client_id)
                    .is_some_and(|subscriber| subscriber.generation == generation)
                {
                    if let Some(subscriber) = data.subscribers.remove(client_id) {
                        subscriber.forwarder.abort();
                    }
                }
                Err(error)
            }
        }
    }

    async fn send_replay(
        &self,
        session: &Arc<ManagedSession>,
        client_id: &str,
        after_seq: Option<u64>,
        outgoing: &mpsc::Sender<WireMessage>,
        snapshot: AttachSnapshot,
    ) -> Result<(), RemoteError> {
        let AttachSnapshot {
            journal: memory_journal,
            head_seq,
            checkpoint,
            cols,
            rows,
            exit_code,
        } = snapshot;
        let memory_start = memory_journal
            .first()
            .map(|chunk| chunk.start_seq)
            .unwrap_or(head_seq);
        let checkpoint_seq = checkpoint.as_ref().map(|checkpoint| checkpoint.through_seq);
        let provisional = replay_plan(after_seq, memory_start, head_seq, checkpoint_seq);
        let replay_journal = if provisional.history_truncated {
            match self
                .inner
                .repository
                .load_output_chunks(session.id.clone())
                .await
            {
                Ok(persisted) => extend_journal_backwards(memory_journal, persisted, head_seq),
                Err(error) => {
                    eprintln!(
                        "yterminal-agent journal replay read failed session={}: {error}",
                        session.id
                    );
                    memory_journal
                }
            }
        } else {
            memory_journal
        };
        let journal_start = replay_journal
            .first()
            .map(|chunk| chunk.start_seq)
            .unwrap_or(head_seq);
        let plan = replay_plan(after_seq, journal_start, head_seq, checkpoint_seq);
        if plan.history_truncated {
            send_to_client(
                outgoing,
                WireMessage::Event(EventFrame {
                    body: EventBody::Warning {
                        code: "history_truncated".into(),
                        message: format!(
                            "terminal history before sequence {} is unavailable; replaying the retained tail",
                            plan.base_seq
                        ),
                    },
                }),
                client_id,
            )
            .await?;
        }
        send_to_client(
            outgoing,
            WireMessage::Event(EventFrame {
                body: EventBody::ReplayBegin {
                    session_id: session.id.clone(),
                    reset: plan.reset,
                    base_seq: plan.base_seq,
                    head_seq,
                },
            }),
            client_id,
        )
        .await?;
        if plan.include_checkpoint {
            if let Some(checkpoint) = &checkpoint {
                for chunk in checkpoint.ansi.chunks(MAX_CHECKPOINT_CHUNK_BYTES) {
                    send_to_client(
                        outgoing,
                        WireMessage::Event(EventFrame {
                            body: EventBody::CheckpointChunk {
                                session_id: session.id.clone(),
                                bytes: ByteBuf::from(chunk.to_vec()),
                            },
                        }),
                        client_id,
                    )
                    .await?;
                }
            }
        }
        for chunk in &replay_journal {
            if chunk.end_seq() <= plan.base_seq || chunk.start_seq >= head_seq {
                continue;
            }
            let offset = plan.base_seq.saturating_sub(chunk.start_seq) as usize;
            let bytes = chunk.data[offset.min(chunk.data.len())..].to_vec();
            if bytes.is_empty() {
                continue;
            }
            send_to_client(
                outgoing,
                WireMessage::Event(EventFrame {
                    body: EventBody::Output {
                        session_id: session.id.clone(),
                        start_seq: chunk.start_seq + offset as u64,
                        bytes: ByteBuf::from(bytes),
                    },
                }),
                client_id,
            )
            .await?;
        }
        send_to_client(
            outgoing,
            WireMessage::Event(EventFrame {
                body: EventBody::ReplayEnd {
                    session_id: session.id.clone(),
                    next_seq: head_seq,
                },
            }),
            client_id,
        )
        .await?;
        send_to_client(
            outgoing,
            WireMessage::Event(EventFrame {
                body: EventBody::SizeChanged {
                    session_id: session.id.clone(),
                    cols,
                    rows,
                },
            }),
            client_id,
        )
        .await?;
        if let Some(exit_code) = exit_code {
            send_to_client(
                outgoing,
                WireMessage::Event(EventFrame {
                    body: EventBody::Exited {
                        session_id: session.id.clone(),
                        exit_code,
                    },
                }),
                client_id,
            )
            .await?;
        }
        Ok(())
    }

    pub async fn detach(&self, client_id: &str, session_id: &str) -> Result<(), RemoteError> {
        let session = self.get(session_id).await?;
        if let Some(subscriber) = session.data.lock().await.subscribers.remove(client_id) {
            subscriber.forwarder.abort();
        }
        Ok(())
    }

    pub async fn detach_client(&self, client_id: &str) {
        let sessions = self
            .inner
            .sessions
            .read()
            .await
            .values()
            .cloned()
            .collect::<Vec<_>>();
        for session in sessions {
            if let Some(subscriber) = session.data.lock().await.subscribers.remove(client_id) {
                subscriber.forwarder.abort();
            }
        }
    }

    pub async fn save_checkpoint(
        &self,
        session_id: &str,
        through_seq: u64,
        ansi: Vec<u8>,
    ) -> Result<(), RemoteError> {
        let session = self.get(session_id).await?;
        let ansi: Arc<[u8]> = ansi.into();
        {
            let mut data = session.data.lock().await;
            let previous = data
                .checkpoint
                .as_ref()
                .map(|checkpoint| checkpoint.through_seq)
                .unwrap_or(0);
            if through_seq < previous || through_seq > data.head_seq {
                return Err(RemoteError::new(
                    "invalid_checkpoint_seq",
                    format!(
                        "checkpoint {through_seq}, previous {previous}, head {}",
                        data.head_seq
                    ),
                ));
            }
            data.checkpoint = Some(Checkpoint {
                through_seq,
                ansi: ansi.clone(),
            });
            while data
                .journal
                .front()
                .map(|chunk| chunk.end_seq() <= through_seq)
                .unwrap_or(false)
            {
                if let Some(removed) = data.journal.pop_front() {
                    data.journal_bytes = data.journal_bytes.saturating_sub(removed.data.len());
                }
            }
        }
        self.inner
            .repository
            .save_checkpoint(session.id.clone(), through_seq, ansi)
            .await
            .map_err(|e| RemoteError::new("checkpoint_database_failed", e))
    }
}

fn open_pty_process(
    cols: u16,
    rows: u16,
    file: String,
    args: Vec<String>,
    cwd: Option<String>,
    env: BTreeMap<String, String>,
) -> Result<SpawnedPty, RemoteError> {
    let pair = native_pty_system()
        .openpty(PtySize {
            rows,
            cols,
            pixel_width: 0,
            pixel_height: 0,
        })
        .map_err(|e| RemoteError::new("open_pty_failed", e.to_string()))?;
    let writer = pair
        .master
        .take_writer()
        .map_err(|e| RemoteError::new("open_writer_failed", e.to_string()))?;
    let reader = pair
        .master
        .try_clone_reader()
        .map_err(|e| RemoteError::new("open_reader_failed", e.to_string()))?;

    let shell = if file.trim().is_empty() {
        default_shell()
    } else {
        file
    };
    let mut command = CommandBuilder::new(shell);
    command.args(args);
    if let Some(cwd) = &cwd {
        command.cwd(OsString::from(cwd));
    }
    for (key, value) in &env {
        command.env(OsString::from(key), OsString::from(value));
    }
    command.env_remove("ARGV0");
    command.env("YTERMINAL", "1");
    let child = pair
        .slave
        .spawn_command(command)
        .map_err(|e| RemoteError::new("spawn_failed", e.to_string()))?;
    // The child holds its own copies of the slave descriptor. Linux reports
    // EOF on the master only after every slave fd is closed, so a daemon-held
    // slave kept each reader thread alive forever and made closing a pane wait
    // out the termination deadline.
    drop(pair.slave);
    let pid = child.process_id();
    let process_session = pid.and_then(PtyProcessSession::from_root);
    let killer = child.clone_killer();
    Ok(SpawnedPty {
        master: pair.master,
        writer,
        reader,
        child,
        killer,
        pid,
        process_session,
    })
}

/// Queue one event for every subscriber; return the connections of those that
/// fell behind. They are dropped from the stream (aborting their forwarders)
/// and must re-attach from their last parsed sequence.
fn fan_out(
    subscribers: &mut HashMap<String, Subscriber>,
    message: &WireMessage,
) -> Vec<mpsc::Sender<WireMessage>> {
    let mut slow = Vec::new();
    subscribers.retain(|_, subscriber| match subscriber.tx.try_send(message.clone()) {
        Ok(()) => true,
        Err(mpsc::error::TrySendError::Full(_)) => {
            subscriber.forwarder.abort();
            slow.push(subscriber.outgoing.clone());
            false
        }
        Err(mpsc::error::TrySendError::Closed(_)) => false,
    });
    slow
}

fn warn_slow_subscribers(session_id: &str, slow: Vec<mpsc::Sender<WireMessage>>) {
    for outgoing in slow {
        let session_id = session_id.to_string();
        tokio::spawn(async move {
            let _ = tokio::time::timeout(
                SUBSCRIBER_SEND_TIMEOUT,
                outgoing.send(WireMessage::Event(EventFrame {
                    body: EventBody::Warning {
                        code: "slow_client_detached".into(),
                        message: format!("terminal stream {session_id} fell behind; reconnecting"),
                    },
                })),
            )
            .await;
        });
    }
}

fn cwd_worker(
    repository: Arc<AgentRepository>,
    receiver: std_mpsc::Receiver<CwdWork>,
    updates: broadcast::Sender<WorkspaceUpdate>,
) {
    while let Ok(first) = receiver.recv() {
        // Coalesce a burst (e.g. many panes restoring at once) so each pane
        // writes only its newest cwd.
        let mut latest = vec![first];
        while let Ok(work) = receiver.try_recv() {
            latest.push(work);
        }
        let mut by_pane: HashMap<(String, String), String> = HashMap::new();
        for work in latest {
            by_pane.insert((work.workspace_id, work.pane_id), work.cwd);
        }
        for ((workspace_id, pane_id), cwd) in by_pane {
            if let Some(workspace) = apply_cwd_update(&repository, &workspace_id, &pane_id, cwd) {
                let _ = updates.send(WorkspaceUpdate::Document(workspace));
            }
        }
    }
}

fn observe_host_state(
    repository: &AgentRepository,
    input: HostObservationInput,
    all: &[RemoteProcessInfo],
) -> Result<(ObservedHostState, Option<WorkspaceDocument>), String> {
    let HostObservationInput {
        workspace_id,
        pane_id,
        pid,
        recent_submits,
        cached_pid,
        cached_agent,
        osc_cwd_seen,
        agent_title,
        foreground_pgid,
        allow_session_lookup,
    } = input;
    let process_cwd = (!osc_cwd_seen)
        .then(|| host_services::process_cwd(pid).ok())
        .flatten();
    let processes = host_services::process_tree_in(pid, all);
    let (detected, foreground) =
        host_services::terminal_agent(&processes, foreground_pgid, cached_pid);
    let current = repository
        .get_workspace(&workspace_id)
        .map_err(|error| error.to_string())?;
    let mut session_lookup = SessionLookup::NotNeeded;
    let agent = detected.as_ref().map(|(kind, agent_pid)| {
        let mut agent = cached_agent
            .filter(|agent| cached_pid == Some(*agent_pid) && agent.kind == *kind)
            .unwrap_or_else(|| PaneAgentSummary {
                instance_id: Some(Uuid::new_v4().to_string()),
                kind: kind.clone(),
                command: recent_submits
                    .iter()
                    .rev()
                    .find(|token| token_matches_kind(token, kind))
                    .cloned()
                    .unwrap_or_else(|| kind.clone()),
                session_id: String::new(),
            });
        if agent.session_id.is_empty() && allow_session_lookup {
            agent.session_id =
                host_services::resolve_agent_session_in(kind, *agent_pid, all).unwrap_or_default();
            session_lookup = if agent.session_id.is_empty() {
                SessionLookup::Missing
            } else {
                SessionLookup::Found
            };
        }
        agent
    });
    let mut operations = Vec::new();
    // OSC 7 already records the interactive shell inside tmux. Keep that cwd
    // instead of replacing it with the outer PTY's cwd.
    if let (Some(cwd), Some(tab_id)) = (
        (!osc_cwd_seen).then_some(process_cwd).flatten(),
        current.tab_id_for_pane(&pane_id),
    ) {
        operations.push(WorkspaceOperation::UpdatePaneCwd {
            tab_id,
            pane_id: pane_id.clone(),
            cwd,
        });
    }
    operations.push(WorkspaceOperation::SetPaneAgent {
        pane_id,
        agent: agent.clone(),
    });
    let status = agent.as_ref().map(|agent| {
        if !foreground {
            "background"
        } else if detected.as_ref().map(|(_, pid)| *pid) == cached_pid {
            title_status(&agent.kind, agent_title.as_deref().unwrap_or_default())
        } else {
            "unknown"
        }
        .to_string()
    });
    let workspace = apply_internal_operations(repository, &workspace_id, current, operations);
    Ok((
        ObservedHostState {
            detected_pid: detected.map(|(_, pid)| pid),
            agent,
            status,
            session_lookup,
        },
        workspace,
    ))
}

fn apply_cwd_update(
    repository: &AgentRepository,
    workspace_id: &str,
    pane_id: &str,
    cwd: String,
) -> Option<WorkspaceDocument> {
    let current = repository.get_workspace(workspace_id).ok()?;
    let operation = WorkspaceOperation::UpdatePaneCwd {
        tab_id: current.tab_id_for_pane(pane_id)?,
        pane_id: pane_id.to_string(),
        cwd,
    };
    apply_internal_operations(repository, workspace_id, current, vec![operation])
}

fn apply_internal_operations(
    repository: &AgentRepository,
    workspace_id: &str,
    mut current: WorkspaceDocument,
    operations: Vec<WorkspaceOperation>,
) -> Option<WorkspaceDocument> {
    let mut changed = false;
    for operation in operations {
        let mut preview = current.clone();
        preview.apply(operation.clone()).ok()?;
        if preview == current {
            continue;
        }
        current = repository
            .apply_workspace_operation_internal(workspace_id, operation)
            .ok()?;
        changed = true;
    }
    changed.then_some(current)
}

fn record_input(data: &mut SessionData, bytes: &[u8]) {
    track_input(&mut data.input_line, &mut data.recent_submits, bytes);
}

fn track_input(input_line: &mut String, recent_submits: &mut VecDeque<String>, bytes: &[u8]) {
    let chunk = String::from_utf8_lossy(bytes)
        .replace("\u{1b}[200~", "")
        .replace("\u{1b}[201~", "");
    let chars = chunk.chars().collect::<Vec<_>>();
    let mut index = 0;
    while index < chars.len() {
        let ch = chars[index];
        match ch {
            '\r' | '\n' => {
                let token = input_line
                    .split_whitespace()
                    .next()
                    .unwrap_or_default()
                    .to_string();
                input_line.clear();
                if !token.is_empty() {
                    recent_submits.push_back(token);
                    while recent_submits.len() > 16 {
                        recent_submits.pop_front();
                    }
                }
            }
            '\u{7f}' | '\u{8}' => {
                input_line.pop();
            }
            '\u{15}' | '\u{3}' | '\u{4}' => input_line.clear(),
            '\u{1b}' => {
                if matches!(chars.get(index + 1), Some('[' | 'O')) {
                    index += 1;
                    while index + 1 < chars.len() {
                        index += 1;
                        if ('@'..='~').contains(&chars[index]) {
                            break;
                        }
                    }
                }
            }
            control if control.is_control() => {}
            printable => {
                input_line.push(printable);
                if input_line.len() > 64 * 1024 {
                    input_line.clear();
                }
            }
        }
        index += 1;
    }
}

fn token_matches_kind(token: &str, kind: &str) -> bool {
    token
        .rsplit(['/', '\\'])
        .next()
        .unwrap_or(token)
        .to_ascii_lowercase()
        .contains(kind)
}

async fn send_to_client(
    outgoing: &mpsc::Sender<WireMessage>,
    message: WireMessage,
    client_id: &str,
) -> Result<(), RemoteError> {
    match tokio::time::timeout(SUBSCRIBER_SEND_TIMEOUT, outgoing.send(message)).await {
        Ok(Ok(())) => Ok(()),
        Ok(Err(_)) => Err(RemoteError::new("client_disconnected", client_id)),
        Err(_) => Err(RemoteError::retryable("client_too_slow", client_id)),
    }
}

fn writer_loop(
    mut writer: Box<dyn std::io::Write + Send>,
    mut receiver: mpsc::UnboundedReceiver<Vec<u8>>,
    pending_bytes: Arc<AtomicUsize>,
) {
    while let Some(data) = receiver.blocking_recv() {
        let result = writer.write_all(&data);
        pending_bytes.fetch_sub(data.len(), Ordering::AcqRel);
        if let Err(e) = result {
            eprintln!("yterminal-agent pty write failed: {e}");
            break;
        }
    }
}

fn reader_loop(mut reader: Box<dyn std::io::Read + Send>, sender: mpsc::Sender<ReadEvent>) {
    let mut buffer = vec![0u8; READ_CHUNK];
    loop {
        match reader.read(&mut buffer) {
            Ok(0) => {
                let _ = sender.blocking_send(ReadEvent::Eof);
                break;
            }
            Ok(read) => {
                if sender
                    .blocking_send(ReadEvent::Data(buffer[..read].to_vec()))
                    .is_err()
                {
                    break;
                }
            }
            Err(error) => {
                let _ = sender.blocking_send(ReadEvent::Error(error.to_string()));
                break;
            }
        }
    }
}

fn default_shell() -> String {
    std::env::var("SHELL")
        .ok()
        .filter(|shell| !shell.trim().is_empty())
        .or_else(|| {
            ["/bin/zsh", "/bin/bash", "/bin/sh"]
                .into_iter()
                .find(|candidate| std::path::Path::new(candidate).exists())
                .map(str::to_string)
        })
        .unwrap_or_else(|| "/bin/sh".into())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::workspace::TabDocument;

    #[test]
    fn replay_uses_only_a_checkpoint_that_connects_to_the_retained_journal() {
        assert_eq!(
            replay_plan(None, 100, 200, Some(100)),
            ReplayPlan {
                reset: true,
                base_seq: 100,
                include_checkpoint: true,
                history_truncated: false,
            }
        );
        assert_eq!(
            replay_plan(None, 150, 200, Some(100)),
            ReplayPlan {
                reset: true,
                base_seq: 150,
                include_checkpoint: false,
                history_truncated: true,
            }
        );
    }

    #[test]
    fn replay_resumes_only_from_a_sequence_still_in_the_journal() {
        assert_eq!(
            replay_plan(Some(175), 150, 200, Some(100)),
            ReplayPlan {
                reset: false,
                base_seq: 175,
                include_checkpoint: false,
                history_truncated: false,
            }
        );
        assert!(replay_plan(Some(201), 150, 200, None).history_truncated);
        assert_eq!(
            replay_plan(None, 0, 10, None),
            ReplayPlan {
                reset: true,
                base_seq: 0,
                include_checkpoint: false,
                history_truncated: false,
            }
        );
    }

    #[test]
    fn persisted_journal_extends_only_the_contiguous_memory_tail() {
        let retained = vec![OutputChunk {
            start_seq: 6,
            data: b"ghi".as_slice().into(),
        }];
        let complete = extend_journal_backwards(
            retained.clone(),
            vec![
                PersistedOutputChunk {
                    start_seq: 0,
                    data: b"abc".to_vec(),
                },
                PersistedOutputChunk {
                    start_seq: 3,
                    data: b"def".to_vec(),
                },
            ],
            9,
        );
        assert_eq!(complete.first().unwrap().start_seq, 0);
        assert_eq!(
            complete
                .iter()
                .flat_map(|chunk| chunk.data.iter().copied())
                .collect::<Vec<_>>(),
            b"abcdefghi"
        );

        let gap = extend_journal_backwards(
            retained,
            vec![PersistedOutputChunk {
                start_seq: 0,
                data: b"abc".to_vec(),
            }],
            9,
        );
        assert_eq!(gap.first().unwrap().start_seq, 6);
    }

    #[test]
    fn daemon_input_tracker_keeps_recent_literal_launch_tokens() {
        let mut line = String::new();
        let mut recent = VecDeque::new();
        track_input(&mut line, &mut recent, b"claude-yolo --flag\r");
        track_input(&mut line, &mut recent, b"codx\x7fex resume\r");
        track_input(&mut line, &mut recent, b"ignored\x15opencode\r");
        assert_eq!(
            recent.into_iter().collect::<Vec<_>>(),
            vec!["claude-yolo", "codex", "opencode"]
        );
    }

    fn document() -> WorkspaceDocument {
        WorkspaceDocument {
            id: "w".into(),
            revision: 3,
            name: "Work".into(),
            icon: None,
            tabs: vec![TabDocument {
                id: "t".into(),
                name: "shell".into(),
                custom_name: None,
                icon: None,
                cwd: "/tmp".into(),
                root: PaneTree::Leaf {
                    id: "p".into(),
                    cwd: "/tmp".into(),
                    session_id: None,
                    agent: None,
                    // A value persisted by an older daemon must not be served.
                    runtime_status: Some("working".into()),
                    runtime_title: Some("stale".into()),
                },
                file: None,
            }],
        }
    }

    #[test]
    fn runtime_overlay_coalesces_changes_and_decorates_documents() {
        let mut overlay = RuntimeOverlay::default();
        assert!(overlay.update("w", "p", |runtime| runtime.title = Some("⠋ a".into())));
        assert!(overlay.update("w", "p", |runtime| runtime.title = Some("⠙ a".into())));
        assert!(!overlay.update("w", "p", |runtime| runtime.title = Some("⠙ a".into())));
        assert!(overlay.update("w", "p", |runtime| runtime.status = Some("working".into())));
        let batches = overlay.take_dirty();
        assert_eq!(
            batches,
            vec![(
                "w".to_string(),
                vec![PaneRuntimeUpdate {
                    pane_id: "p".into(),
                    title: Some("⠙ a".into()),
                    status: Some("working".into()),
                }]
            )]
        );
        assert!(overlay.take_dirty().is_empty());

        let mut decorated = document();
        overlay.decorate(&mut decorated);
        assert!(matches!(
            decorated.tabs[0].root,
            PaneTree::Leaf { ref runtime_title, ref runtime_status, .. }
                if runtime_title.as_deref() == Some("⠙ a") && runtime_status.as_deref() == Some("working")
        ));
        assert_eq!(decorated.revision, 3);

        overlay.forget_panes("w", &["p".into()]);
        let mut cleared = document();
        overlay.decorate(&mut cleared);
        assert!(matches!(
            cleared.tabs[0].root,
            PaneTree::Leaf { ref runtime_title, ref runtime_status, .. }
                if runtime_title.is_none() && runtime_status.is_none()
        ));
    }

    #[test]
    fn clearing_runtime_reports_the_cleared_pane() {
        let mut overlay = RuntimeOverlay::default();
        overlay.update("w", "p", |runtime| runtime.title = Some("vim".into()));
        overlay.take_dirty();
        assert!(overlay.update("w", "p", |runtime| runtime.title = None));
        assert_eq!(
            overlay.take_dirty(),
            vec![(
                "w".to_string(),
                vec![PaneRuntimeUpdate {
                    pane_id: "p".into(),
                    title: None,
                    status: None,
                }]
            )]
        );
        assert!(overlay.panes.is_empty());
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn closing_the_shell_reaches_eof_promptly() {
        let spawned = tokio::task::spawn_blocking(|| {
            open_pty_process(
                80,
                24,
                "/bin/sh".into(),
                vec!["-c".into(), "exit 0".into()],
                None,
                BTreeMap::new(),
            )
        })
        .await
        .unwrap()
        .map_err(|error| error.message)
        .unwrap();
        let SpawnedPty {
            mut reader,
            mut child,
            master,
            ..
        } = spawned;
        let read = tokio::task::spawn_blocking(move || {
            use std::io::Read;
            let mut sink = Vec::new();
            let _ = reader.read_to_end(&mut sink);
        });
        tokio::time::timeout(Duration::from_secs(5), read)
            .await
            .expect("master reached EOF after the shell exited")
            .unwrap();
        let _ = child.wait();
        drop(master);
    }
}
