//! Local process inspection used when a pane is not served by an agent.

use crate::blocking;
use yterminal::host_services;

/// Resolve the current working directory of a running process. Agent-owned
/// panes use the owner-host `GetCwd(sessionId)` request; this command is the
/// local compatibility fallback for non-agent callers.
#[tauri::command]
pub async fn process_cwd(pid: u32) -> Result<String, String> {
    blocking(move || host_services::process_cwd(pid)).await?
}

/// Environment variable prefixes a coding agent's launcher alias typically
/// sets (endpoint, token, model). Only these ever leave this process: the
/// rest of an environment can hold unrelated secrets.
const AGENT_ENV_PREFIXES: [&str; 5] = ["ANTHROPIC_", "CLAUDE_", "CODEX_", "OPENAI_", "OPENCODE_"];

/// Read the agent-relevant environment of a single process so a resumed agent
/// gets the configuration its alias provided. Returned as (key, value) pairs.
///
/// Linux: read `/proc/<pid>/environ` (NUL-separated KEY=VAL entries).
/// macOS: `ps eww -p <pid> -o command=` — env vars follow the argv,
///   space-separated as KEY=VAL tokens. Values with spaces are mangled by this
///   approach; for the whitelisted keys that's acceptable.
/// Other: empty.
#[tauri::command]
pub async fn process_env(pid: u32) -> Result<Vec<(String, String)>, String> {
    blocking(move || {
        read_process_env(pid)
            .into_iter()
            .filter(|(key, _)| AGENT_ENV_PREFIXES.iter().any(|prefix| key.starts_with(prefix)))
            .collect()
    })
    .await
}

fn read_process_env(pid: u32) -> Vec<(String, String)> {
    #[cfg(target_os = "linux")]
    {
        let path = format!("/proc/{pid}/environ");
        match std::fs::read(&path) {
            Ok(bytes) => bytes
                .split(|b| *b == 0)
                .filter(|s| !s.is_empty())
                .filter_map(|s| {
                    let s = String::from_utf8_lossy(s).into_owned();
                    let eq = s.find('=')?;
                    Some((s[..eq].to_string(), s[eq + 1..].to_string()))
                })
                .collect(),
            Err(_) => Vec::new(),
        }
    }
    #[cfg(target_os = "macos")]
    {
        let out = match std::process::Command::new("/bin/ps")
            .args(["eww", "-p", &pid.to_string(), "-o", "command="])
            .output()
        {
            Ok(o) if o.status.success() => o.stdout,
            _ => return Vec::new(),
        };
        let stdout = String::from_utf8_lossy(&out);
        let mut seen = std::collections::HashSet::new();
        let mut result: Vec<(String, String)> = Vec::new();
        for token in stdout.split_whitespace() {
            let Some(eq) = token.find('=') else { continue };
            if eq == 0 {
                continue;
            }
            let key = &token[..eq];
            let valid_key = key.chars().enumerate().all(|(i, c)| {
                if i == 0 {
                    c.is_ascii_uppercase() || c == '_'
                } else {
                    c.is_ascii_uppercase() || c.is_ascii_digit() || c == '_'
                }
            });
            if !valid_key {
                continue;
            }
            if seen.insert(key.to_string()) {
                result.push((key.to_string(), token[eq + 1..].to_string()));
            }
        }
        result
    }
    #[cfg(not(any(target_os = "linux", target_os = "macos")))]
    {
        let _ = pid;
        Vec::new()
    }
}
