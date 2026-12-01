// ============================================================================
// Legacy per-pane scrollback cache (SQLite).
//
// The agent journal is the live authority; this cache keeps pre-agent installs
// and offline/lost-session views showing their previous snapshot. Every
// command runs on the blocking pool: a snapshot can be megabytes of ANSI.
// ============================================================================

use crate::blocking;
use std::collections::HashMap;
use std::sync::{Mutex, OnceLock};

/// Absolute path to the scrollback DB file.
///   macOS / Linux: $XDG_DATA_HOME/yterminal/scrollback.db
///                  (or ~/.local/share/yterminal/scrollback.db)
///   Windows:       %APPDATA%\yterminal\scrollback.db
fn scrollback_db_path() -> std::path::PathBuf {
    #[cfg(windows)]
    let base = std::env::var_os("APPDATA")
        .map(std::path::PathBuf::from)
        .unwrap_or_else(|| std::path::PathBuf::from("."));
    #[cfg(not(windows))]
    let base = std::env::var_os("XDG_DATA_HOME")
        .map(std::path::PathBuf::from)
        .or_else(|| {
            std::env::var_os("HOME")
                .map(|h| std::path::PathBuf::from(h).join(".local").join("share"))
        })
        .unwrap_or_else(|| std::path::PathBuf::from("."));
    base.join("yterminal").join("scrollback.db")
}

/// Process-wide single connection, lazily opened on first command. Guarded by
/// a `Mutex` because rusqlite's `Connection` isn't `Sync`.
static DB: OnceLock<Mutex<rusqlite::Connection>> = OnceLock::new();

fn db() -> Result<&'static Mutex<rusqlite::Connection>, String> {
    if let Some(d) = DB.get() {
        return Ok(d);
    }
    let path = scrollback_db_path();
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir).map_err(|e| format!("mkdir {}: {e}", dir.display()))?;
    }
    let conn =
        rusqlite::Connection::open(&path).map_err(|e| format!("open {}: {e}", path.display()))?;
    let _: Result<String, _> =
        conn.pragma_update_and_check(None, "journal_mode", "WAL", |row| row.get::<_, String>(0));
    // A best-effort cache: losing the last write on power loss is acceptable,
    // an fsync per snapshot is not.
    let _ = conn.pragma_update(None, "synchronous", "NORMAL");
    let _ = conn.pragma_update(None, "journal_size_limit", 8 * 1024 * 1024);
    conn.execute(
        "CREATE TABLE IF NOT EXISTS scrollback (
            pane_id    TEXT PRIMARY KEY,
            updated_at INTEGER NOT NULL,
            data       TEXT NOT NULL
        )",
        [],
    )
    .map_err(|e| format!("create table: {e}"))?;
    let _ = DB.set(Mutex::new(conn));
    Ok(DB.get().unwrap())
}

fn now_secs() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

#[tauri::command]
pub async fn scrollback_save(pane_id: String, data: String) -> Result<(), String> {
    blocking(move || {
        let db = db()?;
        let conn = db.lock().map_err(|e| e.to_string())?;
        conn.execute(
            "INSERT OR REPLACE INTO scrollback (pane_id, updated_at, data) VALUES (?1, ?2, ?3)",
            rusqlite::params![pane_id, now_secs(), data],
        )
        .map_err(|e| e.to_string())?;
        Ok(())
    })
    .await?
}

/// Bulk-fetch every pane's snapshot in one trip. The frontend calls this once
/// at startup so subsequent `loadScrollback(paneId)` reads can stay synchronous
/// (the React lifecycle that consumes them isn't async-friendly).
#[tauri::command]
pub async fn scrollback_load_all() -> Result<HashMap<String, String>, String> {
    blocking(|| {
        let db = db()?;
        let conn = db.lock().map_err(|e| e.to_string())?;
        let mut stmt = conn
            .prepare("SELECT pane_id, data FROM scrollback")
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map([], |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
            })
            .map_err(|e| e.to_string())?;
        let mut out = HashMap::new();
        for r in rows {
            let (k, v) = r.map_err(|e| e.to_string())?;
            out.insert(k, v);
        }
        Ok(out)
    })
    .await?
}

#[tauri::command]
pub async fn scrollback_clear(pane_id: String) -> Result<(), String> {
    blocking(move || {
        let db = db()?;
        let conn = db.lock().map_err(|e| e.to_string())?;
        conn.execute(
            "DELETE FROM scrollback WHERE pane_id = ?1",
            rusqlite::params![pane_id],
        )
        .map_err(|e| e.to_string())?;
        Ok(())
    })
    .await?
}

/// Startup GC: drop every snapshot whose pane id isn't in the live set.
/// Empty `live_pane_ids` wipes everything (treated as "no panes survived").
#[tauri::command]
pub async fn scrollback_prune(live_pane_ids: Vec<String>) -> Result<(), String> {
    blocking(move || {
        let db = db()?;
        let conn = db.lock().map_err(|e| e.to_string())?;
        if live_pane_ids.is_empty() {
            conn.execute("DELETE FROM scrollback", [])
                .map_err(|e| e.to_string())?;
            return Ok(());
        }
        let placeholders = vec!["?"; live_pane_ids.len()].join(",");
        let sql = format!(
            "DELETE FROM scrollback WHERE pane_id NOT IN ({})",
            placeholders
        );
        let params: Vec<&dyn rusqlite::ToSql> = live_pane_ids
            .iter()
            .map(|s| s as &dyn rusqlite::ToSql)
            .collect();
        conn.execute(&sql, params.as_slice())
            .map_err(|e| e.to_string())?;
        Ok(())
    })
    .await?
}
