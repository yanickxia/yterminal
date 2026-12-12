// yterminal Tauri backend. Live PTYs and shared workspace state are owned by
// the per-user yterminal-agent; this binary hosts the GUI IPC proxy and can
// also enter the agent's daemon/connect modes for packaged installations.

#![cfg_attr(
    all(not(debug_assertions), target_os = "windows"),
    windows_subsystem = "windows"
)]

mod ai;
#[cfg(unix)]
#[path = "bin/yterminal-agent.rs"]
mod agent_cli_entry;
#[cfg(unix)]
mod agent_service;
mod clipboard;
mod config;
mod editors;
mod files;
mod fonts;
#[cfg(unix)]
mod host_connection;
#[cfg(target_os = "linux")]
mod linux_ime;
mod logger;
mod process;
#[cfg(unix)]
mod remote_agent_install;
mod scrollback;
mod updater;

use tauri::Manager;

/// Run blocking IO on the blocking pool. In Tauri 2 a plain synchronous
/// command executes on the main thread, so a slow disk, `git`, `lsof` or font
/// scan would freeze every window; IO commands are async and funnel here.
pub(crate) async fn blocking<T: Send + 'static>(
    f: impl FnOnce() -> T + Send + 'static,
) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(f)
        .await
        .map_err(|e| format!("background task failed: {e}"))
}

#[tauri::command]
fn open_devtools(app: tauri::AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        window.open_devtools();
    }
}

fn main() {
    #[cfg(unix)]
    {
        let command = std::env::args().nth(1);
        if command.as_deref() == Some("--agent-daemon") {
            let runtime = tokio::runtime::Runtime::new().expect("create yterminal-agent runtime");
            let result = runtime.block_on(yterminal::agent::run_daemon(None, None));
            if let Err(error) = result {
                eprintln!("yterminal-agent: {error}");
                std::process::exit(1);
            }
            return;
        }
        if command
            .as_deref()
            .is_some_and(agent_cli_entry::handles_command)
        {
            let runtime =
                tokio::runtime::Runtime::new().expect("create yterminal-agent CLI runtime");
            if let Err(error) = runtime.block_on(agent_cli_entry::run()) {
                eprintln!("yterminal-agent: {error}");
                std::process::exit(1);
            }
            return;
        }
    }
    logger::info(
        "main",
        &format!("yterminal {} starting", env!("CARGO_PKG_VERSION")),
    );
    #[cfg(target_os = "linux")]
    linux_ime::ensure_ime_env();
    let builder = tauri::Builder::default();
    #[cfg(unix)]
    let builder = builder.manage(host_connection::HostConnectionState::default());
    builder
        .plugin(tauri_plugin_os::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_process::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_clipboard_manager::init())
        .invoke_handler(tauri::generate_handler![
            clipboard::clipboard_read_text,
            clipboard::clipboard_write_text,
            config::default_shell,
            config::config_file_path,
            config::read_config,
            config::write_config,
            fonts::list_fonts,
            fonts::refresh_fonts,
            process::process_cwd,
            process::process_env,
            files::path_is_file,
            files::read_text_file,
            files::git_status,
            files::git_diff,
            files::open_local_path,
            editors::list_editors,
            editors::open_in_editor,
            ai::ai_chat_stream,
            ai::ai_chat_cancel,
            ai::ai_chat_tools,
            updater::check_update,
            updater::install_kind,
            updater::download_deb_update,
            updater::install_deb_update,
            updater::fetch_latest_json,
            scrollback::scrollback_save,
            scrollback::scrollback_load_all,
            scrollback::scrollback_clear,
            scrollback::scrollback_prune,
            logger::log_events,
            logger::set_log_verbose,
            logger::get_log_verbose,
            logger::log_dir_path,
            logger::clear_logs,
            logger::export_logs,
            #[cfg(unix)]
            host_connection::host_connect,
            #[cfg(unix)]
            host_connection::host_request,
            #[cfg(unix)]
            host_connection::host_notify,
            #[cfg(unix)]
            host_connection::host_send_bytes,
            #[cfg(unix)]
            host_connection::host_disconnect,
            #[cfg(unix)]
            agent_service::agent_service_status,
            #[cfg(unix)]
            agent_service::install_agent_service,
            #[cfg(unix)]
            agent_service::hot_restart_agent_service,
            open_devtools
        ])
        .build(tauri::generate_context!())
        .expect("error while building yterminal")
        .run(|_app, _event| {
            #[cfg(unix)]
            if matches!(_event, tauri::RunEvent::Exit) {
                let state = _app.state::<host_connection::HostConnectionState>();
                tauri::async_runtime::block_on(state.close_all());
            }
        });
}
