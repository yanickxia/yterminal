use crate::workspace::{PaneTree, WorkspaceDocument, WorkspaceOperation};
use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use tokio::sync::{mpsc, oneshot};
use uuid::Uuid;

const MAX_DISK_JOURNAL_BYTES: u64 = 64 * 1024 * 1024;
const JOURNAL_QUEUE_CAPACITY: usize = 4096;
/// Appends drained from the queue and committed in one transaction.
const JOURNAL_BATCH_MAX: usize = 512;
/// Without a GUI to write a fresh checkpoint, each hot-restart would inherit
/// the previous inheritance plus its tail; keep only the newest bytes.
const MAX_INHERITED_BYTES: usize = 32 * 1024 * 1024;
/// SQLite reuses rather than truncates the WAL file after a checkpoint, so a
/// single output burst could otherwise pin its peak size on disk forever.
const WAL_SIZE_LIMIT_BYTES: i64 = 16 * 1024 * 1024;
/// Pages released per incremental vacuum after a purge (16 MiB at 4 KiB).
const INCREMENTAL_VACUUM_PAGES: i64 = 4096;

#[derive(Debug)]
pub enum WorkspaceRepoError {
    NotFound(String),
    AlreadyExists(String),
    RevisionConflict { expected: u64, actual: u64 },
    Invalid(String),
    Database(String),
}

impl std::fmt::Display for WorkspaceRepoError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::NotFound(id) => write!(f, "workspace not found: {id}"),
            Self::AlreadyExists(id) => write!(f, "workspace already exists: {id}"),
            Self::RevisionConflict { expected, actual } => {
                write!(
                    f,
                    "workspace revision conflict: expected {expected}, actual {actual}"
                )
            }
            Self::Invalid(message) => write!(f, "invalid workspace: {message}"),
            Self::Database(message) => write!(f, "workspace database: {message}"),
        }
    }
}

impl std::error::Error for WorkspaceRepoError {}

enum JournalOp {
    Append(JournalAppend),
    Checkpoint {
        session_id: String,
        through_seq: u64,
        ansi: Arc<[u8]>,
        reply: oneshot::Sender<Result<(), String>>,
    },
    LoadOutput {
        session_id: String,
        reply: oneshot::Sender<Result<Vec<PersistedOutputChunk>, String>>,
    },
    LoadPaneInheritance {
        workspace_id: String,
        pane_id: String,
        exclude_session_id: String,
        reply: oneshot::Sender<Result<Option<PaneInheritance>, String>>,
    },
    PurgeSessions {
        session_ids: Vec<String>,
        reply: oneshot::Sender<Result<(), String>>,
    },
    PurgePanes {
        workspace_id: String,
        pane_ids: Vec<String>,
        reply: oneshot::Sender<Result<(), String>>,
    },
    PurgeWorkspace {
        workspace_id: String,
        reply: oneshot::Sender<Result<(), String>>,
    },
    PurgePaneHistory {
        workspace_id: String,
        pane_id: String,
        keep_session_id: String,
        reply: oneshot::Sender<Result<(), String>>,
    },
    Flush {
        reply: oneshot::Sender<Result<(), String>>,
    },
}

struct JournalAppend {
    session_id: String,
    start_seq: u64,
    end_seq: u64,
    data: Arc<[u8]>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PersistedOutputChunk {
    pub start_seq: u64,
    pub data: Vec<u8>,
}

/// The scrollback a freshly respawned pane inherits from its predecessor after a
/// hot-restart: the previous session's checkpoint ANSI and the sequence it
/// covered through. Seeding a new session with this makes an `after_seq=None`
/// attach replay the prior screen before live output.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PaneInheritance {
    pub through_seq: u64,
    pub ansi: Vec<u8>,
}

pub struct AgentRepository {
    path: PathBuf,
    conn: Mutex<Connection>,
    journal_tx: mpsc::Sender<JournalOp>,
    journal_dropped_chunks: AtomicU64,
}

pub struct RepositoryDiagnostics {
    pub database_bytes: u64,
    pub journal_bytes: u64,
    pub checkpoint_bytes: u64,
    pub dropped_journal_chunks: u64,
}

impl AgentRepository {
    pub fn open(path: impl AsRef<Path>) -> Result<Self, String> {
        let path = path.as_ref().to_path_buf();
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent)
                .map_err(|e| format!("create agent data dir {}: {e}", parent.display()))?;
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                let _ = std::fs::set_permissions(parent, std::fs::Permissions::from_mode(0o700));
            }
        }
        let conn = open_connection(&path)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600));
        }
        init_schema(&conn)?;
        // A daemon restart cannot recover the old PTY master. Preserve its
        // checkpoint, but never advertise a stale pid as running.
        conn.execute(
            "UPDATE sessions SET state = 'lost', updated_at = ?1 WHERE state = 'running'",
            params![now_millis()],
        )
        .map_err(|e| e.to_string())?;
        let mut conn = conn;
        if let Err(error) = collect_garbage(&mut conn) {
            eprintln!("yterminal-agent session cleanup failed: {error}");
        }
        if let Err(error) = compact(&conn) {
            eprintln!("yterminal-agent database compaction failed: {error}");
        }

        let (journal_tx, journal_rx) = mpsc::channel(JOURNAL_QUEUE_CAPACITY);
        let writer_path = path.clone();
        std::thread::Builder::new()
            .name("yterminal-agent-journal".into())
            .spawn(move || journal_writer(writer_path, journal_rx))
            .map_err(|e| format!("spawn journal writer: {e}"))?;

        Ok(Self {
            path,
            conn: Mutex::new(conn),
            journal_tx,
            journal_dropped_chunks: AtomicU64::new(0),
        })
    }

    pub fn path(&self) -> &Path {
        &self.path
    }

    pub fn device_id(&self) -> Result<String, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        if let Some(id) = conn
            .query_row(
                "SELECT value FROM meta WHERE key = 'device_id'",
                [],
                |row| row.get::<_, String>(0),
            )
            .optional()
            .map_err(|e| e.to_string())?
        {
            return Ok(id);
        }
        let id = Uuid::new_v4().to_string();
        conn.execute(
            "INSERT INTO meta(key, value) VALUES ('device_id', ?1)",
            params![id],
        )
        .map_err(|e| e.to_string())?;
        Ok(id)
    }

    #[allow(clippy::too_many_arguments)]
    pub fn record_session_spawn(
        &self,
        session_id: &str,
        workspace_id: &str,
        pane_id: &str,
        pid: Option<u32>,
        cwd: Option<&str>,
        cols: u16,
        rows: u16,
    ) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.execute(
            "INSERT OR REPLACE INTO sessions
             (id, workspace_id, pane_id, state, pid, cwd, cols, rows, head_seq, exit_code, created_at, updated_at)
             VALUES (?1, ?2, ?3, 'running', ?4, ?5, ?6, ?7, 0, NULL, ?8, ?8)",
            params![
                session_id,
                workspace_id,
                pane_id,
                pid,
                cwd,
                cols as u32,
                rows as u32,
                now_millis()
            ],
        )
        .map_err(|e| e.to_string())?;
        Ok(())
    }

    pub fn enqueue_output(
        &self,
        session_id: String,
        start_seq: u64,
        data: Arc<[u8]>,
    ) -> Result<(), String> {
        let end_seq = start_seq.saturating_add(data.len() as u64);
        let result = self.journal_tx.try_send(JournalOp::Append(JournalAppend {
            session_id,
            start_seq,
            end_seq,
            data,
        }));
        if let Err(error) = result {
            let dropped = self.journal_dropped_chunks.fetch_add(1, Ordering::Relaxed) + 1;
            // The disk journal now has a gap; a later replay reports it as
            // history_truncated instead of stitching across it.
            if dropped == 1 || dropped.is_multiple_of(1024) {
                eprintln!("yterminal-agent journal queue full; dropped {dropped} chunk(s)");
            }
            return Err(format!("journal queue unavailable: {error}"));
        }
        Ok(())
    }

    pub async fn save_checkpoint(
        &self,
        session_id: String,
        through_seq: u64,
        ansi: Arc<[u8]>,
    ) -> Result<(), String> {
        let (reply, wait) = oneshot::channel();
        self.journal_tx
            .send(JournalOp::Checkpoint {
                session_id,
                through_seq,
                ansi,
                reply,
            })
            .await
            .map_err(|_| "journal writer stopped".to_string())?;
        wait.await
            .map_err(|_| "journal checkpoint writer stopped".to_string())?
    }

    /// Read the retained on-disk journal after all append operations queued
    /// before this call. Routing the read through the writer thread gives an
    /// attach a stable prefix even while PTY output is arriving concurrently.
    pub async fn load_output_chunks(
        &self,
        session_id: String,
    ) -> Result<Vec<PersistedOutputChunk>, String> {
        let (reply, wait) = oneshot::channel();
        self.journal_tx
            .send(JournalOp::LoadOutput { session_id, reply })
            .await
            .map_err(|_| "journal writer stopped".to_string())?;
        wait.await
            .map_err(|_| "journal replay reader stopped".to_string())?
    }

    /// The most recent checkpoint for `(workspace_id, pane_id)` belonging to any
    /// session other than `exclude_session_id`. Used at spawn time so a pane
    /// respawned after a hot-restart inherits its predecessor's scrollback.
    pub async fn load_pane_inheritance(
        &self,
        workspace_id: String,
        pane_id: String,
        exclude_session_id: String,
    ) -> Result<Option<PaneInheritance>, String> {
        let (reply, wait) = oneshot::channel();
        self.journal_tx
            .send(JournalOp::LoadPaneInheritance {
                workspace_id,
                pane_id,
                exclude_session_id,
                reply,
            })
            .await
            .map_err(|_| "journal writer stopped".to_string())?;
        wait.await
            .map_err(|_| "journal inheritance reader stopped".to_string())?
    }

    pub async fn purge_sessions(&self, session_ids: Vec<String>) -> Result<(), String> {
        if session_ids.is_empty() {
            return Ok(());
        }
        let (reply, wait) = oneshot::channel();
        self.journal_tx
            .send(JournalOp::PurgeSessions { session_ids, reply })
            .await
            .map_err(|_| "journal writer stopped".to_string())?;
        wait.await
            .map_err(|_| "journal purge writer stopped".to_string())?
    }

    pub async fn purge_panes(
        &self,
        workspace_id: String,
        pane_ids: Vec<String>,
    ) -> Result<(), String> {
        if pane_ids.is_empty() {
            return Ok(());
        }
        let (reply, wait) = oneshot::channel();
        self.journal_tx
            .send(JournalOp::PurgePanes {
                workspace_id,
                pane_ids,
                reply,
            })
            .await
            .map_err(|_| "journal writer stopped".to_string())?;
        wait.await
            .map_err(|_| "journal pane purge writer stopped".to_string())?
    }

    pub async fn purge_workspace(&self, workspace_id: String) -> Result<(), String> {
        let (reply, wait) = oneshot::channel();
        self.journal_tx
            .send(JournalOp::PurgeWorkspace {
                workspace_id,
                reply,
            })
            .await
            .map_err(|_| "journal writer stopped".to_string())?;
        wait.await
            .map_err(|_| "journal workspace purge writer stopped".to_string())?
    }

    /// Remove every other session of a pane once `keep_session_id` has
    /// inherited its screen. Without this each restart left a full journal
    /// and checkpoint behind until the pane itself was closed.
    pub async fn purge_pane_history(
        &self,
        workspace_id: String,
        pane_id: String,
        keep_session_id: String,
    ) -> Result<(), String> {
        let (reply, wait) = oneshot::channel();
        self.journal_tx
            .send(JournalOp::PurgePaneHistory {
                workspace_id,
                pane_id,
                keep_session_id,
                reply,
            })
            .await
            .map_err(|_| "journal writer stopped".to_string())?;
        wait.await
            .map_err(|_| "journal pane history writer stopped".to_string())?
    }

    /// Wait until every journal write queued before this call is committed.
    pub async fn flush(&self) -> Result<(), String> {
        let (reply, wait) = oneshot::channel();
        self.journal_tx
            .send(JournalOp::Flush { reply })
            .await
            .map_err(|_| "journal writer stopped".to_string())?;
        wait.await
            .map_err(|_| "journal flush writer stopped".to_string())?
    }

    pub fn mark_exit(&self, session_id: &str, exit_code: u32) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.execute(
            "UPDATE sessions SET state='exited', exit_code=?2, updated_at=?3 WHERE id=?1",
            params![session_id, exit_code, now_millis()],
        )
        .map_err(|e| e.to_string())?;
        Ok(())
    }

    pub fn diagnostics(&self) -> Result<RepositoryDiagnostics, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let journal_bytes = conn
            .query_row(
                "SELECT COALESCE(SUM(length(data)), 0) FROM output_chunks",
                [],
                |row| row.get::<_, u64>(0),
            )
            .map_err(|e| e.to_string())?;
        let checkpoint_bytes = conn
            .query_row(
                "SELECT COALESCE(SUM(length(ansi)), 0) FROM checkpoints",
                [],
                |row| row.get::<_, u64>(0),
            )
            .map_err(|e| e.to_string())?;
        let database_bytes = [
            self.path.clone(),
            self.path.with_extension("db-wal"),
            self.path.with_extension("db-shm"),
        ]
        .into_iter()
        .filter_map(|path| std::fs::metadata(path).ok())
        .map(|metadata| metadata.len())
        .sum();
        Ok(RepositoryDiagnostics {
            database_bytes,
            journal_bytes,
            checkpoint_bytes,
            dropped_journal_chunks: self.journal_dropped_chunks.load(Ordering::Relaxed),
        })
    }

    pub fn list_workspaces(&self) -> Result<Vec<WorkspaceDocument>, WorkspaceRepoError> {
        let conn = self
            .conn
            .lock()
            .map_err(|e| WorkspaceRepoError::Database(e.to_string()))?;
        let mut statement = conn
            .prepare("SELECT document_json FROM workspaces ORDER BY updated_at, id")
            .map_err(|e| WorkspaceRepoError::Database(e.to_string()))?;
        let rows = statement
            .query_map([], |row| row.get::<_, String>(0))
            .map_err(|e| WorkspaceRepoError::Database(e.to_string()))?;
        let mut workspaces = Vec::new();
        for row in rows {
            let json = row.map_err(|e| WorkspaceRepoError::Database(e.to_string()))?;
            workspaces.push(
                serde_json::from_str(&json)
                    .map_err(|e| WorkspaceRepoError::Database(e.to_string()))?,
            );
        }
        Ok(workspaces)
    }

    pub fn get_workspace(
        &self,
        workspace_id: &str,
    ) -> Result<WorkspaceDocument, WorkspaceRepoError> {
        let conn = self
            .conn
            .lock()
            .map_err(|e| WorkspaceRepoError::Database(e.to_string()))?;
        load_workspace(&conn, workspace_id)
    }

    pub fn import_workspaces(
        &self,
        mut workspaces: Vec<WorkspaceDocument>,
    ) -> Result<Vec<WorkspaceDocument>, WorkspaceRepoError> {
        let mut conn = self
            .conn
            .lock()
            .map_err(|e| WorkspaceRepoError::Database(e.to_string()))?;
        let tx = conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(|e| WorkspaceRepoError::Database(e.to_string()))?;
        for workspace in &mut workspaces {
            workspace.validate().map_err(WorkspaceRepoError::Invalid)?;
            if workspace.revision == 0 {
                workspace.revision = 1;
            }
            let json = serde_json::to_string(workspace)
                .map_err(|e| WorkspaceRepoError::Database(e.to_string()))?;
            // Existing agent state wins: import is an idempotent one-time
            // migration, never a last-write-wins overwrite on every startup.
            tx.execute(
                "INSERT OR IGNORE INTO workspaces(id, revision, document_json, updated_at)
                 VALUES (?1, ?2, ?3, ?4)",
                params![workspace.id, workspace.revision, json, now_millis()],
            )
            .map_err(|e| WorkspaceRepoError::Database(e.to_string()))?;
        }
        tx.commit()
            .map_err(|e| WorkspaceRepoError::Database(e.to_string()))?;
        // `list_workspaces` locks the same connection; release the transaction
        // guard explicitly instead of relying on end-of-scope drop.
        drop(conn);
        self.list_workspaces()
    }

    pub fn create_workspace(
        &self,
        mut workspace: WorkspaceDocument,
    ) -> Result<WorkspaceDocument, WorkspaceRepoError> {
        workspace.validate().map_err(WorkspaceRepoError::Invalid)?;
        workspace.revision = 1;
        let json = serde_json::to_string(&workspace)
            .map_err(|e| WorkspaceRepoError::Database(e.to_string()))?;
        let conn = self
            .conn
            .lock()
            .map_err(|e| WorkspaceRepoError::Database(e.to_string()))?;
        match conn.execute(
            "INSERT INTO workspaces(id, revision, document_json, updated_at)
             VALUES (?1, ?2, ?3, ?4)",
            params![workspace.id, workspace.revision, json, now_millis()],
        ) {
            Ok(_) => Ok(workspace),
            Err(error) if error.to_string().contains("UNIQUE constraint") => {
                Err(WorkspaceRepoError::AlreadyExists(workspace.id))
            }
            Err(error) => Err(WorkspaceRepoError::Database(error.to_string())),
        }
    }

    pub fn apply_workspace_operation(
        &self,
        workspace_id: &str,
        base_revision: u64,
        operation: WorkspaceOperation,
    ) -> Result<WorkspaceDocument, WorkspaceRepoError> {
        self.apply_workspace_operation_inner(workspace_id, Some(base_revision), operation)
    }

    pub fn apply_workspace_operation_internal(
        &self,
        workspace_id: &str,
        operation: WorkspaceOperation,
    ) -> Result<WorkspaceDocument, WorkspaceRepoError> {
        self.apply_workspace_operation_inner(workspace_id, None, operation)
    }

    fn apply_workspace_operation_inner(
        &self,
        workspace_id: &str,
        base_revision: Option<u64>,
        operation: WorkspaceOperation,
    ) -> Result<WorkspaceDocument, WorkspaceRepoError> {
        let mut conn = self
            .conn
            .lock()
            .map_err(|e| WorkspaceRepoError::Database(e.to_string()))?;
        // BEGIN IMMEDIATE, not the default DEFERRED. This is a read-modify-write
        // (load_workspace then UPDATE). A deferred transaction takes the write
        // lock only at the UPDATE, and in WAL mode a read→write upgrade that
        // collides with the journal writer's connection returns SQLITE_BUSY
        // *without* honoring busy_timeout — surfacing as "database is locked"
        // and (historically) a silently dropped BindSession on a busy daemon.
        // Acquiring the write lock up front lets busy_timeout wait out the
        // journal writer's short transaction instead.
        let tx = conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(|e| WorkspaceRepoError::Database(e.to_string()))?;
        let mut workspace = load_workspace(&tx, workspace_id)?;
        if let Some(expected) = base_revision {
            if workspace.revision != expected {
                return Err(WorkspaceRepoError::RevisionConflict {
                    expected,
                    actual: workspace.revision,
                });
            }
        }
        let before = workspace.clone();
        workspace
            .apply(operation)
            .map_err(WorkspaceRepoError::Invalid)?;
        if workspace == before {
            return Ok(workspace);
        }
        workspace.revision = workspace.revision.saturating_add(1);
        let json = serde_json::to_string(&workspace)
            .map_err(|e| WorkspaceRepoError::Database(e.to_string()))?;
        tx.execute(
            "UPDATE workspaces SET revision=?2, document_json=?3, updated_at=?4 WHERE id=?1",
            params![workspace.id, workspace.revision, json, now_millis()],
        )
        .map_err(|e| WorkspaceRepoError::Database(e.to_string()))?;
        tx.commit()
            .map_err(|e| WorkspaceRepoError::Database(e.to_string()))?;
        Ok(workspace)
    }

    pub fn delete_workspace(&self, workspace_id: &str) -> Result<(), WorkspaceRepoError> {
        let conn = self
            .conn
            .lock()
            .map_err(|e| WorkspaceRepoError::Database(e.to_string()))?;
        let changed = conn
            .execute("DELETE FROM workspaces WHERE id=?1", params![workspace_id])
            .map_err(|e| WorkspaceRepoError::Database(e.to_string()))?;
        if changed == 0 {
            return Err(WorkspaceRepoError::NotFound(workspace_id.into()));
        }
        Ok(())
    }
}

fn load_workspace(
    conn: &Connection,
    workspace_id: &str,
) -> Result<WorkspaceDocument, WorkspaceRepoError> {
    let json = conn
        .query_row(
            "SELECT document_json FROM workspaces WHERE id=?1",
            params![workspace_id],
            |row| row.get::<_, String>(0),
        )
        .optional()
        .map_err(|e| WorkspaceRepoError::Database(e.to_string()))?
        .ok_or_else(|| WorkspaceRepoError::NotFound(workspace_id.into()))?;
    serde_json::from_str(&json).map_err(|e| WorkspaceRepoError::Database(e.to_string()))
}

fn open_connection(path: &Path) -> Result<Connection, String> {
    let conn = Connection::open(path)
        .map_err(|e| format!("open agent database {}: {e}", path.display()))?;
    conn.pragma_update(None, "journal_mode", "WAL")
        .map_err(|e| e.to_string())?;
    conn.pragma_update(None, "synchronous", "NORMAL")
        .map_err(|e| e.to_string())?;
    conn.busy_timeout(std::time::Duration::from_secs(5))
        .map_err(|e| e.to_string())?;
    conn.pragma_update(None, "journal_size_limit", WAL_SIZE_LIMIT_BYTES)
        .map_err(|e| e.to_string())?;
    Ok(conn)
}

fn init_schema(conn: &Connection) -> Result<(), String> {
    conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS meta (
             key TEXT PRIMARY KEY,
             value TEXT NOT NULL
         );
         CREATE TABLE IF NOT EXISTS sessions (
             id TEXT PRIMARY KEY,
             workspace_id TEXT NOT NULL,
             pane_id TEXT NOT NULL,
             state TEXT NOT NULL,
             pid INTEGER,
             cwd TEXT,
             cols INTEGER NOT NULL,
             rows INTEGER NOT NULL,
             head_seq INTEGER NOT NULL DEFAULT 0,
             exit_code INTEGER,
             created_at INTEGER NOT NULL,
             updated_at INTEGER NOT NULL
         );
         CREATE TABLE IF NOT EXISTS output_chunks (
             session_id TEXT NOT NULL,
             start_seq INTEGER NOT NULL,
             end_seq INTEGER NOT NULL,
             data BLOB NOT NULL,
             PRIMARY KEY(session_id, start_seq)
         );
         CREATE TABLE IF NOT EXISTS checkpoints (
             session_id TEXT PRIMARY KEY,
             through_seq INTEGER NOT NULL,
             ansi BLOB NOT NULL,
             updated_at INTEGER NOT NULL
         );
         CREATE TABLE IF NOT EXISTS workspaces (
             id TEXT PRIMARY KEY,
             revision INTEGER NOT NULL,
             document_json TEXT NOT NULL,
             updated_at INTEGER NOT NULL
         );
         CREATE INDEX IF NOT EXISTS sessions_by_pane
             ON sessions(workspace_id, pane_id, updated_at);",
    )
    .map_err(|e| e.to_string())
}

fn journal_writer(path: PathBuf, mut rx: mpsc::Receiver<JournalOp>) {
    let mut conn = match open_connection(&path).and_then(|conn| {
        init_schema(&conn)?;
        Ok(conn)
    }) {
        Ok(conn) => conn,
        Err(e) => {
            eprintln!("yterminal-agent journal init failed: {e}");
            return;
        }
    };
    while let Some(first) = rx.blocking_recv() {
        // Drain whatever else is queued so a burst of output commits as one
        // transaction instead of three statements per 4 KiB chunk.
        let mut batch = vec![first];
        while batch.len() < JOURNAL_BATCH_MAX {
            match rx.try_recv() {
                Ok(op) => batch.push(op),
                Err(_) => break,
            }
        }
        let mut appends = Vec::new();
        for op in batch {
            match op {
                JournalOp::Append(append) => appends.push(append),
                other => {
                    // Reads, checkpoints and purges observe every append
                    // queued before them.
                    write_appends(&mut conn, std::mem::take(&mut appends));
                    handle_journal_op(&mut conn, other);
                }
            }
        }
        write_appends(&mut conn, appends);
    }
}

fn write_appends(conn: &mut Connection, appends: Vec<JournalAppend>) {
    if appends.is_empty() {
        return;
    }
    let result = (|| -> Result<(), String> {
        let tx = conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(|e| e.to_string())?;
        let mut heads: HashMap<String, u64> = HashMap::new();
        {
            let mut insert = tx
                .prepare_cached(
                    "INSERT OR REPLACE INTO output_chunks(session_id, start_seq, end_seq, data)
                     VALUES (?1, ?2, ?3, ?4)",
                )
                .map_err(|e| e.to_string())?;
            for append in &appends {
                insert
                    .execute(params![
                        append.session_id,
                        append.start_seq,
                        append.end_seq,
                        &append.data[..]
                    ])
                    .map_err(|e| e.to_string())?;
                let head = heads.entry(append.session_id.clone()).or_insert(0);
                *head = (*head).max(append.end_seq);
            }
        }
        {
            let now = now_millis();
            let mut update = tx
                .prepare_cached("UPDATE sessions SET head_seq=?2, updated_at=?3 WHERE id=?1")
                .map_err(|e| e.to_string())?;
            // `start_seq < bound` lets the primary key range-scan only the
            // rows being dropped; `end_seq <= bound` alone visited the whole
            // session on every chunk once it exceeded the cap.
            let mut prune = tx
                .prepare_cached(
                    "DELETE FROM output_chunks
                     WHERE session_id=?1 AND start_seq < ?2 AND end_seq <= ?2",
                )
                .map_err(|e| e.to_string())?;
            for (session_id, head) in &heads {
                update
                    .execute(params![session_id, head, now])
                    .map_err(|e| e.to_string())?;
                let keep_after = head.saturating_sub(MAX_DISK_JOURNAL_BYTES);
                if keep_after > 0 {
                    prune
                        .execute(params![session_id, keep_after])
                        .map_err(|e| e.to_string())?;
                }
            }
        }
        tx.commit().map_err(|e| e.to_string())
    })();
    if let Err(e) = result {
        eprintln!(
            "yterminal-agent journal append of {} chunk(s) failed: {e}",
            appends.len()
        );
    }
}

fn handle_journal_op(conn: &mut Connection, op: JournalOp) {
    match op {
        JournalOp::Append(append) => write_appends(conn, vec![append]),
        JournalOp::Checkpoint {
            session_id,
            through_seq,
            ansi,
            reply,
        } => {
            let result = (|| -> Result<(), String> {
                let tx = conn
                    .transaction_with_behavior(TransactionBehavior::Immediate)
                    .map_err(|e| e.to_string())?;
                tx.execute(
                    "INSERT OR REPLACE INTO checkpoints(session_id, through_seq, ansi, updated_at)
                     VALUES (?1, ?2, ?3, ?4)",
                    params![session_id, through_seq, &ansi[..], now_millis()],
                )
                .map_err(|e| e.to_string())?;
                tx.execute(
                    "DELETE FROM output_chunks
                     WHERE session_id=?1 AND start_seq < ?2 AND end_seq <= ?2",
                    params![session_id, through_seq],
                )
                .map_err(|e| e.to_string())?;
                tx.commit().map_err(|e| e.to_string())?;
                Ok(())
            })();
            let _ = reply.send(result);
        }
        JournalOp::LoadOutput { session_id, reply } => {
            let result = (|| -> Result<Vec<PersistedOutputChunk>, String> {
                let mut statement = conn
                    .prepare_cached(
                        "SELECT start_seq, data FROM output_chunks
                         WHERE session_id=?1 ORDER BY start_seq",
                    )
                    .map_err(|e| e.to_string())?;
                let rows = statement
                    .query_map(params![session_id], |row| {
                        Ok(PersistedOutputChunk {
                            start_seq: row.get(0)?,
                            data: row.get(1)?,
                        })
                    })
                    .map_err(|e| e.to_string())?;
                let mut chunks = Vec::new();
                for row in rows {
                    chunks.push(row.map_err(|e| e.to_string())?);
                }
                Ok(chunks)
            })();
            let _ = reply.send(result);
        }
        JournalOp::LoadPaneInheritance {
            workspace_id,
            pane_id,
            exclude_session_id,
            reply,
        } => {
            let result = load_pane_inheritance(conn, &workspace_id, &pane_id, &exclude_session_id);
            let _ = reply.send(result);
        }
        JournalOp::PurgeSessions { session_ids, reply } => {
            let result = purge_in_transaction(conn, |_| Ok(session_ids));
            let _ = reply.send(result);
        }
        JournalOp::PurgePanes {
            workspace_id,
            pane_ids,
            reply,
        } => {
            let result = purge_in_transaction(conn, |tx| {
                let mut session_ids = Vec::new();
                let mut statement = tx
                    .prepare_cached("SELECT id FROM sessions WHERE workspace_id=?1 AND pane_id=?2")
                    .map_err(|e| e.to_string())?;
                for pane_id in pane_ids {
                    let rows = statement
                        .query_map(params![workspace_id, pane_id], |row| row.get::<_, String>(0))
                        .map_err(|e| e.to_string())?;
                    for row in rows {
                        session_ids.push(row.map_err(|e| e.to_string())?);
                    }
                }
                Ok(session_ids)
            });
            let _ = reply.send(result);
        }
        JournalOp::PurgeWorkspace {
            workspace_id,
            reply,
        } => {
            let result = purge_in_transaction(conn, |tx| {
                let mut statement = tx
                    .prepare_cached("SELECT id FROM sessions WHERE workspace_id=?1")
                    .map_err(|e| e.to_string())?;
                let rows = statement
                    .query_map(params![workspace_id], |row| row.get::<_, String>(0))
                    .map_err(|e| e.to_string())?;
                let mut ids = Vec::new();
                for row in rows {
                    ids.push(row.map_err(|e| e.to_string())?);
                }
                Ok(ids)
            });
            let _ = reply.send(result);
        }
        JournalOp::PurgePaneHistory {
            workspace_id,
            pane_id,
            keep_session_id,
            reply,
        } => {
            let result = purge_in_transaction(conn, |tx| {
                let mut statement = tx
                    .prepare_cached(
                        "SELECT id FROM sessions
                         WHERE workspace_id=?1 AND pane_id=?2 AND id<>?3 AND state<>'running'",
                    )
                    .map_err(|e| e.to_string())?;
                let rows = statement
                    .query_map(params![workspace_id, pane_id, keep_session_id], |row| {
                        row.get::<_, String>(0)
                    })
                    .map_err(|e| e.to_string())?;
                let mut ids = Vec::new();
                for row in rows {
                    ids.push(row.map_err(|e| e.to_string())?);
                }
                Ok(ids)
            });
            let _ = reply.send(result);
        }
        JournalOp::Flush { reply } => {
            let _ = reply.send(Ok(()));
        }
    }
}

/// Purge sessions chosen inside the same IMMEDIATE transaction, then return
/// the freed pages to the filesystem when incremental auto-vacuum is enabled.
fn purge_in_transaction(
    conn: &mut Connection,
    select: impl FnOnce(&rusqlite::Transaction<'_>) -> Result<Vec<String>, String>,
) -> Result<(), String> {
    let tx = conn
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(|e| e.to_string())?;
    let session_ids = select(&tx)?;
    let purged = !session_ids.is_empty();
    purge_session_ids(&tx, session_ids)?;
    tx.commit().map_err(|e| e.to_string())?;
    if purged {
        let _ = conn.execute_batch(&format!(
            "PRAGMA incremental_vacuum({INCREMENTAL_VACUUM_PAGES})"
        ));
    }
    Ok(())
}

fn load_pane_inheritance(
    conn: &Connection,
    workspace_id: &str,
    pane_id: &str,
    exclude_session_id: &str,
) -> Result<Option<PaneInheritance>, String> {
    // Newest prior session for this pane, excluding the one being spawned.
    // `updated_at DESC` picks the last-active predecessor.
    let predecessor: Option<(String, u64)> = conn
        .query_row(
            "SELECT id, head_seq FROM sessions
             WHERE workspace_id=?1 AND pane_id=?2 AND id<>?3
             ORDER BY updated_at DESC, rowid DESC LIMIT 1",
            params![workspace_id, pane_id, exclude_session_id],
            |row| Ok((row.get::<_, String>(0)?, row.get::<_, i64>(1)? as u64)),
        )
        .optional()
        .map_err(|e| e.to_string())?;
    let Some((session_id, head_seq)) = predecessor else {
        return Ok(None);
    };
    // The predecessor's full screen = its checkpoint (a serialized screen at
    // `through_seq`) with every output byte after that replayed on top.
    // Concatenating the raw journal tail onto the checkpoint ANSI reproduces
    // the exact scrollback up to the restart moment — not just the last 15s
    // checkpoint.
    let checkpoint: Option<(u64, Vec<u8>)> = conn
        .query_row(
            "SELECT through_seq, ansi FROM checkpoints WHERE session_id=?1",
            params![session_id],
            |row| Ok((row.get::<_, i64>(0)? as u64, row.get::<_, Vec<u8>>(1)?)),
        )
        .optional()
        .map_err(|e| e.to_string())?;
    let checkpoint_seq = checkpoint.as_ref().map(|(seq, _)| *seq).unwrap_or(0);
    let mut ansi = checkpoint.map(|(_, ansi)| ansi).unwrap_or_default();
    let mut statement = conn
        .prepare_cached(
            "SELECT start_seq, data FROM output_chunks
             WHERE session_id=?1 AND end_seq > ?2 ORDER BY start_seq",
        )
        .map_err(|e| e.to_string())?;
    let rows = statement
        .query_map(params![session_id, checkpoint_seq as i64], |row| {
            Ok((row.get::<_, i64>(0)? as u64, row.get::<_, Vec<u8>>(1)?))
        })
        .map_err(|e| e.to_string())?;
    for row in rows {
        let (start_seq, data) = row.map_err(|e| e.to_string())?;
        // A chunk may straddle the checkpoint boundary; keep only the bytes
        // after it so the checkpoint isn't double-counted.
        let skip = checkpoint_seq.saturating_sub(start_seq) as usize;
        if skip < data.len() {
            ansi.extend_from_slice(&data[skip..]);
        }
    }
    if ansi.is_empty() {
        return Ok(None);
    }
    Ok(Some(PaneInheritance {
        through_seq: head_seq,
        ansi: cap_inherited(ansi),
    }))
}

/// Keep the newest `MAX_INHERITED_BYTES`, starting at a line boundary when one
/// is near so the replay does not begin inside an escape sequence.
fn cap_inherited(mut ansi: Vec<u8>) -> Vec<u8> {
    if ansi.len() <= MAX_INHERITED_BYTES {
        return ansi;
    }
    let mut cut = ansi.len() - MAX_INHERITED_BYTES;
    if let Some(newline) = ansi[cut..ansi.len().min(cut + 64 * 1024)]
        .iter()
        .position(|byte| *byte == b'\n')
    {
        cut += newline + 1;
    }
    ansi.drain(..cut);
    ansi
}

/// Drop sessions that can never be replayed again: everything of a workspace
/// or pane that no longer exists, and every session of a pane except the
/// newest one (the inheritance source). Runs at startup, when nothing is live.
fn collect_garbage(conn: &mut Connection) -> Result<(), String> {
    let mut live_panes: HashSet<(String, String)> = HashSet::new();
    let mut unparsed_workspaces: HashSet<String> = HashSet::new();
    let mut known_workspaces: HashSet<String> = HashSet::new();
    {
        let mut statement = conn
            .prepare("SELECT id, document_json FROM workspaces")
            .map_err(|e| e.to_string())?;
        let rows = statement
            .query_map([], |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)))
            .map_err(|e| e.to_string())?;
        for row in rows {
            let (id, json) = row.map_err(|e| e.to_string())?;
            known_workspaces.insert(id.clone());
            match serde_json::from_str::<WorkspaceDocument>(&json) {
                Ok(document) => {
                    fn walk(tree: &PaneTree, workspace: &str, out: &mut HashSet<(String, String)>) {
                        match tree {
                            PaneTree::Leaf { id, .. } => {
                                out.insert((workspace.to_string(), id.clone()));
                            }
                            PaneTree::Split { children, .. } => {
                                for child in children {
                                    walk(child, workspace, out);
                                }
                            }
                        }
                    }
                    for tab in &document.tabs {
                        walk(&tab.root, &id, &mut live_panes);
                    }
                }
                // Never discard history because of a document this build
                // cannot read.
                Err(_) => {
                    unparsed_workspaces.insert(id);
                }
            }
        }
    }
    let mut stale = Vec::new();
    {
        let mut statement = conn
            .prepare(
                "SELECT id, workspace_id, pane_id FROM sessions
                 ORDER BY workspace_id, pane_id, updated_at DESC, created_at DESC, rowid DESC",
            )
            .map_err(|e| e.to_string())?;
        let rows = statement
            .query_map([], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, String>(2)?,
                ))
            })
            .map_err(|e| e.to_string())?;
        let mut newest_seen: HashSet<(String, String)> = HashSet::new();
        for row in rows {
            let (id, workspace_id, pane_id) = row.map_err(|e| e.to_string())?;
            if unparsed_workspaces.contains(&workspace_id) {
                continue;
            }
            let key = (workspace_id.clone(), pane_id);
            let live = known_workspaces.contains(&workspace_id) && live_panes.contains(&key);
            if !live || !newest_seen.insert(key) {
                stale.push(id);
            }
        }
    }
    let tx = conn
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(|e| e.to_string())?;
    purge_session_ids(&tx, stale)?;
    tx.execute(
        "DELETE FROM output_chunks WHERE session_id NOT IN (SELECT id FROM sessions)",
        [],
    )
    .map_err(|e| e.to_string())?;
    tx.execute(
        "DELETE FROM checkpoints WHERE session_id NOT IN (SELECT id FROM sessions)",
        [],
    )
    .map_err(|e| e.to_string())?;
    tx.commit().map_err(|e| e.to_string())
}

/// Switch the database to incremental auto-vacuum once (this mode change
/// requires a full VACUUM), then release free pages on every later start.
fn compact(conn: &Connection) -> Result<(), String> {
    let auto_vacuum: i64 = conn
        .query_row("PRAGMA auto_vacuum", [], |row| row.get(0))
        .map_err(|e| e.to_string())?;
    if auto_vacuum != 2 {
        conn.pragma_update(None, "auto_vacuum", 2)
            .map_err(|e| e.to_string())?;
        conn.execute_batch("VACUUM").map_err(|e| e.to_string())?;
    } else {
        conn.execute_batch("PRAGMA incremental_vacuum")
            .map_err(|e| e.to_string())?;
    }
    // Truncate the WAL that the compaction (or an earlier burst) grew.
    conn.execute_batch("PRAGMA wal_checkpoint(TRUNCATE)")
        .map_err(|e| e.to_string())
}

fn purge_session_ids(
    tx: &rusqlite::Transaction<'_>,
    session_ids: Vec<String>,
) -> Result<(), String> {
    for session_id in session_ids {
        tx.execute(
            "DELETE FROM output_chunks WHERE session_id=?1",
            params![session_id],
        )
        .map_err(|e| e.to_string())?;
        tx.execute(
            "DELETE FROM checkpoints WHERE session_id=?1",
            params![session_id],
        )
        .map_err(|e| e.to_string())?;
        tx.execute("DELETE FROM sessions WHERE id=?1", params![session_id])
            .map_err(|e| e.to_string())?;
    }
    Ok(())
}

fn now_millis() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis().min(i64::MAX as u128) as i64)
        .unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::workspace::{PaneTree, TabDocument};

    fn temp_db() -> PathBuf {
        std::env::temp_dir().join(format!("yterminal-agent-test-{}.db", Uuid::new_v4()))
    }

    #[test]
    fn device_id_is_stable() {
        let path = temp_db();
        let repo = AgentRepository::open(&path).unwrap();
        let first = repo.device_id().unwrap();
        drop(repo);
        let repo = AgentRepository::open(&path).unwrap();
        assert_eq!(repo.device_id().unwrap(), first);
        let _ = std::fs::remove_file(&path);
        let _ = std::fs::remove_file(path.with_extension("db-wal"));
        let _ = std::fs::remove_file(path.with_extension("db-shm"));
    }

    #[tokio::test]
    async fn checkpoint_replaces_old_journal() {
        let path = temp_db();
        let repo = AgentRepository::open(&path).unwrap();
        repo.record_session_spawn("s", "w", "p", Some(1), Some("/tmp"), 80, 24)
            .unwrap();
        repo.enqueue_output("s".into(), 0, b"hello".as_slice().into())
            .unwrap();
        repo.save_checkpoint("s".into(), 5, b"snapshot".as_slice().into())
            .await
            .unwrap();
        let conn = Connection::open(&path).unwrap();
        let chunks: i64 = conn
            .query_row(
                "SELECT count(*) FROM output_chunks WHERE session_id='s'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(chunks, 0);
        let checkpoint: Vec<u8> = conn
            .query_row(
                "SELECT ansi FROM checkpoints WHERE session_id='s'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(checkpoint, b"snapshot");
        drop(repo);
        let _ = std::fs::remove_file(&path);
        let _ = std::fs::remove_file(path.with_extension("db-wal"));
        let _ = std::fs::remove_file(path.with_extension("db-shm"));
    }

    #[tokio::test]
    async fn replay_read_is_ordered_after_queued_appends() {
        let path = temp_db();
        let repo = AgentRepository::open(&path).unwrap();
        repo.enqueue_output("s".into(), 0, b"abc".as_slice().into()).unwrap();
        repo.enqueue_output("s".into(), 3, b"def".as_slice().into()).unwrap();
        let chunks = repo.load_output_chunks("s".into()).await.unwrap();
        assert_eq!(
            chunks,
            vec![
                PersistedOutputChunk {
                    start_seq: 0,
                    data: b"abc".to_vec(),
                },
                PersistedOutputChunk {
                    start_seq: 3,
                    data: b"def".to_vec(),
                },
            ]
        );
        drop(repo);
        let _ = std::fs::remove_file(&path);
        let _ = std::fs::remove_file(path.with_extension("db-wal"));
        let _ = std::fs::remove_file(path.with_extension("db-shm"));
    }

    #[tokio::test]
    async fn purge_sessions_is_ordered_after_queued_journal_writes() {
        let path = temp_db();
        let repo = AgentRepository::open(&path).unwrap();
        repo.record_session_spawn("s", "w", "p", Some(1), Some("/tmp"), 80, 24)
            .unwrap();
        repo.enqueue_output("s".into(), 0, b"orphan".as_slice().into())
            .unwrap();
        repo.purge_sessions(vec!["s".into()]).await.unwrap();
        let conn = Connection::open(&path).unwrap();
        for table in ["sessions", "output_chunks", "checkpoints"] {
            let count: i64 = conn
                .query_row(
                    &format!(
                        "SELECT count(*) FROM {table} WHERE {}='s'",
                        if table == "sessions" {
                            "id"
                        } else {
                            "session_id"
                        }
                    ),
                    [],
                    |row| row.get(0),
                )
                .unwrap();
            assert_eq!(count, 0, "{table} retained session data");
        }
        drop(repo);
        let _ = std::fs::remove_file(&path);
        let _ = std::fs::remove_file(path.with_extension("db-wal"));
        let _ = std::fs::remove_file(path.with_extension("db-shm"));
    }

    #[tokio::test]
    async fn purge_workspace_removes_all_owned_session_artifacts_only() {
        let path = temp_db();
        let repo = AgentRepository::open(&path).unwrap();
        for (session, workspace, pane) in [("s-owned", "w", "p"), ("s-other", "other", "p")] {
            repo.record_session_spawn(session, workspace, pane, Some(1), Some("/tmp"), 80, 24)
                .unwrap();
            repo.enqueue_output(session.into(), 0, b"output".as_slice().into())
                .unwrap();
            repo.save_checkpoint(session.into(), 0, b"checkpoint".as_slice().into())
                .await
                .unwrap();
        }

        repo.purge_workspace("w".into()).await.unwrap();
        let conn = Connection::open(&path).unwrap();
        for table in ["sessions", "output_chunks", "checkpoints"] {
            let id_column = if table == "sessions" {
                "id"
            } else {
                "session_id"
            };
            let owned: i64 = conn
                .query_row(
                    &format!("SELECT count(*) FROM {table} WHERE {id_column}='s-owned'"),
                    [],
                    |row| row.get(0),
                )
                .unwrap();
            let other: i64 = conn
                .query_row(
                    &format!("SELECT count(*) FROM {table} WHERE {id_column}='s-other'"),
                    [],
                    |row| row.get(0),
                )
                .unwrap();
            assert_eq!(owned, 0, "{table} retained workspace data");
            assert_eq!(other, 1, "{table} purged another workspace");
        }
        drop(repo);
        let _ = std::fs::remove_file(&path);
        let _ = std::fs::remove_file(path.with_extension("db-wal"));
        let _ = std::fs::remove_file(path.with_extension("db-shm"));
    }

    fn workspace(id: &str) -> WorkspaceDocument {
        WorkspaceDocument {
            id: id.into(),
            revision: 0,
            name: "Work".into(),
            icon: None,
            tabs: vec![TabDocument {
                id: format!("tab-{id}"),
                name: "shell".into(),
                custom_name: None,
                icon: None,
                cwd: "/tmp".into(),
                root: PaneTree::Leaf {
                    id: format!("pane-{id}"),
                    cwd: "/tmp".into(),
                    session_id: None,
                    agent: None,
                    runtime_status: None,
                    runtime_title: None,
                },
                file: None,
            }],
        }
    }

    #[test]
    fn import_lists_and_revision_conflict_is_explicit() {
        let path = temp_db();
        let repo = AgentRepository::open(&path).unwrap();
        let imported = repo.import_workspaces(vec![workspace("w")]).unwrap();
        assert_eq!(imported.len(), 1);
        assert_eq!(imported[0].revision, 1);
        let unchanged = repo
            .apply_workspace_operation(
                "w",
                1,
                WorkspaceOperation::RenameWorkspace {
                    name: "Work".into(),
                },
            )
            .unwrap();
        assert_eq!(unchanged.revision, 1);
        let changed = repo
            .apply_workspace_operation(
                "w",
                1,
                WorkspaceOperation::RenameWorkspace { name: "New".into() },
            )
            .unwrap();
        assert_eq!(changed.revision, 2);
        assert!(matches!(
            repo.apply_workspace_operation(
                "w",
                1,
                WorkspaceOperation::RenameWorkspace {
                    name: "Stale".into()
                },
            ),
            Err(WorkspaceRepoError::RevisionConflict {
                expected: 1,
                actual: 2
            })
        ));
        drop(repo);
        let _ = std::fs::remove_file(&path);
        let _ = std::fs::remove_file(path.with_extension("db-wal"));
        let _ = std::fs::remove_file(path.with_extension("db-shm"));
    }

    fn count(path: &Path, sql: &str) -> i64 {
        Connection::open(path)
            .unwrap()
            .query_row(sql, [], |row| row.get(0))
            .unwrap()
    }

    fn remove_db(path: &Path) {
        let _ = std::fs::remove_file(path);
        let _ = std::fs::remove_file(path.with_extension("db-wal"));
        let _ = std::fs::remove_file(path.with_extension("db-shm"));
    }

    #[tokio::test]
    async fn startup_keeps_only_the_newest_session_of_each_live_pane() {
        let path = temp_db();
        let repo = AgentRepository::open(&path).unwrap();
        repo.create_workspace(workspace("w")).unwrap();
        for (session, workspace_id, pane) in [
            ("old", "w", "pane-w"),
            ("new", "w", "pane-w"),
            ("closed-pane", "w", "pane-gone"),
            ("deleted-workspace", "gone", "pane-x"),
        ] {
            repo.record_session_spawn(session, workspace_id, pane, Some(1), None, 80, 24)
                .unwrap();
            repo.enqueue_output(session.into(), 0, b"bytes".as_slice().into())
                .unwrap();
            repo.save_checkpoint(session.into(), 0, b"screen".as_slice().into())
                .await
                .unwrap();
        }
        repo.flush().await.unwrap();
        drop(repo);

        // Reopening marks every running session lost with one timestamp, so
        // the spawn order alone (rowid, for same-millisecond spawns) decides.
        let repo = AgentRepository::open(&path).unwrap();
        assert_eq!(count(&path, "SELECT count(*) FROM sessions"), 1);
        assert_eq!(count(&path, "SELECT count(*) FROM sessions WHERE id='new'"), 1);
        assert_eq!(count(&path, "SELECT count(*) FROM checkpoints"), 1);
        assert_eq!(count(&path, "SELECT count(*) FROM output_chunks"), 1);
        assert_eq!(count(&path, "PRAGMA auto_vacuum"), 2);
        let inherited = repo
            .load_pane_inheritance("w".into(), "pane-w".into(), "fresh".into())
            .await
            .unwrap()
            .expect("newest session is still the inheritance source");
        assert_eq!(inherited.ansi, b"screenbytes".to_vec());
        drop(repo);
        remove_db(&path);
    }

    #[tokio::test]
    async fn pane_history_purge_keeps_the_inheriting_session() {
        let path = temp_db();
        let repo = AgentRepository::open(&path).unwrap();
        for session in ["a", "b", "keep"] {
            repo.record_session_spawn(session, "w", "p", Some(1), None, 80, 24)
                .unwrap();
            repo.save_checkpoint(session.into(), 0, b"screen".as_slice().into())
                .await
                .unwrap();
        }
        repo.mark_exit("a", 0).unwrap();
        repo.mark_exit("b", 0).unwrap();
        repo.purge_pane_history("w".into(), "p".into(), "keep".into())
            .await
            .unwrap();
        assert_eq!(count(&path, "SELECT count(*) FROM sessions"), 1);
        assert_eq!(count(&path, "SELECT count(*) FROM checkpoints WHERE session_id='keep'"), 1);
        drop(repo);
        remove_db(&path);
    }

    #[test]
    fn inherited_screen_is_capped_at_a_line_boundary() {
        assert_eq!(cap_inherited(b"short".to_vec()), b"short".to_vec());
        let mut long = vec![b'x'; MAX_INHERITED_BYTES + 10];
        long[15] = b'\n';
        let capped = cap_inherited(long);
        assert!(capped.len() <= MAX_INHERITED_BYTES);
        assert_eq!(capped.len(), MAX_INHERITED_BYTES + 10 - 16);
    }

    #[tokio::test]
    async fn pane_inheritance_picks_newest_prior_checkpoint_excluding_current() {
        let path = temp_db();
        let repo = AgentRepository::open(&path).unwrap();
        // Two prior sessions on the same pane; the newer one (by updated_at)
        // must win. A third session on a different pane must be ignored.
        repo.record_session_spawn("old", "w", "p", Some(1), Some("/tmp"), 80, 24)
            .unwrap();
        repo.enqueue_output("old".into(), 0, b"OLD-BODY".as_slice().into())
            .unwrap();
        repo.save_checkpoint("old".into(), 8, b"OLD-SCREEN".as_slice().into())
            .await
            .unwrap();
        repo.record_session_spawn("new", "w", "p", Some(2), Some("/tmp"), 80, 24)
            .unwrap();
        // NEW: checkpoint through seq 9, then 6 more live bytes journalled after
        // it. Inheritance must return checkpoint ++ tail and head_seq = 15.
        repo.save_checkpoint("new".into(), 9, b"NEW-SCREEN".as_slice().into())
            .await
            .unwrap();
        repo.enqueue_output("new".into(), 9, b" AFTER!".as_slice().into())
            .unwrap();
        // Force the async append (and its own head_seq/updated_at UPDATE) to be
        // flushed before the external UPDATE below, so our updated_at bump wins.
        repo.load_output_chunks("new".into()).await.unwrap();
        {
            let conn = Connection::open(&path).unwrap();
            conn.execute(
                "UPDATE sessions SET updated_at = updated_at + 1000, head_seq = 16 WHERE id='new'",
                [],
            )
            .unwrap();
        }
        repo.record_session_spawn("other-pane", "w", "q", Some(3), Some("/tmp"), 80, 24)
            .unwrap();
        repo.save_checkpoint("other-pane".into(), 3, b"OTHER".as_slice().into())
            .await
            .unwrap();

        // A brand-new session on pane p, excluding itself, inherits NEW's full
        // screen: checkpoint ANSI followed by the post-checkpoint journal tail.
        let inherited = repo
            .load_pane_inheritance("w".into(), "p".into(), "fresh".into())
            .await
            .unwrap()
            .expect("pane p should inherit");
        assert_eq!(inherited.through_seq, 16);
        assert_eq!(inherited.ansi, b"NEW-SCREEN AFTER!".to_vec());

        // Excluding the newest leaves the older predecessor (checkpoint only;
        // its journal tail was pruned by its own checkpoint).
        let inherited_old = repo
            .load_pane_inheritance("w".into(), "p".into(), "new".into())
            .await
            .unwrap()
            .expect("pane p should fall back to old");
        assert_eq!(inherited_old.ansi, b"OLD-SCREEN".to_vec());

        // A pane with no prior session returns None.
        let none = repo
            .load_pane_inheritance("w".into(), "absent".into(), "fresh".into())
            .await
            .unwrap();
        assert_eq!(none, None);

        drop(repo);
        let _ = std::fs::remove_file(&path);
        let _ = std::fs::remove_file(path.with_extension("db-wal"));
        let _ = std::fs::remove_file(path.with_extension("db-shm"));
    }
}
