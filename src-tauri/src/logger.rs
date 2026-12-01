//! Lightweight, dependency-free debug logging for yterminal.
//!
//! Why this exists: terminal/transport failures need a timeline that survives
//! a WebView restart and remains usable while async work is unhealthy. PTY
//! blocking IO now lives on dedicated yterminal-agent threads, but SSH, IPC,
//! renderer and agent lifecycle diagnostics still need one durable log.
//!
//! Design choices that matter:
//!   * Callers never touch the file. `log` formats the line, appends it to an
//!     in-memory ring and hands it to a dedicated writer thread, so logging
//!     costs no syscall on the WebView's main thread or a Tokio worker and
//!     keeps working while async PTY tasks are blocked.
//!   * The writer batches whatever is queued into one buffered write and
//!     flush, and rotates the file once it exceeds `MAX_LOG_BYTES` so a
//!     long-running session cannot grow it without bound.
//!   * The frontend batches its own entries into `log_events`, so a single
//!     export merges the Rust and JS timelines in chronological order.
//!   * We never log terminal *content* (could contain secrets) — only sizes,
//!     pids, durations, and control metadata.

use std::collections::VecDeque;
use std::fs::{File, OpenOptions};
use std::io::{BufWriter, Write};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{self, Receiver, Sender};
use std::sync::{Mutex, OnceLock};
use std::time::{SystemTime, UNIX_EPOCH};

/// How many recent lines to keep in the in-memory ring. The on-disk file keeps
/// the full history; this is just for a fast, allocation-bounded tail dump.
const RING_CAPACITY: usize = 20_000;

/// Rotate the active file to `yterminal.log.1` beyond this size.
const MAX_LOG_BYTES: u64 = 16 * 1024 * 1024;

/// `verbose` gates DEBUG/TRACE-level entries. Off by default; the Settings
/// panel turns it on while investigating a problem. Stored as an atomic so the
/// hot logging path can check it without taking a lock.
static VERBOSE: AtomicBool = AtomicBool::new(false);

enum WriterMessage {
    Line(String),
    Clear,
    Flush(Sender<()>),
}

struct Logger {
    ring: Mutex<VecDeque<String>>,
    writer: Sender<WriterMessage>,
}

static LOGGER: OnceLock<Logger> = OnceLock::new();

/// Directory that holds the log + exports.
///   macOS / Linux: $XDG_DATA_HOME/yterminal/logs  (or ~/.local/share/...)
///   Windows:       %APPDATA%\yterminal\logs
fn log_dir() -> PathBuf {
    #[cfg(windows)]
    let base = std::env::var_os("APPDATA")
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("."));
    #[cfg(not(windows))]
    let base = std::env::var_os("XDG_DATA_HOME")
        .map(PathBuf::from)
        .or_else(|| std::env::var_os("HOME").map(|h| PathBuf::from(h).join(".local").join("share")))
        .unwrap_or_else(|| PathBuf::from("."));
    base.join("yterminal").join("logs")
}

fn active_log_path() -> PathBuf {
    log_dir().join("yterminal.log")
}

fn rotated_log_path() -> PathBuf {
    log_dir().join("yterminal.log.1")
}

fn logger() -> &'static Logger {
    LOGGER.get_or_init(|| {
        let (tx, rx) = mpsc::channel();
        let _ = std::thread::Builder::new()
            .name("yterminal-log-writer".into())
            .spawn(move || write_loop(rx));
        Logger {
            ring: Mutex::new(VecDeque::with_capacity(RING_CAPACITY)),
            writer: tx,
        }
    })
}

struct LogFile {
    file: Option<BufWriter<File>>,
    len: u64,
}

impl LogFile {
    fn open() -> Self {
        let dir = log_dir();
        let _ = std::fs::create_dir_all(&dir);
        let path = active_log_path();
        let len = std::fs::metadata(&path).map(|meta| meta.len()).unwrap_or(0);
        let file = OpenOptions::new()
            .create(true)
            .append(true)
            .open(&path)
            .ok()
            .map(BufWriter::new);
        let mut log = Self { file, len };
        if log.len > MAX_LOG_BYTES {
            log.rotate();
        }
        log
    }

    fn write_line(&mut self, line: &str) {
        if let Some(file) = self.file.as_mut() {
            if writeln!(file, "{line}").is_ok() {
                self.len = self.len.saturating_add(line.len() as u64 + 1);
            }
        }
        if self.len > MAX_LOG_BYTES {
            self.rotate();
        }
    }

    fn rotate(&mut self) {
        if let Some(mut file) = self.file.take() {
            let _ = file.flush();
        }
        let _ = std::fs::rename(active_log_path(), rotated_log_path());
        self.reopen_truncated();
    }

    fn reopen_truncated(&mut self) {
        self.file = OpenOptions::new()
            .create(true)
            .write(true)
            .truncate(true)
            .open(active_log_path())
            .ok()
            .map(BufWriter::new);
        self.len = 0;
    }

    fn flush(&mut self) {
        if let Some(file) = self.file.as_mut() {
            let _ = file.flush();
        }
    }
}

fn write_loop(rx: Receiver<WriterMessage>) {
    let mut log = LogFile::open();
    while let Ok(first) = rx.recv() {
        let mut next = Some(first);
        while let Some(message) = next.take() {
            match message {
                WriterMessage::Line(line) => log.write_line(&line),
                WriterMessage::Clear => {
                    log.file = None;
                    let _ = std::fs::remove_file(rotated_log_path());
                    log.reopen_truncated();
                }
                WriterMessage::Flush(done) => {
                    log.flush();
                    let _ = done.send(());
                }
            }
            next = rx.try_recv().ok();
        }
        // One flush per drained burst keeps the file current without a
        // syscall per line.
        log.flush();
    }
}

fn send(message: WriterMessage) {
    let _ = logger().writer.send(message);
}

fn now_millis() -> u128 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0)
}

/// Format epoch-millis as an ISO-8601 UTC timestamp with millisecond precision,
/// e.g. `2026-06-29T15:25:31.123Z`. Pure arithmetic so we pull in no date crate.
fn fmt_utc(ms: u128) -> String {
    let secs = (ms / 1000) as i64;
    let milli = (ms % 1000) as u32;
    let days = secs.div_euclid(86_400);
    let rem = secs.rem_euclid(86_400);
    let hour = rem / 3600;
    let min = (rem % 3600) / 60;
    let sec = rem % 60;
    let (y, m, d) = civil_from_days(days);
    format!(
        "{:04}-{:02}-{:02}T{:02}:{:02}:{:02}.{:03}Z",
        y, m, d, hour, min, sec, milli
    )
}

/// Howard Hinnant's days-from-civil, inverted: turn a count of days since the
/// Unix epoch into (year, month, day). Valid across the whole practical range.
fn civil_from_days(z: i64) -> (i64, u32, u32) {
    let z = z + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = z - era * 146_097; // [0, 146096]
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365; // [0, 399]
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100); // [0, 365]
    let mp = (5 * doy + 2) / 153; // [0, 11]
    let d = (doy - (153 * mp + 2) / 5 + 1) as u32; // [1, 31]
    let m = if mp < 10 { mp + 3 } else { mp - 9 }; // [1, 12]
    (if m <= 2 { y + 1 } else { y }, m as u32, d)
}

/// Core entry point used by Rust callers. `level` is one of
/// ERROR / WARN / INFO / DEBUG / TRACE; `source` is a short subsystem tag
/// (e.g. "pty", "main"). DEBUG/TRACE are dropped unless verbose is on.
pub fn log(level: &str, source: &str, message: &str) {
    let lvl = level.to_ascii_uppercase();
    let verbose = VERBOSE.load(Ordering::Relaxed);
    if !verbose && (lvl == "DEBUG" || lvl == "TRACE") {
        return;
    }
    let line = format!(
        "{} [{}] [{}] {}",
        fmt_utc(now_millis()),
        lvl,
        source,
        message
    );
    if let Ok(mut ring) = logger().ring.lock() {
        if ring.len() >= RING_CAPACITY {
            ring.pop_front();
        }
        ring.push_back(line.clone());
    }
    // Mirror to stderr so `tauri dev` consoles see it too.
    #[cfg(debug_assertions)]
    eprintln!("{line}");
    send(WriterMessage::Line(line));
}

/// Convenience wrappers for Rust call sites.
pub fn info(source: &str, message: &str) {
    log("INFO", source, message);
}
pub fn warn(source: &str, message: &str) {
    log("WARN", source, message);
}
pub fn error(source: &str, message: &str) {
    log("ERROR", source, message);
}
#[allow(dead_code)]
pub fn debug(source: &str, message: &str) {
    log("DEBUG", source, message);
}

/// Block until every line queued so far is on disk.
fn flush_to_disk() {
    let (done, wait) = mpsc::channel();
    send(WriterMessage::Flush(done));
    let _ = wait.recv_timeout(std::time::Duration::from_secs(2));
}

// ============================================================================
// Tauri commands. They only format and enqueue, so they never block on disk.
// ============================================================================

#[derive(serde::Deserialize)]
pub struct LogEntry {
    level: String,
    source: String,
    message: String,
}

/// Push a batch of frontend log entries in one IPC round trip.
#[tauri::command(async)]
pub fn log_events(entries: Vec<LogEntry>) {
    for entry in entries {
        log(&entry.level, &entry.source, &entry.message);
    }
}

/// Toggle verbose (DEBUG/TRACE) capture at runtime, from the Settings panel.
#[tauri::command(async)]
pub fn set_log_verbose(verbose: bool) {
    VERBOSE.store(verbose, Ordering::Relaxed);
    log(
        "INFO",
        "logger",
        &format!("verbose logging set to {verbose}"),
    );
}

/// Read the current verbose flag (so the UI can reflect the real backend state).
#[tauri::command(async)]
pub fn get_log_verbose() -> bool {
    VERBOSE.load(Ordering::Relaxed)
}

/// Absolute path of the directory holding the log + exports (for the UI).
#[tauri::command(async)]
pub fn log_dir_path() -> String {
    log_dir().to_string_lossy().to_string()
}

/// Wipe the in-memory ring and the on-disk log files. Best-effort.
#[tauri::command(async)]
pub fn clear_logs() -> Result<(), String> {
    if let Ok(mut ring) = logger().ring.lock() {
        ring.clear();
    }
    send(WriterMessage::Clear);
    log("INFO", "logger", "logs cleared");
    Ok(())
}

/// Write a timestamped snapshot of the on-disk log (previous rotation first) to
/// an `export-*.log` file in the log directory and return its absolute path.
/// Falls back to the in-memory ring if nothing is on disk. This is the command
/// the "Export logs" button calls.
#[tauri::command]
pub async fn export_logs() -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(export_logs_blocking)
        .await
        .map_err(|e| format!("export logs task: {e}"))?
}

fn export_logs_blocking() -> Result<String, String> {
    log("INFO", "logger", "export requested");
    let dir = log_dir();
    std::fs::create_dir_all(&dir).map_err(|e| format!("mkdir {}: {e}", dir.display()))?;
    flush_to_disk();

    let mut body = String::new();
    for path in [rotated_log_path(), active_log_path()] {
        if let Ok(text) = std::fs::read_to_string(path) {
            body.push_str(&text);
        }
    }
    if body.trim().is_empty() {
        body = logger()
            .ring
            .lock()
            .map(|ring| ring.iter().cloned().collect::<Vec<_>>().join("\n"))
            .unwrap_or_default();
    }

    let stamp = fmt_utc(now_millis()).replace([':'], "-").replace('.', "-");
    let out = dir.join(format!("export-{stamp}.log"));
    let header = format!(
        "# yterminal debug log export\n# generated: {}\n# verbose: {}\n# note: terminal contents are NOT logged; only metadata, sizes, pids, and timings.\n\n",
        fmt_utc(now_millis()),
        VERBOSE.load(Ordering::Relaxed)
    );
    std::fs::write(&out, format!("{header}{body}"))
        .map_err(|e| format!("write {}: {e}", out.display()))?;
    let path = out.to_string_lossy().to_string();
    log("INFO", "logger", &format!("export written to {path}"));
    Ok(path)
}
