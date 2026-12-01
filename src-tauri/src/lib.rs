//! Shared native core used by both the Tauri application and the headless
//! `yterminal-agent` process.

pub mod remote_protocol;
pub mod ui_frames;
pub mod workspace;

/// Host inspection (git, files, processes) shared by the agent and the GUI's
/// local fallbacks. Portable so non-Unix GUI builds keep those commands.
#[path = "agent/host_services.rs"]
pub mod host_services;

#[cfg(unix)]
pub mod agent;

#[cfg(unix)]
pub mod agent_client;
