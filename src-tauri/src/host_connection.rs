use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::PathBuf;
use std::process::Stdio;
use std::sync::Arc;
use tauri::ipc::{Channel, InvokeBody, InvokeResponseBody};
use tokio::process::Child;
use tokio::sync::{mpsc, Mutex, RwLock};
use uuid::Uuid;
use yterminal::agent::paths;
use yterminal::agent_client::{AgentClient, AgentClientEvent, SshLocalForward, EVENT_CAPACITY};
use yterminal::remote_protocol::{AgentHello, EventBody, RemoteError, RequestBody, ResponseBody};
use yterminal::ui_frames;

use crate::remote_agent_install::{install_if_missing, InstallOptions};

/// Upper bound for one batched binary message to the WebView.
const MAX_BINARY_BATCH: usize = 1024 * 1024;

struct HostConnection {
    client: AgentClient,
    ssh_child: Mutex<Option<Child>>,
}

#[derive(Default)]
pub struct HostConnectionState {
    connections: Arc<RwLock<HashMap<String, HostConnection>>>,
}

impl HostConnectionState {
    pub async fn close_all(&self) {
        // The OpenSSH children are kill-on-drop. Active forwarding channels
        // can otherwise keep OpenSSH alive after the app's stdio is gone.
        self.connections.write().await.clear();
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HostConnectOptions {
    pub kind: String,
    pub ssh_target: Option<String>,
    #[serde(default)]
    pub local_forwards: Vec<SshLocalForward>,
    pub name: Option<String>,
    pub install_agent: Option<InstallOptions>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HostConnectionInfo {
    pub connection_id: String,
    pub hello: AgentHello,
}

#[derive(Debug, Clone, Serialize)]
#[serde(tag = "type", content = "payload", rename_all = "snake_case")]
pub enum HostEvent {
    Agent(EventBody),
    Diagnostic { message: String },
    Disconnected { message: String },
    InstallProgress { message: String },
}

fn json_event(event: &HostEvent) -> InvokeResponseBody {
    InvokeResponseBody::Json(serde_json::to_string(event).unwrap_or_else(|_| "null".into()))
}

#[tauri::command]
pub async fn host_connect(
    options: HostConnectOptions,
    on_event: Channel<InvokeResponseBody>,
    state: tauri::State<'_, HostConnectionState>,
) -> Result<HostConnectionInfo, String> {
    let (event_tx, mut event_rx) = mpsc::channel(EVENT_CAPACITY);
    let name = options.name.unwrap_or_else(|| "yterminal".into());
    let (client, ssh_child) = match options.kind.as_str() {
        "local" => {
            ensure_local_agent().await?;
            (AgentClient::connect_local(name, event_tx).await?, None)
        }
        "ssh" => {
            let target = options
                .ssh_target
                .as_deref()
                .ok_or_else(|| "sshTarget is required".to_string())?;
            if let Some(install) = options.install_agent.as_ref() {
                install_if_missing(target, install, |message| {
                    let _ = on_event.send(json_event(&HostEvent::InstallProgress {
                        message: message.into(),
                    }));
                })
                .await
                .map_err(|error| format!("Agent setup failed: {error}"))?;
            }
            let (client, child) =
                AgentClient::connect_ssh(target, &options.local_forwards, name, event_tx).await?;
            (client, Some(child))
        }
        other => return Err(format!("unknown host connection kind: {other}")),
    };
    let connection_id = Uuid::new_v4().to_string();
    let hello = client.hello.clone();
    let connections = state.connections.clone();
    state.connections.write().await.insert(
        connection_id.clone(),
        HostConnection {
            client,
            ssh_child: Mutex::new(ssh_child),
        },
    );
    let cleanup_connection_id = connection_id.clone();
    tokio::spawn(async move {
        let channel_closed = forward_events(&mut event_rx, &on_event).await;
        if channel_closed {
            if let Some(connection) = connections.write().await.remove(&cleanup_connection_id) {
                close_connection(connection).await;
            }
        }
    });
    Ok(HostConnectionInfo {
        connection_id,
        hello,
    })
}

/// Forward agent events to the WebView in order. Consecutive output and
/// checkpoint events already queued are packed into one binary message, so a
/// burst costs one IPC delivery instead of one per 4 KiB chunk. Returns true
/// when the WebView side of the channel is gone.
async fn forward_events(
    events: &mut mpsc::Receiver<AgentClientEvent>,
    channel: &Channel<InvokeResponseBody>,
) -> bool {
    while let Some(first) = events.recv().await {
        let mut batch = Vec::new();
        let mut next = Some(first);
        while let Some(event) = next.take() {
            let encoded = matches!(
                &event,
                AgentClientEvent::Message(body) if ui_frames::encode_event(body, &mut batch)
            );
            if !encoded {
                if !batch.is_empty()
                    && channel
                        .send(InvokeResponseBody::Raw(std::mem::take(&mut batch)))
                        .is_err()
                {
                    return true;
                }
                let event = match event {
                    AgentClientEvent::Message(body) => HostEvent::Agent(body),
                    AgentClientEvent::Diagnostic(message) => HostEvent::Diagnostic { message },
                    AgentClientEvent::Disconnected(message) => HostEvent::Disconnected { message },
                };
                if channel.send(json_event(&event)).is_err() {
                    return true;
                }
            }
            if batch.len() >= MAX_BINARY_BATCH
                && channel
                    .send(InvokeResponseBody::Raw(std::mem::take(&mut batch)))
                    .is_err()
            {
                return true;
            }
            next = events.try_recv().ok();
        }
        if !batch.is_empty() && channel.send(InvokeResponseBody::Raw(batch)).is_err() {
            return true;
        }
    }
    false
}

async fn connection_client(
    state: &HostConnectionState,
    connection_id: &str,
) -> Result<AgentClient, RemoteError> {
    state
        .connections
        .read()
        .await
        .get(connection_id)
        .map(|connection| connection.client.clone())
        .ok_or_else(|| RemoteError::new("connection_not_found", connection_id))
}

#[tauri::command]
pub async fn host_request(
    connection_id: String,
    request: RequestBody,
    state: tauri::State<'_, HostConnectionState>,
) -> Result<ResponseBody, RemoteError> {
    connection_client(&state, &connection_id)
        .await?
        .request(request)
        .await
}

#[tauri::command]
pub async fn host_notify(
    connection_id: String,
    request: RequestBody,
    state: tauri::State<'_, HostConnectionState>,
) -> Result<(), RemoteError> {
    connection_client(&state, &connection_id)
        .await?
        .notify(request)
        .await
}

/// Raw-body counterpart of `host_request`/`host_notify` for PTY input and
/// checkpoint chunks (see `ui_frames`). The connection id and whether to wait
/// for the agent's response travel as headers.
#[tauri::command]
pub async fn host_send_bytes(
    request: tauri::ipc::Request<'_>,
    state: tauri::State<'_, HostConnectionState>,
) -> Result<Option<ResponseBody>, RemoteError> {
    let header = |name: &str| {
        request
            .headers()
            .get(name)
            .and_then(|value| value.to_str().ok())
            .map(str::to_string)
    };
    let connection_id = header("x-yterminal-connection")
        .ok_or_else(|| RemoteError::new("invalid_request", "missing connection header"))?;
    let wait = header("x-yterminal-mode").as_deref() == Some("request");
    let InvokeBody::Raw(bytes) = request.body() else {
        return Err(RemoteError::new("invalid_request", "expected a binary body"));
    };
    let body = ui_frames::decode_request(bytes)
        .map_err(|message| RemoteError::new("invalid_request", message))?;
    let client = connection_client(&state, &connection_id).await?;
    if wait {
        client.request(body).await.map(Some)
    } else {
        client.notify(body).await.map(|()| None)
    }
}

#[tauri::command]
pub async fn host_disconnect(
    connection_id: String,
    state: tauri::State<'_, HostConnectionState>,
) -> Result<(), String> {
    if let Some(connection) = state.connections.write().await.remove(&connection_id) {
        close_connection(connection).await;
    }
    Ok(())
}

async fn close_connection(connection: HostConnection) {
    if let Some(mut child) = connection.ssh_child.lock().await.take() {
        let _ = child.start_kill();
        let _ = tokio::time::timeout(std::time::Duration::from_secs(2), child.wait()).await;
    }
}

async fn ensure_local_agent() -> Result<(), String> {
    if paths::connect_default().await.is_ok() {
        return Ok(());
    }
    let (program, args) = locate_agent_command()?;
    let mut command = std::process::Command::new(&program);
    command
        .args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    {
        use std::os::unix::process::CommandExt;
        // A new session detaches the daemon from the GUI's terminal and
        // process group: Ctrl+C in `tauri dev` or closing the terminal that
        // launched an AppImage must not kill every shell the daemon owns.
        unsafe {
            command.pre_exec(|| {
                if libc::setsid() == -1 {
                    return Err(std::io::Error::last_os_error());
                }
                Ok(())
            });
        }
    }
    let mut child = command
        .spawn()
        .map_err(|e| format!("start local yterminal-agent {}: {e}", program.display()))?;
    // Reap the daemon if it ever exits while this GUI is running.
    let _ = std::thread::Builder::new()
        .name("yterminal-agent-reap".into())
        .spawn(move || {
            let _ = child.wait();
        });
    let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(5);
    loop {
        if paths::connect_default().await.is_ok() {
            return Ok(());
        }
        if tokio::time::Instant::now() >= deadline {
            return Err(format!(
                "local yterminal-agent did not create {}",
                paths::socket_path().display()
            ));
        }
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    }
}

fn locate_agent_command() -> Result<(PathBuf, Vec<String>), String> {
    if let Some(path) = std::env::var_os("YTERMINAL_AGENT_PATH") {
        return Ok((PathBuf::from(path), vec!["daemon".into()]));
    }
    let current = std::env::current_exe().map_err(|e| format!("current executable: {e}"))?;
    if let Some(dir) = current.parent() {
        let sibling = dir.join("yterminal-agent");
        if sibling.is_file() {
            return Ok((sibling, vec!["daemon".into()]));
        }
        // macOS app bundles place helper executables in Contents/MacOS or
        // Contents/Resources depending on the bundler configuration.
        let resource = dir.join("../Resources/yterminal-agent");
        if resource.is_file() {
            return Ok((resource, vec!["daemon".into()]));
        }
    }
    // Development fallback: the Tauri executable itself understands this
    // private mode, so `tauri dev` does not require a separately built sidecar.
    // It also guarantees that a stopped/outdated installed service cannot
    // prevent the new GUI from starting far enough to offer "Install update".
    Ok((current, vec!["--agent-daemon".into()]))
}
