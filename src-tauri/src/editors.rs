// ============================================================================
// "Open with" — launch the repo (or a file) in an external IDE/editor.
//
// We keep a small catalog of well-known editors, each with a set of absolute
// CLI candidate paths (Homebrew arm64 / Intel / a couple of common installs)
// plus a macOS `.app` bundle name for the `open -a` fallback. `list_editors`
// returns only the ones actually installed so the UI can show a live menu;
// `open_in_editor` launches the chosen one against a path.
// ============================================================================

use crate::blocking;
use crate::logger;

/// One entry in the editor catalog exposed to the frontend.
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EditorInfo {
    id: String,
    label: String,
}

/// Static catalog: (id, label, CLI candidate paths, macOS .app bundle name).
const EDITORS: &[(&str, &str, &[&str], &str)] = &[
    (
        "vscode",
        "VS Code",
        &[
            "/opt/homebrew/bin/code",
            "/usr/local/bin/code",
            "/Applications/Visual Studio Code.app/Contents/Resources/app/bin/code",
        ],
        "Visual Studio Code",
    ),
    (
        "cursor",
        "Cursor",
        &["/opt/homebrew/bin/cursor", "/usr/local/bin/cursor"],
        "Cursor",
    ),
    (
        "zed",
        "Zed",
        &["/opt/homebrew/bin/zed", "/usr/local/bin/zed"],
        "Zed",
    ),
    (
        "sublime",
        "Sublime Text",
        &["/opt/homebrew/bin/subl", "/usr/local/bin/subl"],
        "Sublime Text",
    ),
    (
        "idea",
        "IntelliJ IDEA",
        &["/opt/homebrew/bin/idea", "/usr/local/bin/idea"],
        "IntelliJ IDEA",
    ),
    (
        "webstorm",
        "WebStorm",
        &["/opt/homebrew/bin/webstorm", "/usr/local/bin/webstorm"],
        "WebStorm",
    ),
    (
        "trae",
        "Trae",
        &["/opt/homebrew/bin/trae", "/usr/local/bin/trae"],
        "Trae",
    ),
    (
        "trae-cn",
        "Trae CN",
        &["/opt/homebrew/bin/trae-cn", "/usr/local/bin/trae-cn"],
        "Trae CN",
    ),
];

/// First existing CLI path for an editor entry, if any.
fn editor_cli(candidates: &[&str]) -> Option<String> {
    candidates
        .iter()
        .find(|c| std::path::Path::new(c).exists())
        .map(|c| (*c).to_string())
}

/// True if the macOS `.app` bundle for `app_name` exists (user or system).
fn editor_app_installed(app_name: &str) -> bool {
    let bundle = format!("{app_name}.app");
    ["/Applications", "/System/Applications"]
        .iter()
        .any(|dir| std::path::Path::new(dir).join(&bundle).exists())
        || std::env::var_os("HOME")
            .map(|h| std::path::PathBuf::from(h).join("Applications").join(&bundle).exists())
            .unwrap_or(false)
}

/// Editors that are actually installed (CLI present or `.app` bundle found).
#[tauri::command]
pub async fn list_editors() -> Result<Vec<EditorInfo>, String> {
    blocking(|| {
        EDITORS
            .iter()
            .filter(|(_, _, cli, app)| editor_cli(cli).is_some() || editor_app_installed(app))
            .map(|(id, label, _, _)| EditorInfo {
                id: (*id).to_string(),
                label: (*label).to_string(),
            })
            .collect()
    })
    .await
}

/// Launch `path` in the given editor. Prefers the editor's CLI (best behavior —
/// reuses/opens the folder as a project); falls back to macOS `open -a <App>`.
#[tauri::command]
pub async fn open_in_editor(editor: String, path: String) -> Result<(), String> {
    logger::info(
        "editor",
        &format!("open_in_editor editor={editor:?} path={path:?}"),
    );
    if !std::path::Path::new(&path).is_absolute() {
        return Err(format!("editor path must be absolute: {path:?}"));
    }
    let entry = EDITORS
        .iter()
        .find(|(id, ..)| *id == editor)
        .ok_or_else(|| format!("unknown editor {editor:?}"))?;
    let (_, _, candidates, app_name) = *entry;
    blocking(move || {
        let mut command = match editor_cli(candidates) {
            Some(cli) => {
                let mut command = std::process::Command::new(cli);
                command.arg(&path);
                command
            }
            // macOS fallback: open the folder/file with the registered application.
            None => {
                let mut command = std::process::Command::new("/usr/bin/open");
                command.args(["-a", app_name]).arg(&path);
                command
            }
        };
        let child = command.spawn().map_err(|e| {
            let message = format!("launch editor {app_name:?} for {path:?}: {e}");
            logger::error("editor", &message);
            message
        })?;
        reap(child);
        Ok(())
    })
    .await?
}

/// Wait for a launcher in the background so it never lingers as a zombie.
fn reap(mut child: std::process::Child) {
    let _ = std::thread::Builder::new()
        .name("yterminal-reap".into())
        .spawn(move || {
            let _ = child.wait();
        });
}
