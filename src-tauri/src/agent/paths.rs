use std::collections::hash_map::DefaultHasher;
use std::hash::{Hash, Hasher};
use std::path::{Path, PathBuf};

pub fn data_dir() -> PathBuf {
    if let Some(path) = std::env::var_os("XDG_DATA_HOME") {
        return PathBuf::from(path).join("yterminal");
    }
    #[cfg(target_os = "macos")]
    if let Some(home) = std::env::var_os("HOME") {
        return PathBuf::from(home)
            .join("Library")
            .join("Application Support")
            .join("yterminal");
    }
    std::env::var_os("HOME")
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("."))
        .join(".local")
        .join("share")
        .join("yterminal")
}

pub fn database_path() -> PathBuf {
    data_dir().join("agent.db")
}

/// Keep the socket path short: Darwin limits Unix-domain paths to roughly
/// 104 bytes, so an Application Support path can fail for long usernames.
/// The directory is always private to the effective uid; a predictable shared
/// `/tmp` name let another local user pre-create it and either block the
/// daemon or impersonate it.
pub fn socket_path() -> PathBuf {
    if let Some(dir) = std::env::var_os("XDG_RUNTIME_DIR") {
        return PathBuf::from(dir).join("yterminal").join("agent.sock");
    }
    #[cfg(target_os = "linux")]
    {
        let runtime = PathBuf::from("/run/user").join(effective_uid().to_string());
        if runtime.is_dir() {
            return runtime.join("yterminal").join("agent.sock");
        }
    }
    // DARWIN_USER_TEMP_DIR is per-user and identical for a LaunchAgent and an
    // SSH login, unlike the inherited TMPDIR environment variable.
    #[cfg(target_os = "macos")]
    if let Some(dir) = darwin_user_temp_dir() {
        return dir.join("yterminal").join("agent.sock");
    }
    PathBuf::from("/tmp")
        .join(format!("yterminal-{}", effective_uid()))
        .join("agent.sock")
}

/// The pre-0.20 location. Clients still probe it so an already running older
/// daemon keeps serving until it is restarted; a new daemon refuses to start
/// beside it.
pub fn legacy_socket_path() -> Option<PathBuf> {
    if std::env::var_os("XDG_RUNTIME_DIR").is_some() {
        return None;
    }
    #[cfg(target_os = "linux")]
    {
        let runtime = PathBuf::from("/run/user").join(effective_uid().to_string());
        if runtime.is_dir() {
            return None;
        }
    }
    let identity = std::env::var("HOME")
        .or_else(|_| std::env::var("USER"))
        .unwrap_or_else(|_| "unknown".into());
    let mut hasher = DefaultHasher::new();
    identity.hash(&mut hasher);
    let legacy = PathBuf::from("/tmp")
        .join(format!("yterminal-{:016x}", hasher.finish()))
        .join("agent.sock");
    (legacy != socket_path()).then_some(legacy)
}

/// Socket locations to try, newest first.
pub fn socket_candidates() -> Vec<PathBuf> {
    let mut candidates = vec![socket_path()];
    candidates.extend(legacy_socket_path());
    candidates
}

pub fn effective_uid() -> u32 {
    unsafe { libc::geteuid() }
}

#[cfg(target_os = "macos")]
fn darwin_user_temp_dir() -> Option<PathBuf> {
    use std::ffi::CStr;
    let mut buffer = vec![0 as libc::c_char; 1024];
    let len = unsafe {
        libc::confstr(
            libc::_CS_DARWIN_USER_TEMP_DIR,
            buffer.as_mut_ptr(),
            buffer.len(),
        )
    };
    if len == 0 || len > buffer.len() {
        return None;
    }
    let path = unsafe { CStr::from_ptr(buffer.as_ptr()) }
        .to_str()
        .ok()?
        .trim_end_matches('/')
        .to_string();
    let path = PathBuf::from(path);
    // Unix socket paths must stay below Darwin's sun_path limit.
    (path.as_os_str().len() < 80).then_some(path)
}

/// Create (or adopt) a directory that only the current user can enter.
pub fn ensure_private_dir(dir: &Path) -> Result<(), String> {
    use std::os::unix::fs::{DirBuilderExt, MetadataExt, PermissionsExt};
    if !dir.exists() {
        std::fs::DirBuilder::new()
            .recursive(true)
            .mode(0o700)
            .create(dir)
            .map_err(|e| format!("create socket dir {}: {e}", dir.display()))?;
    }
    let metadata = std::fs::symlink_metadata(dir)
        .map_err(|e| format!("stat socket dir {}: {e}", dir.display()))?;
    if !metadata.is_dir() {
        return Err(format!("socket dir {} is not a directory", dir.display()));
    }
    if metadata.uid() != effective_uid() {
        return Err(format!(
            "socket dir {} is owned by uid {}, not the current user",
            dir.display(),
            metadata.uid()
        ));
    }
    if metadata.mode() & 0o077 != 0 {
        std::fs::set_permissions(dir, std::fs::Permissions::from_mode(0o700))
            .map_err(|e| format!("chmod socket dir {}: {e}", dir.display()))?;
    }
    Ok(())
}

/// Refuse a socket whose directory another user controls before connecting.
pub fn verify_private_dir(dir: &Path) -> Result<(), String> {
    use std::os::unix::fs::MetadataExt;
    let metadata = std::fs::symlink_metadata(dir)
        .map_err(|e| format!("stat socket dir {}: {e}", dir.display()))?;
    if !metadata.is_dir() || metadata.uid() != effective_uid() || metadata.mode() & 0o077 != 0 {
        return Err(format!(
            "refusing agent socket in {}: it must be a directory private to uid {}",
            dir.display(),
            effective_uid()
        ));
    }
    Ok(())
}

/// Connect to a daemon socket only when both the directory and the peer
/// process belong to the current user.
pub async fn connect_private(path: &Path) -> Result<tokio::net::UnixStream, String> {
    if let Some(dir) = path.parent() {
        verify_private_dir(dir)?;
    }
    let stream = tokio::net::UnixStream::connect(path)
        .await
        .map_err(|e| format!("connect agent socket {}: {e}", path.display()))?;
    let peer = stream
        .peer_cred()
        .map_err(|e| format!("read agent socket peer {}: {e}", path.display()))?;
    if peer.uid() != effective_uid() {
        return Err(format!(
            "agent socket {} is served by uid {}, not the current user",
            path.display(),
            peer.uid()
        ));
    }
    Ok(stream)
}

/// Connect to the first reachable daemon among the current and legacy paths.
pub async fn connect_default() -> Result<tokio::net::UnixStream, String> {
    let mut errors = Vec::new();
    for path in socket_candidates() {
        match connect_private(&path).await {
            Ok(stream) => return Ok(stream),
            Err(error) => errors.push(error),
        }
    }
    Err(errors.join("; "))
}

/// Holds an exclusive advisory lock next to the database for the daemon's
/// lifetime. Two daemons on one database would each mark the other's live
/// sessions as lost and interleave journal writes.
pub struct InstanceLock {
    _file: std::fs::File,
}

impl InstanceLock {
    pub fn acquire(database: &Path) -> Result<Self, String> {
        use std::os::fd::AsRawFd;
        use std::os::unix::fs::OpenOptionsExt;
        let path = database.with_extension("lock");
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent)
                .map_err(|e| format!("create agent data dir {}: {e}", parent.display()))?;
        }
        let file = std::fs::OpenOptions::new()
            .create(true)
            .truncate(false)
            .write(true)
            .mode(0o600)
            .open(&path)
            .map_err(|e| format!("open agent lock {}: {e}", path.display()))?;
        if unsafe { libc::flock(file.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) } != 0 {
            return Err(format!(
                "another yterminal-agent already uses {}",
                database.display()
            ));
        }
        Ok(Self { _file: file })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn socket_directory_is_private_to_the_user() {
        let path = socket_path();
        assert!(path.as_os_str().len() < 104, "{path:?}");
        assert!(socket_candidates().first() == Some(&path));
    }

    #[test]
    fn instance_lock_is_exclusive_per_database() {
        let database = std::env::temp_dir().join(format!("yt-lock-{}.db", uuid::Uuid::new_v4()));
        let first = InstanceLock::acquire(&database).unwrap();
        assert!(InstanceLock::acquire(&database).is_err());
        drop(first);
        assert!(InstanceLock::acquire(&database).is_ok());
        let _ = std::fs::remove_file(database.with_extension("lock"));
    }

    #[test]
    fn foreign_permissions_are_rejected_before_connecting() {
        use std::os::unix::fs::PermissionsExt;
        let dir = std::env::temp_dir().join(format!("yt-sock-{}", uuid::Uuid::new_v4()));
        ensure_private_dir(&dir).unwrap();
        assert!(verify_private_dir(&dir).is_ok());
        std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o755)).unwrap();
        assert!(verify_private_dir(&dir).is_err());
        ensure_private_dir(&dir).unwrap();
        assert!(verify_private_dir(&dir).is_ok());
        let _ = std::fs::remove_dir(dir);
    }
}
