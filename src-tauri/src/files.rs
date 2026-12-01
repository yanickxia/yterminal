//! Local file viewer reads, Git status/diff and OS hand-off for clicked paths.
//! The logic is shared with the agent's host services; these commands are the
//! GUI's local fallbacks and run entirely on the blocking pool.

use crate::blocking;
use yterminal::host_services;
use yterminal::remote_protocol::RemoteGitStatus;

/// Result of a viewer read: the decoded text plus the byte length we read.
#[derive(serde::Serialize)]
pub struct FileContents {
    text: String,
    bytes: u64,
}

/// True when `path` exists and is a regular file (not a dir / symlink-to-dir).
#[tauri::command]
pub async fn path_is_file(path: String) -> Result<bool, String> {
    blocking(move || host_services::path_is_file(&path)).await
}

/// Read a text file for the in-app viewer. Errors (rather than returning
/// partial/garbage) when the file is missing, too large, or looks binary, so
/// the caller can cleanly fall back to an external open.
#[tauri::command]
pub async fn read_text_file(path: String) -> Result<FileContents, String> {
    blocking(move || {
        host_services::read_text_file(&path).map(|(text, bytes)| FileContents { text, bytes })
    })
    .await?
}

/// Branch and changed files for `dir`. Never errors on "not a repo" — that is
/// reported as `isRepo: false`.
#[tauri::command]
pub async fn git_status(dir: String) -> Result<RemoteGitStatus, String> {
    blocking(move || host_services::git_status(&dir)).await?
}

/// Unified diff for one repository-relative path (see `host_services::git_diff`).
#[tauri::command]
pub async fn git_diff(dir: String, path: String) -> Result<String, String> {
    blocking(move || host_services::git_diff(&dir, &path)).await?
}

/// Extensions that the OS default handler would run rather than display. A
/// clicked path in terminal output must never execute code.
const EXECUTABLE_EXTENSIONS: &[&str] = &[
    "app", "appimage", "applescript", "bat", "bin", "cmd", "com", "command", "cpl", "desktop",
    "exe", "hta", "jar", "js", "jse", "lnk", "msc", "msi", "msp", "pif", "pkg", "mpkg", "ps1",
    "reg", "run", "scpt", "scr", "sh", "bash", "zsh", "fish", "terminal", "tool", "url", "vb",
    "vbe", "vbs", "workflow", "wsf", "wsh",
];

fn safe_to_open(path: &std::path::Path) -> Result<std::path::PathBuf, String> {
    if !path.is_absolute() {
        return Err(format!("refusing to open a relative path: {}", path.display()));
    }
    let resolved = std::fs::canonicalize(path)
        .map_err(|e| format!("resolve {}: {e}", path.display()))?;
    let metadata = std::fs::metadata(&resolved)
        .map_err(|e| format!("stat {}: {e}", resolved.display()))?;
    if !metadata.is_file() {
        return Err(format!("{} is not a regular file", resolved.display()));
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if metadata.permissions().mode() & 0o111 != 0 {
            return Err(format!("refusing to open executable {}", resolved.display()));
        }
    }
    let extension = resolved
        .extension()
        .and_then(|value| value.to_str())
        .map(str::to_ascii_lowercase)
        .unwrap_or_default();
    if EXECUTABLE_EXTENSIONS.contains(&extension.as_str()) {
        return Err(format!("refusing to open {} with its default handler", resolved.display()));
    }
    Ok(resolved)
}

/// Hand a non-text file printed in the terminal to the OS default application.
/// Policy lives here instead of an opener capability scope so the WebView
/// cannot open arbitrary paths and executables are always refused.
#[tauri::command]
pub async fn open_local_path(app: tauri::AppHandle, path: String) -> Result<(), String> {
    use tauri_plugin_opener::OpenerExt;
    let resolved = blocking(move || safe_to_open(std::path::Path::new(&path))).await??;
    app.opener()
        .open_path(resolved.to_string_lossy().into_owned(), None::<String>)
        .map_err(|e| format!("open {}: {e}", resolved.display()))
}

#[cfg(test)]
mod tests {
    use super::safe_to_open;

    #[test]
    fn executables_and_scripts_are_never_opened() {
        let dir = std::env::temp_dir().join(format!("yt-open-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let document = dir.join("report.pdf");
        std::fs::write(&document, b"%PDF").unwrap();
        assert!(safe_to_open(&document).is_ok());
        let script = dir.join("run.command");
        std::fs::write(&script, b"echo hi").unwrap();
        assert!(safe_to_open(&script).is_err());
        assert!(safe_to_open(std::path::Path::new("relative.pdf")).is_err());
        assert!(safe_to_open(&dir).is_err());
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let binary = dir.join("tool");
            std::fs::write(&binary, b"\x7fELF").unwrap();
            std::fs::set_permissions(&binary, std::fs::Permissions::from_mode(0o755)).unwrap();
            assert!(safe_to_open(&binary).is_err());
        }
        let _ = std::fs::remove_dir_all(dir);
    }
}
