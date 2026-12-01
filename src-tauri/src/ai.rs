//! LLM HTTP proxy for the AI sidebar.
//!
//! The WebView can't call third-party LLM endpoints directly (CORS + we don't
//! want the API key exposed to arbitrary page script), so these commands are
//! the one egress point. The frontend only speaks the OpenAI shape; requests
//! for an Anthropic provider are translated to and from the Messages API.

use futures_util::StreamExt;
use std::collections::HashMap;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;
use tauri::ipc::Channel;
use tokio::sync::Notify;

/// One client for every request so TLS sessions and connections are reused
/// across an agent loop's round trips.
fn http_client() -> Result<&'static reqwest::Client, String> {
    static CLIENT: OnceLock<reqwest::Client> = OnceLock::new();
    if let Some(client) = CLIENT.get() {
        return Ok(client);
    }
    let client = reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(15))
        // Idle time between body reads. A half-open connection after sleep or
        // a network change otherwise left the sidebar "sending" forever.
        .read_timeout(Duration::from_secs(300))
        .tcp_keepalive(Duration::from_secs(30))
        .build()
        .map_err(|e| format!("build http client: {e}"))?;
    Ok(CLIENT.get_or_init(|| client))
}

/// Upper bound for one non-streaming round trip (agent tool calls).
const TOOLS_REQUEST_TIMEOUT: Duration = Duration::from_secs(600);

/// One chat message in the OpenAI `/chat/completions` shape.
#[derive(serde::Deserialize, serde::Serialize)]
pub struct AiMessage {
    role: String,
    content: String,
}

/// Default provider kind for requests that predate the `kind` field.
fn default_provider_kind() -> String {
    "openai".to_string()
}

/// True when the provider speaks the Anthropic Messages API.
fn is_anthropic(kind: &str) -> bool {
    kind.eq_ignore_ascii_case("anthropic")
}

/// Anthropic API version header value. Pinned; bump deliberately.
const ANTHROPIC_VERSION: &str = "2023-06-01";
/// Anthropic requires an explicit output cap (OpenAI defaults it). Generous
/// enough for chat + agent replies without risking a runaway bill.
const ANTHROPIC_MAX_TOKENS: u64 = 4096;

// --- Anthropic <-> OpenAI translation ---------------------------------------
// The frontend only ever speaks the OpenAI shape; these helpers adapt it to and
// from the Anthropic Messages API so an Anthropic provider is a drop-in.

/// Split OpenAI-style `AiMessage`s into (system_prompt, anthropic_messages).
/// Anthropic takes the system prompt as a top-level field and only allows
/// user/assistant turns in `messages`.
fn anthropic_from_simple(messages: &[AiMessage]) -> (String, Vec<serde_json::Value>) {
    let mut system = String::new();
    let mut out = Vec::new();
    for m in messages {
        if m.role == "system" {
            if !system.is_empty() {
                system.push_str("\n\n");
            }
            system.push_str(&m.content);
        } else {
            out.push(serde_json::json!({ "role": m.role, "content": m.content }));
        }
    }
    (system, out)
}

/// Translate an OpenAI-shape message array (which may include assistant
/// `tool_calls` and `tool`-role results) into Anthropic's (system, messages)
/// form. Tool results become `tool_result` blocks inside a user message;
/// assistant tool calls become `tool_use` blocks.
fn anthropic_from_openai_messages(
    messages: &serde_json::Value,
) -> (String, Vec<serde_json::Value>) {
    let mut system = String::new();
    let mut out: Vec<serde_json::Value> = Vec::new();
    let Some(arr) = messages.as_array() else {
        return (system, out);
    };
    for m in arr {
        let role = m.get("role").and_then(|r| r.as_str()).unwrap_or("");
        match role {
            "system" => {
                if let Some(c) = m.get("content").and_then(|c| c.as_str()) {
                    if !system.is_empty() {
                        system.push_str("\n\n");
                    }
                    system.push_str(c);
                }
            }
            "tool" => {
                // A tool result. Anthropic carries these as tool_result blocks
                // in a user message; merge consecutive results into one.
                let block = serde_json::json!({
                    "type": "tool_result",
                    "tool_use_id": m.get("tool_call_id").and_then(|v| v.as_str()).unwrap_or(""),
                    "content": m.get("content").and_then(|v| v.as_str()).unwrap_or(""),
                });
                if let Some(last) = out.last_mut() {
                    if last.get("role").and_then(|r| r.as_str()) == Some("user") {
                        if let Some(blocks) = last.get_mut("content").and_then(|c| c.as_array_mut())
                        {
                            blocks.push(block);
                            continue;
                        }
                    }
                }
                out.push(serde_json::json!({ "role": "user", "content": [block] }));
            }
            "assistant" => {
                let mut blocks: Vec<serde_json::Value> = Vec::new();
                if let Some(text) = m.get("content").and_then(|c| c.as_str()) {
                    if !text.is_empty() {
                        blocks.push(serde_json::json!({ "type": "text", "text": text }));
                    }
                }
                if let Some(calls) = m.get("tool_calls").and_then(|c| c.as_array()) {
                    for call in calls {
                        let id = call.get("id").and_then(|v| v.as_str()).unwrap_or("");
                        let func = call.get("function");
                        let name = func
                            .and_then(|f| f.get("name"))
                            .and_then(|v| v.as_str())
                            .unwrap_or("");
                        let args_str = func
                            .and_then(|f| f.get("arguments"))
                            .and_then(|v| v.as_str())
                            .unwrap_or("{}");
                        let input: serde_json::Value =
                            serde_json::from_str(args_str).unwrap_or(serde_json::json!({}));
                        blocks.push(serde_json::json!({
                            "type": "tool_use",
                            "id": id,
                            "name": name,
                            "input": input,
                        }));
                    }
                }
                out.push(serde_json::json!({ "role": "assistant", "content": blocks }));
            }
            // user (and any unknown role) → plain string content.
            _ => {
                let content = m.get("content").cloned().unwrap_or(serde_json::json!(""));
                out.push(serde_json::json!({ "role": "user", "content": content }));
            }
        }
    }
    (system, out)
}

/// Translate an OpenAI `tools` array into Anthropic's tool schema
/// (`{name, description, input_schema}` per entry).
fn anthropic_tools_from_openai(tools: &serde_json::Value) -> serde_json::Value {
    let Some(arr) = tools.as_array() else {
        return serde_json::json!([]);
    };
    let mapped: Vec<serde_json::Value> = arr
        .iter()
        .filter_map(|t| {
            let f = t.get("function")?;
            Some(serde_json::json!({
                "name": f.get("name").and_then(|v| v.as_str()).unwrap_or(""),
                "description": f.get("description").and_then(|v| v.as_str()).unwrap_or(""),
                "input_schema": f.get("parameters").cloned().unwrap_or(serde_json::json!({
                    "type": "object", "properties": {}
                })),
            }))
        })
        .collect();
    serde_json::Value::Array(mapped)
}

/// Convert an Anthropic message response (`content` blocks + `stop_reason`)
/// into the OpenAI assistant-message shape the frontend expects
/// (`{role, content, tool_calls}`).
fn anthropic_response_to_openai_message(resp: &serde_json::Value) -> serde_json::Value {
    let mut text = String::new();
    let mut tool_calls: Vec<serde_json::Value> = Vec::new();
    if let Some(arr) = resp.get("content").and_then(|c| c.as_array()) {
        for block in arr {
            match block.get("type").and_then(|t| t.as_str()) {
                Some("text") => {
                    if let Some(t) = block.get("text").and_then(|t| t.as_str()) {
                        text.push_str(t);
                    }
                }
                Some("tool_use") => {
                    let id = block.get("id").and_then(|v| v.as_str()).unwrap_or("");
                    let name = block.get("name").and_then(|v| v.as_str()).unwrap_or("");
                    let input = block.get("input").cloned().unwrap_or(serde_json::json!({}));
                    tool_calls.push(serde_json::json!({
                        "id": id,
                        "type": "function",
                        "function": {
                            "name": name,
                            "arguments": input.to_string(),
                        },
                    }));
                }
                _ => {}
            }
        }
    }
    let mut msg = serde_json::json!({ "role": "assistant" });
    msg["content"] = if text.is_empty() {
        serde_json::Value::Null
    } else {
        serde_json::Value::String(text)
    };
    if !tool_calls.is_empty() {
        msg["tool_calls"] = serde_json::Value::Array(tool_calls);
    }
    msg
}

/// Extract the text delta from one parsed OpenAI SSE chunk
/// (`choices[0].delta.content`), or None if this chunk carries no text.
fn delta_text(chunk: &serde_json::Value) -> Option<String> {
    chunk
        .get("choices")
        .and_then(|c| c.get(0))
        .and_then(|c| c.get("delta"))
        .and_then(|d| d.get("content"))
        .and_then(|c| c.as_str())
        .map(|s| s.to_string())
}

/// Extract the text delta from one parsed Anthropic SSE chunk. Text arrives as
/// `content_block_delta` events whose `delta.type` is `text_delta`.
fn anthropic_delta_text(chunk: &serde_json::Value) -> Option<String> {
    let delta = chunk.get("delta")?;
    if delta.get("type").and_then(|t| t.as_str()) == Some("text_delta") {
        return delta.get("text").and_then(|t| t.as_str()).map(String::from);
    }
    None
}

/// One event pushed to the frontend over the streaming channel. Tagged so the
/// TS side can switch on `event`.
#[derive(Clone, serde::Serialize)]
#[serde(tag = "event", rename_all = "camelCase")]
pub enum AiStreamEvent {
    /// An incremental slice of assistant text.
    Delta { text: String },
    /// The stream finished normally (or was cancelled).
    Done,
    /// The stream ended with an error (message is user-facing).
    Error { message: String },
}

/// Cancellation registry: a request id maps to a notifier the running request
/// waits on alongside the network, so Stop also works while waiting for the
/// response headers or during a long gap between chunks.
fn ai_cancels() -> &'static Mutex<HashMap<String, Arc<Notify>>> {
    static AI_CANCELS: OnceLock<Mutex<HashMap<String, Arc<Notify>>>> = OnceLock::new();
    AI_CANCELS.get_or_init(|| Mutex::new(HashMap::new()))
}

/// Register a cancellable request; the guard removes it however we return.
fn register_cancel(id: &str) -> (Arc<Notify>, CancelGuard) {
    let notify = Arc::new(Notify::new());
    if let Ok(mut map) = ai_cancels().lock() {
        map.insert(id.to_string(), notify.clone());
    }
    (notify, CancelGuard { id: id.to_string() })
}

struct CancelGuard {
    id: String,
}

impl Drop for CancelGuard {
    fn drop(&mut self) {
        if let Ok(mut map) = ai_cancels().lock() {
            map.remove(&self.id);
        }
    }
}

/// Cancel an in-flight stream or tool request. No-op if the id is unknown
/// (already finished) — the frontend can fire this optimistically.
#[tauri::command(async)]
pub fn ai_chat_cancel(stream_id: String) {
    if let Ok(map) = ai_cancels().lock() {
        if let Some(notify) = map.get(&stream_id) {
            // notify_one stores a permit when the request is between awaits.
            notify.notify_one();
        }
    }
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AiStreamRequest {
    #[serde(default = "default_provider_kind")]
    kind: String,
    base_url: String,
    api_key: String,
    model: String,
    messages: Vec<AiMessage>,
    /// Opaque id the frontend picks; used to cancel this specific stream.
    stream_id: String,
}

/// What one complete SSE line means for the stream.
#[derive(Debug, PartialEq, Eq)]
enum SseLine {
    Ignore,
    Delta(String),
    Done,
    Error(String),
}

fn parse_sse_line(line: &str, anthropic: bool) -> SseLine {
    let Some(payload) = line.trim().strip_prefix("data:") else {
        return SseLine::Ignore; // comments / blank lines / event: fields
    };
    let payload = payload.trim();
    if payload == "[DONE]" {
        return SseLine::Done;
    }
    let Ok(chunk) = serde_json::from_str::<serde_json::Value>(payload) else {
        return SseLine::Ignore;
    };
    // Providers report mid-stream failures (overload, quota, moderation) as an
    // event rather than an HTTP status; dropping it showed an empty reply.
    let error = if anthropic {
        (chunk.get("type").and_then(|t| t.as_str()) == Some("error")).then(|| chunk.get("error"))
    } else {
        chunk.get("error").filter(|error| !error.is_null()).map(Some)
    };
    if let Some(error) = error {
        let message = error
            .and_then(|e| e.get("message").and_then(|m| m.as_str()).map(str::to_string))
            .or_else(|| error.map(|e| e.to_string()))
            .unwrap_or_else(|| payload.to_string());
        return SseLine::Error(format!("provider error: {message}"));
    }
    if anthropic {
        // Anthropic streams typed events; a `message_stop` marks the end
        // (there's no `[DONE]` sentinel).
        if chunk.get("type").and_then(|t| t.as_str()) == Some("message_stop") {
            return SseLine::Done;
        }
        return anthropic_delta_text(&chunk)
            .filter(|text| !text.is_empty())
            .map_or(SseLine::Ignore, SseLine::Delta);
    }
    delta_text(&chunk)
        .filter(|text| !text.is_empty())
        .map_or(SseLine::Ignore, SseLine::Delta)
}

/// Split every complete `\n`-terminated line off the front of `buf`. Lines
/// are cut at the byte level, so a multi-byte character split across network
/// reads is decoded only once both halves have arrived.
fn take_lines(buf: &mut Vec<u8>) -> Vec<String> {
    let mut lines = Vec::new();
    while let Some(newline) = buf.iter().position(|byte| *byte == b'\n') {
        let line: Vec<u8> = buf.drain(..=newline).collect();
        lines.push(String::from_utf8_lossy(&line).into_owned());
    }
    lines
}

/// Stream a chat completion, pushing `AiStreamEvent`s down `on_event`. Returns
/// Ok(()) once the stream ends (normally, cancelled, or errored — the error is
/// delivered as an `Error` event, not as an `Err`, so the channel always sees a
/// terminal event).
#[tauri::command]
pub async fn ai_chat_stream(
    req: AiStreamRequest,
    on_event: Channel<AiStreamEvent>,
) -> Result<(), String> {
    let base = req.base_url.trim().trim_end_matches('/');
    if base.is_empty() {
        let _ = on_event.send(AiStreamEvent::Error {
            message: "AI base URL is empty — configure a provider first".into(),
        });
        return Ok(());
    }
    if req.api_key.trim().is_empty() {
        let _ = on_event.send(AiStreamEvent::Error {
            message: "AI API key is empty — configure a provider first".into(),
        });
        return Ok(());
    }
    let anthropic = is_anthropic(&req.kind);
    let (url, body) = if anthropic {
        let (system, messages) = anthropic_from_simple(&req.messages);
        let mut body = serde_json::json!({
            "model": req.model,
            "messages": messages,
            "max_tokens": ANTHROPIC_MAX_TOKENS,
            "stream": true,
        });
        if !system.is_empty() {
            body["system"] = serde_json::Value::String(system);
        }
        (format!("{base}/v1/messages"), body)
    } else {
        (
            format!("{base}/chat/completions"),
            serde_json::json!({
                "model": req.model,
                "messages": req.messages,
                "stream": true,
            }),
        )
    };

    let (cancel, _guard) = register_cancel(&req.stream_id);
    let client = match http_client() {
        Ok(client) => client,
        Err(message) => {
            let _ = on_event.send(AiStreamEvent::Error { message });
            return Ok(());
        }
    };
    let request = if anthropic {
        client
            .post(&url)
            .header("x-api-key", req.api_key.trim())
            .header("anthropic-version", ANTHROPIC_VERSION)
            .json(&body)
    } else {
        client
            .post(&url)
            .bearer_auth(req.api_key.trim())
            .json(&body)
    };
    let resp = tokio::select! {
        biased;
        _ = cancel.notified() => {
            let _ = on_event.send(AiStreamEvent::Done);
            return Ok(());
        }
        result = request.send() => match result {
            Ok(r) => r,
            Err(e) => {
                let _ = on_event.send(AiStreamEvent::Error {
                    message: format!("request to {url} failed: {e}"),
                });
                return Ok(());
            }
        },
    };

    if !resp.status().is_success() {
        let status = resp.status();
        let text = resp.text().await.unwrap_or_default();
        let snippet: String = text.chars().take(500).collect();
        let _ = on_event.send(AiStreamEvent::Error {
            message: format!("provider returned {status}: {snippet}"),
        });
        return Ok(());
    }

    let mut stream = resp.bytes_stream();
    let mut buf: Vec<u8> = Vec::new();
    loop {
        let next = tokio::select! {
            biased;
            _ = cancel.notified() => break,
            next = stream.next() => next,
        };
        let Some(chunk) = next else { break };
        let bytes = match chunk {
            Ok(b) => b,
            Err(e) => {
                let _ = on_event.send(AiStreamEvent::Error {
                    message: format!("stream read error: {e}"),
                });
                return Ok(());
            }
        };
        buf.extend_from_slice(&bytes);
        for line in take_lines(&mut buf) {
            match parse_sse_line(&line, anthropic) {
                SseLine::Ignore => {}
                SseLine::Delta(text) => {
                    let _ = on_event.send(AiStreamEvent::Delta { text });
                }
                SseLine::Done => {
                    let _ = on_event.send(AiStreamEvent::Done);
                    return Ok(());
                }
                SseLine::Error(message) => {
                    let _ = on_event.send(AiStreamEvent::Error { message });
                    return Ok(());
                }
            }
        }
    }

    // Stream ended without an explicit [DONE] (cancelled or the provider just
    // closed the socket). Either way, tell the frontend we're finished.
    let _ = on_event.send(AiStreamEvent::Done);
    Ok(())
}

// ----------------------------------------------------------------------------
// Tool-calling variant. The agent loop lives on the frontend (it owns the
// terminal and the approval UI); this command is a single non-streaming round
// trip that forwards an OpenAI `tools` array and returns the assistant message
// *raw* (content + any tool_calls) so the frontend can decide what to run.

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AiToolsRequest {
    #[serde(default = "default_provider_kind")]
    kind: String,
    base_url: String,
    api_key: String,
    model: String,
    /// Full message history, already including any prior tool results. Passed
    /// through as-is (may contain `tool_calls` / `tool` role entries), so we
    /// take it as opaque JSON rather than the strict `AiMessage` shape.
    messages: serde_json::Value,
    /// OpenAI-format tool schema array.
    tools: serde_json::Value,
    /// Optional id accepted by `ai_chat_cancel` to abort this round trip.
    #[serde(default)]
    request_id: Option<String>,
}

/// One round trip with tools. Returns the assistant message object
/// (`choices[0].message`) verbatim as JSON so the frontend can read `content`
/// and/or `tool_calls`.
#[tauri::command]
pub async fn ai_chat_tools(req: AiToolsRequest) -> Result<serde_json::Value, String> {
    let base = req.base_url.trim().trim_end_matches('/');
    if base.is_empty() {
        return Err("AI base URL is empty — configure a provider first".into());
    }
    if req.api_key.trim().is_empty() {
        return Err("AI API key is empty — configure a provider first".into());
    }
    let cancel = req.request_id.as_deref().map(register_cancel);
    let round_trip = tools_round_trip(&req, base);
    match cancel {
        Some((notify, _guard)) => tokio::select! {
            biased;
            _ = notify.notified() => Err("cancelled".into()),
            result = round_trip => result,
        },
        None => round_trip.await,
    }
}

async fn tools_round_trip(req: &AiToolsRequest, base: &str) -> Result<serde_json::Value, String> {
    let client = http_client()?;
    if is_anthropic(&req.kind) {
        let url = format!("{base}/v1/messages");
        let (system, messages) = anthropic_from_openai_messages(&req.messages);
        let mut body = serde_json::json!({
            "model": req.model,
            "messages": messages,
            "max_tokens": ANTHROPIC_MAX_TOKENS,
            "stream": false,
        });
        if !system.is_empty() {
            body["system"] = serde_json::Value::String(system);
        }
        if req.tools.as_array().map(|a| !a.is_empty()).unwrap_or(false) {
            body["tools"] = anthropic_tools_from_openai(&req.tools);
        }
        let resp = client
            .post(&url)
            .timeout(TOOLS_REQUEST_TIMEOUT)
            .header("x-api-key", req.api_key.trim())
            .header("anthropic-version", ANTHROPIC_VERSION)
            .json(&body)
            .send()
            .await
            .map_err(|e| format!("request to {url} failed: {e}"))?;
        let status = resp.status();
        let text = resp
            .text()
            .await
            .map_err(|e| format!("read response body: {e}"))?;
        if !status.is_success() {
            let snippet: String = text.chars().take(500).collect();
            return Err(format!("provider returned {status}: {snippet}"));
        }
        let parsed: serde_json::Value =
            serde_json::from_str(&text).map_err(|e| format!("parse response json: {e}"))?;
        return Ok(anthropic_response_to_openai_message(&parsed));
    }

    let url = format!("{base}/chat/completions");

    let mut body = serde_json::json!({
        "model": req.model,
        "messages": req.messages,
        "stream": false,
    });
    // Only attach tools when non-empty — some providers reject an empty array.
    if req.tools.as_array().map(|a| !a.is_empty()).unwrap_or(false) {
        body["tools"] = req.tools.clone();
        body["tool_choice"] = serde_json::json!("auto");
    }

    let resp = client
        .post(&url)
        .timeout(TOOLS_REQUEST_TIMEOUT)
        .bearer_auth(req.api_key.trim())
        .json(&body)
        .send()
        .await
        .map_err(|e| format!("request to {url} failed: {e}"))?;

    let status = resp.status();
    let text = resp
        .text()
        .await
        .map_err(|e| format!("read response body: {e}"))?;

    if !status.is_success() {
        let snippet: String = text.chars().take(500).collect();
        return Err(format!("provider returned {status}: {snippet}"));
    }

    let parsed: serde_json::Value =
        serde_json::from_str(&text).map_err(|e| format!("parse response json: {e}"))?;
    parsed
        .get("choices")
        .and_then(|c| c.get(0))
        .and_then(|c| c.get("message"))
        .cloned()
        .ok_or_else(|| {
            let snippet: String = text.chars().take(500).collect();
            format!("no assistant message in response: {snippet}")
        })
}

#[cfg(test)]
mod tests {
    use super::{parse_sse_line, take_lines, SseLine};

    #[test]
    fn multibyte_characters_split_across_reads_survive() {
        let line = "data: {\"choices\":[{\"delta\":{\"content\":\"你好\"}}]}\n".as_bytes();
        let cut = line.iter().position(|b| *b == 0xe4).unwrap() + 1;
        let mut buf = line[..cut].to_vec();
        assert!(take_lines(&mut buf).is_empty());
        buf.extend_from_slice(&line[cut..]);
        let lines = take_lines(&mut buf);
        assert_eq!(lines.len(), 1);
        assert_eq!(parse_sse_line(&lines[0], false), SseLine::Delta("你好".into()));
        assert!(buf.is_empty());
    }

    #[test]
    fn provider_error_events_are_reported() {
        assert_eq!(
            parse_sse_line(
                r#"data: {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}"#,
                true
            ),
            SseLine::Error("provider error: Overloaded".into())
        );
        assert_eq!(
            parse_sse_line(r#"data: {"error":{"message":"quota exceeded"}}"#, false),
            SseLine::Error("provider error: quota exceeded".into())
        );
        assert_eq!(parse_sse_line("data: [DONE]", false), SseLine::Done);
        assert_eq!(parse_sse_line(r#"data: {"type":"message_stop"}"#, true), SseLine::Done);
        assert_eq!(parse_sse_line("event: ping", true), SseLine::Ignore);
    }
}
