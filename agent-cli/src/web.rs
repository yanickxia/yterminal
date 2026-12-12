use axum::{
    extract::{
        ws::{Message, WebSocket},
        State, WebSocketUpgrade,
    },
    http::{header, HeaderMap, StatusCode, Uri},
    response::{Html, IntoResponse, Redirect, Response},
    routing::{get, post},
    Form, Router,
};
use serde::{Deserialize, Serialize};
use std::{
    collections::HashMap,
    env, fs, io,
    os::unix::fs::OpenOptionsExt,
    path::PathBuf,
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};
use subtle::ConstantTimeEq;
use tokio::sync::mpsc;
use tower_http::services::ServeDir;
use uuid::Uuid;
use yterminal::{
    agent_client::{AgentClient, AgentClientEvent, EVENT_CAPACITY},
    remote_protocol::{
        AgentHello, EventBody, RemoteError, RequestBody, ResponseBody, MAX_FRAME_BYTES,
    },
    ui_frames,
};

const COOKIE: &str = "yterminal_session";
const LOGIN_PAGE: &str = include_str!("web-login.html");
const HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(20);
const KEEPALIVE_INTERVAL: Duration = Duration::from_secs(25);
const MIN_TOKEN_LEN: usize = 16;
const SESSION_TTL: Duration = Duration::from_secs(30 * 24 * 3600);
const MAX_SESSIONS: usize = 64;
const MAX_BINARY_BATCH: usize = 1024 * 1024;
const CONTENT_SECURITY_POLICY: &str = "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; connect-src 'self' ws: wss:; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'";

struct AppState {
    index: String,
    token: String,
    sessions: Mutex<HashMap<String, Instant>>,
    failures: Mutex<u32>,
    origin: Option<String>,
}

impl AppState {
    fn new_session(&self) -> String {
        let id = Uuid::new_v4().simple().to_string() + &Uuid::new_v4().simple().to_string();
        let mut sessions = self.sessions.lock().unwrap_or_else(|e| e.into_inner());
        sessions.retain(|_, created| created.elapsed() < SESSION_TTL);
        if sessions.len() >= MAX_SESSIONS {
            if let Some(oldest) = sessions
                .iter()
                .min_by_key(|(_, created)| **created)
                .map(|(id, _)| id.clone())
            {
                sessions.remove(&oldest);
            }
        }
        sessions.insert(id.clone(), Instant::now());
        id
    }

    fn valid_session(&self, candidate: &str) -> bool {
        let sessions = self.sessions.lock().unwrap_or_else(|e| e.into_inner());
        sessions.iter().any(|(id, created)| {
            created.elapsed() < SESSION_TTL && bool::from(id.as_bytes().ct_eq(candidate.as_bytes()))
        })
    }
}

#[derive(Deserialize)]
struct Login {
    token: String,
}

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
enum Host {
    Local,
    Ssh { target: String },
}

#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
enum BrowserMessage {
    Connect { host: Host, name: String },
    Request { id: u64, request: RequestBody },
    Notify { id: u64, request: RequestBody },
}

#[derive(Serialize)]
#[serde(tag = "type", rename_all = "snake_case")]
enum GatewayMessage {
    Connected {
        hello: AgentHello,
        #[serde(rename = "connectionId")]
        connection_id: Uuid,
    },
    ConnectError {
        message: String,
    },
    Response {
        id: u64,
        result: Result<Option<ResponseBody>, RemoteError>,
    },
    Agent {
        payload: EventBody,
    },
    Diagnostic {
        payload: ConnectionMessage,
    },
    Disconnected {
        payload: ConnectionMessage,
    },
}

#[derive(Serialize)]
struct ConnectionMessage {
    message: String,
}

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let assets = PathBuf::from(env::var("YTERMINAL_WEB_ASSETS").unwrap_or_else(|_| "dist".into()));
    let origin = env::var("YTERMINAL_WEB_ORIGIN")
        .ok()
        .filter(|value| !value.is_empty());
    if let Some(value) = &origin {
        let uri: Uri = value.parse()?;
        if !matches!(uri.scheme_str(), Some("http" | "https"))
            || uri.authority().is_none()
            || value.ends_with('/')
            || uri
                .path_and_query()
                .is_some_and(|path| path.as_str() != "/")
        {
            return Err("YTERMINAL_WEB_ORIGIN must be an HTTP(S) origin such as https://terminal.example.com".into());
        }
    }
    let token = match env::var("YTERMINAL_WEB_TOKEN") {
        Ok(token) if !token.trim().is_empty() => token.trim().to_owned(),
        _ => load_or_create_token(PathBuf::from(env::var("YTERMINAL_WEB_TOKEN_FILE")?))?,
    };
    if token.len() < MIN_TOKEN_LEN {
        return Err(format!(
            "YTERMINAL_WEB_TOKEN must be at least {MIN_TOKEN_LEN} characters; it is the only barrier to a shell"
        )
        .into());
    }
    let state = Arc::new(AppState {
        index: fs::read_to_string(assets.join("index.html"))?,
        token,
        sessions: Mutex::new(HashMap::new()),
        failures: Mutex::new(0),
        origin,
    });
    let app = Router::new()
        .route("/", get(index))
        .route("/login", post(login))
        .route("/api/session", get(session_status))
        .route("/api/host", get(connect))
        .nest_service("/assets", ServeDir::new(assets.join("assets")))
        .with_state(state);
    let bind = env::var("YTERMINAL_WEB_LISTEN").unwrap_or_else(|_| "127.0.0.1:8080".into());
    let listener = tokio::net::TcpListener::bind(bind).await?;
    eprintln!("yterminal Web listening on {}", listener.local_addr()?);
    axum::serve(listener, app).await?;
    Ok(())
}

fn load_or_create_token(path: PathBuf) -> io::Result<String> {
    use std::io::Write;

    match fs::read_to_string(&path) {
        Ok(token) if !token.trim().is_empty() => Ok(token.trim().into()),
        Ok(_) => Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "Web token file is empty",
        )),
        Err(error) if error.kind() == io::ErrorKind::NotFound => {
            let token = Uuid::new_v4().simple().to_string();
            let mut file = fs::OpenOptions::new()
                .create_new(true)
                .mode(0o600)
                .write(true)
                .open(path)?;
            writeln!(file, "{token}")?;
            file.sync_all()?;
            Ok(token)
        }
        Err(error) => Err(error),
    }
}

fn authorized(headers: &HeaderMap, state: &AppState) -> bool {
    headers.get_all(header::COOKIE).iter().any(|cookies| {
        cookies.to_str().is_ok_and(|cookies| {
            cookies.split(';').any(|cookie| {
                cookie
                    .trim()
                    .split_once('=')
                    .is_some_and(|(key, value)| key == COOKIE && state.valid_session(value))
            })
        })
    })
}

fn same_origin(headers: &HeaderMap, state: &AppState) -> bool {
    let Some(origin) = headers
        .get(header::ORIGIN)
        .and_then(|value| value.to_str().ok())
    else {
        return false;
    };
    if let Some(expected) = &state.origin {
        return origin == expected;
    }
    let Some(host) = headers.get(header::HOST).and_then(|value| value.to_str().ok()) else {
        return false;
    };
    // Without a configured origin only loopback names and IP literals are
    // accepted: a DNS-rebinding page always arrives under its own domain name.
    if !rebinding_safe_host(host) {
        return false;
    }
    origin.parse::<Uri>().is_ok_and(|uri| {
        uri.scheme_str() == Some("http")
            && uri
                .authority()
                .is_some_and(|authority| authority.as_str() == host)
    })
}

fn rebinding_safe_host(host: &str) -> bool {
    let name = match host.strip_prefix('[') {
        Some(bracketed) => bracketed.split(']').next().unwrap_or_default(),
        None => host.rsplit_once(':').map_or(host, |(name, _)| name),
    };
    name.eq_ignore_ascii_case("localhost") || name.parse::<std::net::IpAddr>().is_ok()
}

async fn index(State(state): State<Arc<AppState>>, headers: HeaderMap) -> Response {
    let html = if authorized(&headers, &state) {
        state.index.clone()
    } else {
        LOGIN_PAGE.replace("{{error}}", "")
    };
    page(StatusCode::OK, html)
}

fn page(status: StatusCode, html: String) -> Response {
    (
        status,
        [
            (header::CACHE_CONTROL, "no-store"),
            (header::X_FRAME_OPTIONS, "DENY"),
            (header::REFERRER_POLICY, "same-origin"),
            (header::X_CONTENT_TYPE_OPTIONS, "nosniff"),
            (header::CONTENT_SECURITY_POLICY, CONTENT_SECURITY_POLICY),
        ],
        Html(html),
    )
        .into_response()
}

async fn login(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Form(form): Form<Login>,
) -> Response {
    if !same_origin(&headers, &state) {
        return StatusCode::FORBIDDEN.into_response();
    }
    if !bool::from(form.token.trim().as_bytes().ct_eq(state.token.as_bytes())) {
        // Exponential delay per consecutive failure throttles token guessing.
        let failures = {
            let mut failures = state.failures.lock().unwrap_or_else(|e| e.into_inner());
            *failures = failures.saturating_add(1);
            *failures
        };
        let delay = Duration::from_millis(200u64.saturating_mul(1 << failures.min(5)));
        tokio::time::sleep(delay.min(Duration::from_secs(5))).await;
        return page(
            StatusCode::UNAUTHORIZED,
            LOGIN_PAGE.replace("{{error}}", "Invalid access token."),
        );
    }
    *state.failures.lock().unwrap_or_else(|e| e.into_inner()) = 0;
    let secure = if state
        .origin
        .as_ref()
        .is_some_and(|value| value.starts_with("https://"))
    {
        "; Secure"
    } else {
        ""
    };
    (
        [
            (header::CACHE_CONTROL, "no-store".into()),
            (
                header::SET_COOKIE,
                format!(
                    "{COOKIE}={}; Path=/; HttpOnly; SameSite=Strict{secure}",
                    state.new_session()
                ),
            ),
        ],
        Redirect::to("/"),
    )
        .into_response()
}

async fn session_status(State(state): State<Arc<AppState>>, headers: HeaderMap) -> Response {
    let status = if authorized(&headers, &state) {
        StatusCode::NO_CONTENT
    } else {
        StatusCode::UNAUTHORIZED
    };
    (status, [(header::CACHE_CONTROL, "no-store")]).into_response()
}

async fn connect(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    ws: WebSocketUpgrade,
) -> Response {
    if !same_origin(&headers, &state) {
        return StatusCode::FORBIDDEN.into_response();
    }
    if !authorized(&headers, &state) {
        return StatusCode::UNAUTHORIZED.into_response();
    }
    ws.max_message_size(4 * MAX_FRAME_BYTES)
        .max_frame_size(4 * MAX_FRAME_BYTES)
        .on_upgrade(handle_connection)
}

async fn handle_connection(mut ws: WebSocket) {
    let Ok(Some(Ok(Message::Text(text)))) =
        tokio::time::timeout(HANDSHAKE_TIMEOUT, ws.recv()).await
    else {
        return;
    };
    let Ok(BrowserMessage::Connect { host, name }) = serde_json::from_str(&text) else {
        return;
    };
    let (events, mut event_rx) = mpsc::channel(EVENT_CAPACITY);
    let opened = tokio::time::timeout(HANDSHAKE_TIMEOUT, async {
        match host {
            Host::Local => AgentClient::connect_local(name, events)
                .await
                .map(|client| (client, None)),
            Host::Ssh { target } => AgentClient::connect_ssh(&target, &[], name, events)
                .await
                .map(|(client, child)| (client, Some(child))),
        }
    })
    .await
    .unwrap_or_else(|_| Err("Execution host handshake timed out".into()));
    let (client, _ssh_child) = match opened {
        Ok(connection) => connection,
        Err(message) => {
            // The SSH client's error includes actionable host-key or login diagnostics.
            let _ = send(&mut ws, GatewayMessage::ConnectError { message }).await;
            return;
        }
    };
    if !send(
        &mut ws,
        GatewayMessage::Connected {
            hello: client.hello.clone(),
            connection_id: Uuid::new_v4(),
        },
    )
    .await
    {
        return;
    }

    // Requests are forwarded to the agent in arrival order but answered as
    // they complete, so one slow attach replay or git query never holds up
    // keystrokes. Successful notifications are not acknowledged at all.
    let (requests, mut request_rx) = mpsc::channel::<BrowserRequest>(1024);
    let (replies, mut reply_rx) = mpsc::channel(1024);
    let worker = tokio::spawn(async move {
        while let Some(BrowserRequest { id, request, notify }) = request_rx.recv().await {
            if notify {
                if let Err(error) = client.notify(request).await {
                    if replies
                        .send(GatewayMessage::Response {
                            id,
                            result: Err(error),
                        })
                        .await
                        .is_err()
                    {
                        break;
                    }
                }
                continue;
            }
            match client.start_request(request).await {
                Ok(pending) => {
                    let replies = replies.clone();
                    tokio::spawn(async move {
                        let result = pending.await.map(Some);
                        let _ = replies.send(GatewayMessage::Response { id, result }).await;
                    });
                }
                Err(error) => {
                    if replies
                        .send(GatewayMessage::Response {
                            id,
                            result: Err(error),
                        })
                        .await
                        .is_err()
                    {
                        break;
                    }
                }
            }
        }
    });
    let mut keepalive = tokio::time::interval_at(
        tokio::time::Instant::now() + KEEPALIVE_INTERVAL,
        KEEPALIVE_INTERVAL,
    );
    loop {
        let outbound = tokio::select! {
            inbound = ws.recv() => {
                let request = match inbound {
                    Some(Ok(Message::Text(text))) => match serde_json::from_str(&text) {
                        Ok(BrowserMessage::Request { id, request }) => BrowserRequest { id, request, notify: false },
                        Ok(BrowserMessage::Notify { id, request }) => BrowserRequest { id, request, notify: true },
                        _ => break,
                    },
                    Some(Ok(Message::Binary(bytes))) => match decode_binary_request(&bytes) {
                        Ok(request) => request,
                        Err(_) => break,
                    },
                    Some(Ok(Message::Ping(_) | Message::Pong(_))) => continue,
                    _ => break,
                };
                if requests.try_send(request).is_err() { break; }
                continue;
            }
            event = event_rx.recv() => match event {
                Some(event) => {
                    // Pack every byte event already queued into one binary
                    // frame; JSON events flush the pending frame first so the
                    // stream order is preserved.
                    let mut batch = Vec::new();
                    let mut pending = Some(event);
                    let mut json = None;
                    while let Some(event) = pending.take() {
                        match event {
                            AgentClientEvent::Message(body) if ui_frames::encode_event(&body, &mut batch) => {
                                if batch.len() < MAX_BINARY_BATCH {
                                    pending = event_rx.try_recv().ok();
                                }
                            }
                            other => json = Some(other),
                        }
                    }
                    if !batch.is_empty() && !send_frame(&mut ws, Message::Binary(batch.into())).await {
                        break;
                    }
                    match json {
                        None => continue,
                        Some(AgentClientEvent::Message(payload)) => GatewayMessage::Agent { payload },
                        Some(AgentClientEvent::Diagnostic(message)) => GatewayMessage::Diagnostic {
                            payload: ConnectionMessage { message },
                        },
                        Some(AgentClientEvent::Disconnected(message)) => GatewayMessage::Disconnected {
                            payload: ConnectionMessage { message },
                        },
                    }
                }
                None => break,
            },
            reply = reply_rx.recv() => match reply {
                Some(message) => message,
                None => break,
            },
            _ = keepalive.tick() => {
                if !send_frame(&mut ws, Message::Ping(Default::default())).await {
                    break;
                }
                continue;
            },
        };
        let disconnected = matches!(outbound, GatewayMessage::Disconnected { .. });
        if !send(&mut ws, outbound).await || disconnected {
            break;
        }
    }
    worker.abort();
}

struct BrowserRequest {
    id: u64,
    request: RequestBody,
    notify: bool,
}

/// Binary upstream frame: `u32 LE request id` + `u8 mode` (0 notify,
/// 1 request) + a `ui_frames` request body.
fn decode_binary_request(bytes: &[u8]) -> Result<BrowserRequest, String> {
    if bytes.len() < 5 {
        return Err("truncated binary request".into());
    }
    let id = u32::from_le_bytes([bytes[0], bytes[1], bytes[2], bytes[3]]) as u64;
    let notify = match bytes[4] {
        0 => true,
        1 => false,
        other => return Err(format!("unknown binary request mode {other}")),
    };
    Ok(BrowserRequest {
        id,
        request: ui_frames::decode_request(&bytes[5..])?,
        notify,
    })
}

async fn send(ws: &mut WebSocket, message: GatewayMessage) -> bool {
    let Ok(json) = serde_json::to_string(&message) else {
        return false;
    };
    send_frame(ws, Message::Text(json.into())).await
}

async fn send_frame(ws: &mut WebSocket, message: Message) -> bool {
    matches!(
        tokio::time::timeout(Duration::from_secs(10), ws.send(message)).await,
        Ok(Ok(()))
    )
}
