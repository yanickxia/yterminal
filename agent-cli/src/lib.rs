#[path = "../../src-tauri/src/workspace.rs"]
pub mod workspace;

#[path = "../../src-tauri/src/remote_protocol.rs"]
pub mod remote_protocol;

#[path = "../../src-tauri/src/ui_frames.rs"]
pub mod ui_frames;

#[path = "../../src-tauri/src/agent/host_services.rs"]
pub mod host_services;

#[cfg(unix)]
#[path = "../../src-tauri/src/agent_client.rs"]
pub mod agent_client;

#[cfg(unix)]
pub mod agent;
