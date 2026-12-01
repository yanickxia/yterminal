//! In-app update support beyond the stock Tauri updater: runtime-configurable
//! mirror/proxy checks and the signed .deb self-update path on Linux.

use crate::logger;
use tauri::ipc::Channel;
use tauri::Manager;
use tauri_plugin_updater::UpdaterExt;

// ----------------------------------------------------------------------------
// deb self-update (Linux only).
//
// The Tauri updater only knows how to replace an AppImage on Linux — a .deb
// install lives at a package-manager path and the updater's downloaded bytes
// fail its `is_deb()` sniff ("invalid updater binary format"). So for a
// deb-installed app we run our own path: download the .deb, VERIFY its minisign
// signature against the same public key baked into tauri.conf.json, then install
// it with `pkexec dpkg -i` (a polkit GUI auth prompt). Verification is
// mandatory because we hand the file to root.

/// Base64-wrapped minisign PUBLIC key — identical to `plugins.updater.pubkey`
/// in tauri.conf.json. Public by nature (it only verifies), so embedding it is
/// safe; keeping a copy here avoids parsing the bundled config at runtime.
/// If the signing key is ever rotated, update BOTH places.
const UPDATER_PUBKEY_B64: &str = "dW50cnVzdGVkIGNvbW1lbnQ6IG1pbmlzaWduIHB1YmxpYyBrZXk6IEYyODMxRDk0NzU0MjRBOTEKUldTUlNrSjFsQjJEOHV4ZVNROHJVL1NTMTFIL0FJVk43YzRzYW1laGxyZlFydnFMc0kvZXF6WEoK";

/// Apply a user-configured GitHub accelerator to GitHub-owned URLs. A mirror
/// may be a simple prefix (`https://mirror.example/`) or a template containing
/// `{url}`. Non-GitHub URLs are deliberately left untouched.
pub fn github_mirror_url(original: &str, mirror: Option<&str>) -> Result<String, String> {
    let Some(mirror) = mirror.map(str::trim).filter(|value| !value.is_empty()) else {
        return Ok(original.to_string());
    };
    let original_url = reqwest::Url::parse(original)
        .map_err(|e| format!("invalid update URL {original:?}: {e}"))?;
    let host = original_url.host_str().unwrap_or_default();
    let is_github = host == "github.com"
        || host == "api.github.com"
        || host.ends_with(".githubusercontent.com");
    if !is_github {
        return Ok(original.to_string());
    }

    let mirrored = if mirror.contains("{url}") {
        mirror.replace("{url}", original)
    } else {
        format!("{}/{}", mirror.trim_end_matches('/'), original)
    };
    reqwest::Url::parse(&mirrored)
        .map_err(|e| format!("invalid GitHub mirror URL {mirrored:?}: {e}"))?;
    Ok(mirrored)
}

pub fn updater_http_client(http_proxy: Option<&str>) -> Result<reqwest::Client, String> {
    let mut builder = reqwest::Client::builder();
    if let Some(proxy) = http_proxy.map(str::trim).filter(|value| !value.is_empty()) {
        builder = builder.proxy(
            reqwest::Proxy::all(proxy)
                .map_err(|e| format!("invalid updater HTTP proxy {proxy:?}: {e}"))?,
        );
    }
    builder
        .build()
        .map_err(|e| format!("build updater HTTP client: {e}"))
}

/// Metadata shape expected by `@tauri-apps/plugin-updater`'s exported Update
/// constructor. The resource is added to this webview's table, so the stock
/// plugin download/install commands can consume it after our dynamic endpoint
/// check.
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateCheckMetadata {
    rid: tauri::ResourceId,
    current_version: String,
    version: String,
    date: Option<String>,
    body: Option<String>,
    raw_json: serde_json::Value,
}

/// Check through a runtime-configurable mirror/proxy. The stock JS check API
/// accepts a proxy but not a dynamic endpoint, so this small bridge builds the
/// same updater resource with the selected endpoint and then returns metadata
/// compatible with the stock JS `Update` class.
#[tauri::command]
pub async fn check_update(
    webview: tauri::Webview,
    endpoint: String,
    github_mirror: Option<String>,
    http_proxy: Option<String>,
) -> Result<Option<UpdateCheckMetadata>, String> {
    let endpoint = github_mirror_url(&endpoint, github_mirror.as_deref())?;
    logger::info("updater", &format!("check_update endpoint={endpoint:?}"));

    let endpoint =
        reqwest::Url::parse(&endpoint).map_err(|e| format!("invalid updater endpoint: {e}"))?;
    let mut builder = webview
        .updater_builder()
        .endpoints(vec![endpoint])
        .map_err(|e| format!("configure updater endpoint: {e}"))?;
    if let Some(proxy) = http_proxy
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
    {
        let proxy =
            reqwest::Url::parse(proxy).map_err(|e| format!("invalid updater HTTP proxy: {e}"))?;
        builder = builder.proxy(proxy);
    }

    let updater = builder.build().map_err(|e| format!("build updater: {e}"))?;
    let Some(mut update) = updater
        .check()
        .await
        .map_err(|e| format!("check for update: {e}"))?
    else {
        return Ok(None);
    };

    let download_url = github_mirror_url(update.download_url.as_str(), github_mirror.as_deref())?;
    update.download_url = reqwest::Url::parse(&download_url)
        .map_err(|e| format!("invalid mirrored download URL: {e}"))?;
    let metadata = UpdateCheckMetadata {
        current_version: update.current_version.clone(),
        version: update.version.clone(),
        date: update.date.map(|date| date.to_string()),
        body: update.body.clone(),
        raw_json: update.raw_json.clone(),
        rid: webview.resources_table().add(update),
    };
    Ok(Some(metadata))
}

/// Which install flavor is running, so the frontend picks the right updater path.
/// `appimage`/`deb`/`rpm` on Linux; `other` = macOS/Windows (Tauri updater
/// handles those natively) or an unrecognized Linux layout.
#[tauri::command]
pub async fn install_kind() -> Result<String, String> {
    // dpkg/rpm package-ownership probes are child processes.
    crate::blocking(detect_install_kind).await
}

fn detect_install_kind() -> String {
    #[cfg(not(target_os = "linux"))]
    {
        "other".to_string()
    }
    #[cfg(target_os = "linux")]
    {
        // AppImage runtime sets APPIMAGE to the mounted image path.
        if std::env::var_os("APPIMAGE").is_some() {
            return "appimage".to_string();
        }
        // Otherwise ask dpkg whether our own binary is owned by a package.
        if let Ok(exe) = std::env::current_exe() {
            let exe = std::fs::canonicalize(&exe).unwrap_or(exe);
            if let Ok(out) = std::process::Command::new("dpkg")
                .arg("-S")
                .arg(&exe)
                .output()
            {
                if out.status.success() {
                    return "deb".to_string();
                }
            }
            // rpm-based systems: rpm -qf <exe> exits 0 when owned by a package.
            if let Ok(out) = std::process::Command::new("rpm")
                .arg("-qf")
                .arg(&exe)
                .output()
            {
                if out.status.success() {
                    return "rpm".to_string();
                }
            }
        }
        "other".to_string()
    }
}

/// Decode a base64 blob (minisign keys/sigs are stored base64-wrapped in the
/// Tauri manifest). Pure — no IO — so the verify path is unit-testable.
fn decode_b64(s: &str) -> Result<Vec<u8>, String> {
    use base64::Engine;
    base64::engine::general_purpose::STANDARD
        .decode(s.trim())
        .map_err(|e| format!("base64 decode: {e}"))
}

/// Verify `data` against a base64-wrapped Tauri `.sig` using the embedded
/// public key. Returns Ok(()) only on a valid signature. Pure (no IO).
fn verify_minisign(data: &[u8], sig_b64: &str) -> Result<(), String> {
    verify_minisign_with(data, sig_b64, UPDATER_PUBKEY_B64)
}

/// Same as `verify_minisign` but with an explicit base64 public key, so tests
/// can exercise the decode/verify/tamper logic with a throwaway keypair (we
/// don't hold the release private key that matches `UPDATER_PUBKEY_B64`).
fn verify_minisign_with(data: &[u8], sig_b64: &str, pubkey_b64: &str) -> Result<(), String> {
    let pk_pem =
        String::from_utf8(decode_b64(pubkey_b64)?).map_err(|e| format!("pubkey utf8: {e}"))?;
    let sig_pem =
        String::from_utf8(decode_b64(sig_b64)?).map_err(|e| format!("signature utf8: {e}"))?;
    let pk = minisign_verify::PublicKey::decode(pk_pem.trim())
        .map_err(|e| format!("decode public key: {e}"))?;
    let sig = minisign_verify::Signature::decode(sig_pem.trim())
        .map_err(|e| format!("decode signature: {e}"))?;
    pk.verify(data, &sig, false)
        .map_err(|_| "signature verification failed".to_string())
}

/// Result of downloading and verifying a deb update.
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DebDownloadResult {
    downloaded_path: String,
}

/// Result of the user-confirmed install step. `installed:false` means pkexec
/// was unavailable, so the verified package remains available for a manual
/// `sudo dpkg -i`.
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DebInstallResult {
    installed: bool,
    downloaded_path: String,
}

/// Progress event pushed to the frontend while the .deb downloads, so the
/// update dialog can show a real progress bar instead of jumping straight to
/// the pkexec password prompt. Tagged so the TS side can switch on `event`.
#[derive(Clone, serde::Serialize)]
#[serde(tag = "event", rename_all = "camelCase")]
pub enum DebProgressEvent {
    /// Download started; `contentLength` is the total bytes when the server
    /// reported a Content-Length, else null.
    Started { content_length: Option<u64> },
    /// One downloaded chunk; `chunkLength` bytes just arrived.
    Progress { chunk_length: u64 },
    /// Bytes are all in; signature verification begins next.
    Finished,
}

/// Download the .deb from `url`, verify its `signature` (base64 Tauri `.sig`),
/// and leave it in a known temporary path. Installation is deliberately a
/// separate user-confirmed action, allowing this step to run silently in the
/// background. Errors out if the signature doesn't verify.
#[tauri::command]
pub async fn download_deb_update(
    url: String,
    signature: String,
    github_mirror: Option<String>,
    http_proxy: Option<String>,
    on_progress: Channel<DebProgressEvent>,
) -> Result<DebDownloadResult, String> {
    use futures_util::StreamExt;
    let url = github_mirror_url(&url, github_mirror.as_deref())?;
    logger::info("updater", &format!("download_deb_update url={url:?}"));

    let client = updater_http_client(http_proxy.as_deref())?;
    let resp = client
        .get(&url)
        .send()
        .await
        .map_err(|e| format!("download deb: {e}"))?;
    if !resp.status().is_success() {
        return Err(format!("download deb: HTTP {}", resp.status()));
    }

    // Stream the body so we can report progress. reqwest exposes Content-Length
    // up front when the server sends it; GitHub's release CDN does.
    let total = resp.content_length();
    let _ = on_progress.send(DebProgressEvent::Started {
        content_length: total,
    });
    let mut stream = resp.bytes_stream();
    let mut bytes: Vec<u8> = Vec::with_capacity(total.unwrap_or(0) as usize);
    while let Some(chunk) = stream.next().await {
        let chunk = chunk.map_err(|e| format!("read deb body: {e}"))?;
        let _ = on_progress.send(DebProgressEvent::Progress {
            chunk_length: chunk.len() as u64,
        });
        bytes.extend_from_slice(&chunk);
    }
    let _ = on_progress.send(DebProgressEvent::Finished);

    // Verify BEFORE touching disk or ever handing the package to root.
    verify_minisign(&bytes, &signature)?;
    logger::info("updater", "deb signature verified");

    // Use a unique, owner-only file: a predictable world-readable path would
    // allow another local user to replace the package between download and the
    // later user-confirmed pkexec step.
    let path = std::env::temp_dir().join(format!("yterminal-update-{}.deb", uuid::Uuid::new_v4()));
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = options
        .open(&path)
        .map_err(|e| format!("create {}: {e}", path.display()))?;
    {
        use std::io::Write;
        file.write_all(&bytes)
            .map_err(|e| format!("write {}: {e}", path.display()))?;
    }
    let path_str = path.to_string_lossy().to_string();
    Ok(DebDownloadResult {
        downloaded_path: path_str,
    })
}

/// Install the already downloaded and verified package after the user chooses
/// "Install and restart". Restrict the path to our updater temp-file pattern
/// and verify the signature again immediately before elevation, closing the
/// download→install replacement window.
#[tauri::command]
pub async fn install_deb_update(
    downloaded_path: String,
    signature: String,
) -> Result<DebInstallResult, String> {
    let temp_dir = std::env::temp_dir();
    let path = std::path::PathBuf::from(&downloaded_path);
    let valid_name = path
        .file_name()
        .and_then(|name| name.to_str())
        .is_some_and(|name| name.starts_with("yterminal-update-") && name.ends_with(".deb"));
    let regular_file = std::fs::symlink_metadata(&path)
        .map(|metadata| metadata.file_type().is_file())
        .unwrap_or(false);
    if path.parent() != Some(temp_dir.as_path()) || !valid_name || !regular_file {
        return Err("verified deb update is no longer available; download it again".to_string());
    }

    let verify_path = path.clone();
    tokio::task::spawn_blocking(move || {
        let bytes = std::fs::read(&verify_path)
            .map_err(|e| format!("read {}: {e}", verify_path.display()))?;
        verify_minisign(&bytes, &signature)
    })
    .await
    .map_err(|e| format!("join deb verification task: {e}"))??;
    logger::info("updater", "deb signature re-verified before pkexec");

    // pkexec pops a polkit auth dialog and runs dpkg as root. If pkexec is
    // absent, leave the verified file for a manual `sudo dpkg -i`.
    let pkexec = which_bin("pkexec");
    let Some(pkexec) = pkexec else {
        logger::warn(
            "updater",
            "pkexec not found; leaving verified deb for manual install",
        );
        return Ok(DebInstallResult {
            installed: false,
            downloaded_path,
        });
    };

    let install_path = path.clone();
    let status = tokio::task::spawn_blocking(move || {
        std::process::Command::new(pkexec)
            .arg("dpkg")
            .arg("-i")
            .arg(install_path)
            .status()
    })
    .await
    .map_err(|e| format!("join pkexec dpkg task: {e}"))?
    .map_err(|e| format!("run pkexec dpkg: {e}"))?;
    if !status.success() {
        return Err(format!(
            "dpkg install failed (exit {}). The verified package is at {downloaded_path}",
            status.code().unwrap_or(-1)
        ));
    }
    logger::info("updater", "deb installed via pkexec dpkg -i");
    let _ = std::fs::remove_file(&path);
    Ok(DebInstallResult {
        installed: true,
        downloaded_path,
    })
}

/// Fetch the updater manifest (latest.json) over HTTP and return its raw body.
///
/// Why this exists: the frontend used to `fetch()` this URL directly, but the
/// WebView (tauri://localhost) is CORS-bound and GitHub's
/// `releases/latest/download/latest.json` 302-redirects to a different-origin
/// CDN — webkit2gtk blocks that cross-origin redirect, so the deb self-update
/// path failed with "TypeError: Load failed". reqwest here is NOT CORS-bound
/// and follows the redirect fine, so we do the fetch server-side and hand the
/// JSON back to the store.
#[tauri::command]
pub async fn fetch_latest_json(
    url: String,
    github_mirror: Option<String>,
    http_proxy: Option<String>,
) -> Result<String, String> {
    let url = github_mirror_url(&url, github_mirror.as_deref())?;
    logger::info("updater", &format!("fetch_latest_json url={url:?}"));
    let client = updater_http_client(http_proxy.as_deref())?;
    let resp = client
        .get(&url)
        .send()
        .await
        .map_err(|e| format!("fetch latest.json: {e}"))?;
    if !resp.status().is_success() {
        return Err(format!("fetch latest.json: HTTP {}", resp.status()));
    }
    resp.text()
        .await
        .map_err(|e| format!("read latest.json body: {e}"))
}

/// First matching absolute path for a bare command name (PATH may be minimal
/// when launched from a desktop/Dock), else None. Linux-only helper.
#[cfg(target_os = "linux")]
fn which_bin(name: &str) -> Option<std::path::PathBuf> {
    for dir in ["/usr/bin", "/bin", "/usr/local/bin"] {
        let p = std::path::Path::new(dir).join(name);
        if p.exists() {
            return Some(p);
        }
    }
    // fall back to PATH resolution
    if let Ok(path) = std::env::var("PATH") {
        for dir in path.split(':') {
            let p = std::path::Path::new(dir).join(name);
            if p.exists() {
                return Some(p);
            }
        }
    }
    None
}
#[cfg(not(target_os = "linux"))]
fn which_bin(_name: &str) -> Option<std::path::PathBuf> {
    None
}

#[cfg(test)]
mod tests {
    use super::{github_mirror_url, verify_minisign_with};

    // Throwaway keypair (NOT the release key) generated with
    // `tauri signer sign`, signing the bytes "hello yterminal deb update\n".
    // These exercise the base64-unwrap + minisign verify + tamper-reject path.
    const TEST_PUBKEY: &str = "dW50cnVzdGVkIGNvbW1lbnQ6IG1pbmlzaWduIHB1YmxpYyBrZXk6IDEzN0Q4QTkxNTU1MTVERjEKUldUeFhWRlZrWXA5RXpuWjB1SC9ObCtoMDE5L2JBT0QxZDZYalNpczhBRHBjRnRjeXgzNFRsYmwK";
    const TEST_SIG: &str = "dW50cnVzdGVkIGNvbW1lbnQ6IHNpZ25hdHVyZSBmcm9tIHRhdXJpIHNlY3JldCBrZXkKUlVUeFhWRlZrWXA5RTFjaWk1WnpCc3ZTMmttVmZBMjRxeFR3alVEM2tiUjJSRTlINHovdllPU0QzWlNEdi94UHpOMkVGT1V5MXNucUZuN2JjbWZMSTNKRW5DMkl6THAvd1E4PQp0cnVzdGVkIGNvbW1lbnQ6IHRpbWVzdGFtcDoxNzgzNDAyMjk1CWZpbGU6c2FtcGxlLmRlYgorcjlSSkVpTEg4NlJSemJuZ0ZMY3dWSTRLVC9NaVdYVW96NWNWUmIyQnZ3My9nTWhvZXJmUFgyTzNHZ0xrb2hhaGl3RGZaUWlkZVlGRE9rYjYyeFBCUT09Cg==";
    const SIGNED_DATA: &[u8] = b"hello yterminal deb update\n";

    #[test]
    fn accepts_a_valid_signature() {
        assert!(verify_minisign_with(SIGNED_DATA, TEST_SIG, TEST_PUBKEY).is_ok());
    }

    #[test]
    fn rejects_tampered_data() {
        let mut bad = SIGNED_DATA.to_vec();
        bad.push(b'X');
        assert!(verify_minisign_with(&bad, TEST_SIG, TEST_PUBKEY).is_err());
    }

    #[test]
    fn rejects_wrong_key() {
        // A syntactically valid but different key (the release pubkey) must not
        // verify a signature made by the throwaway key.
        assert!(verify_minisign_with(SIGNED_DATA, TEST_SIG, super::UPDATER_PUBKEY_B64).is_err());
    }

    #[test]
    fn errors_on_garbage_base64() {
        assert!(verify_minisign_with(SIGNED_DATA, "!!!not base64!!!", TEST_PUBKEY).is_err());
    }

    #[test]
    fn github_mirror_prefixes_github_urls() {
        let original = "https://github.com/yanickxia/yterminal/releases/download/v1/a.zip";
        assert_eq!(
            github_mirror_url(original, Some("https://mirror.example/")).unwrap(),
            format!("https://mirror.example/{original}")
        );
    }

    #[test]
    fn github_mirror_supports_url_templates() {
        let original =
            "https://github.com/yanickxia/yterminal/releases/latest/download/latest.json";
        assert_eq!(
            github_mirror_url(original, Some("https://mirror.example/fetch?url={url}")).unwrap(),
            format!("https://mirror.example/fetch?url={original}")
        );
    }

    #[test]
    fn github_mirror_leaves_non_github_urls_alone() {
        let original = "https://updates.example/yterminal/latest.json";
        assert_eq!(
            github_mirror_url(original, Some("https://mirror.example")).unwrap(),
            original
        );
    }
}
