//! Linux-only: make CJK/complex-script input work inside the AppImage.

use crate::logger;

/// Make CJK/complex-script input work in the AppImage by routing GTK through the
/// bundled `xim` module.
///
/// The saga: linuxdeploy-plugin-gtk bundles its OWN `immodules.cache` (pinned via
/// `GTK_IM_MODULE_FILE`) that lists only GTK's generic modules — NOT the
/// third-party `im-fcitx5.so` / `im-ibus.so`. So an inherited `GTK_IM_MODULE=fcitx`
/// resolves to nothing loadable and GTK silently uses no IME.
///
/// The tempting fix — repoint `GTK_IM_MODULE_FILE` at the HOST cache so GTK loads
/// the host `im-fcitx5.so` — does NOT work in practice: on Ubuntu's `t64` systems
/// the host module is built against the new GLib (2.80, needs
/// `g_once_init_leave_pointer`) but the AppImage's `LD_LIBRARY_PATH` forces it onto
/// an older GLib, so the module fails to load with an undefined-symbol error. Any
/// host GTK module is an ABI hostage to whatever GLib the AppImage ships.
///
/// What DOES work (verified end-to-end): the bundled `im-xim.so`. It's the generic
/// X11 input-method module, depends only on GTK/GDK already inside the AppImage
/// (no fcitx libs, no new-GLib symbols), and fcitx/ibus both run an XIM server. So
/// in the AppImage we force `GTK_IM_MODULE=xim` and leave `GTK_IM_MODULE_FILE`
/// pointing at the bundled cache (which lists xim) — NOT the host one. `XMODIFIERS`
/// still names the real IME so XIM connects to the right server.
///
/// Runs before `tauri::Builder` (before GTK init). Acts only when the active cache
/// is the bundled/broken kind (lacks the native module but offers xim); a normal
/// desktop / .deb / .rpm cache that already lists fcitx/ibus is left untouched.
pub fn ensure_ime_env() {
    let Some(detected) = detect_ime() else {
        return; // no IME in play — leave a pure-ASCII setup untouched
    };

    let cache_text =
        std::env::var_os("GTK_IM_MODULE_FILE").and_then(|p| std::fs::read_to_string(p).ok());

    match plan_ime_module(detected, cache_text.as_deref()) {
        ImePlan::LeaveAlone => {
            // Native cache is fine; just ensure GTK_IM_MODULE is set (an AppImage
            // may inherit XMODIFIERS but drop GTK_IM_MODULE).
            if std::env::var_os("GTK_IM_MODULE").is_none() {
                std::env::set_var("GTK_IM_MODULE", detected);
                std::env::set_var("QT_IM_MODULE", detected);
            }
        }
        ImePlan::UseXim => {
            logger::info(
                "main",
                &format!("bundled IM cache lacks {detected}; routing via bundled xim"),
            );
            // SAFETY: single-threaded, at the very top of main() before GTK/threads
            // read these. Keep GTK_IM_MODULE_FILE/GTK_PATH as the bundle set them so
            // the self-contained im-xim.so is what loads.
            std::env::set_var("GTK_IM_MODULE", "xim");
            std::env::set_var("QT_IM_MODULE", detected);
            if std::env::var_os("XMODIFIERS").is_none() {
                std::env::set_var("XMODIFIERS", format!("@im={detected}"));
            }
        }
    }
}

/// What `ensure_ime_env` should do for the active cache.
#[derive(Debug, PartialEq, Eq)]
enum ImePlan {
    /// Cache already loads the native module (or we have no cache / no xim to fall
    /// back to): don't override the module name.
    LeaveAlone,
    /// Bundled cache can't load the native module but offers xim: force xim.
    UseXim,
}

/// Decide the plan from the detected IME and the active `immodules.cache` text.
/// Pure — unit-tested without touching the filesystem or environment.
fn plan_ime_module(detected: &str, cache_text: Option<&str>) -> ImePlan {
    let Some(cache) = cache_text else {
        return ImePlan::LeaveAlone; // no cache visible — trust the inherited setup
    };
    if cache_lists_module(cache, detected) {
        return ImePlan::LeaveAlone; // native module loadable (desktop / deb / rpm)
    }
    if cache.contains("im-xim") {
        ImePlan::UseXim // bundled/broken cache but xim is available
    } else {
        ImePlan::LeaveAlone // nothing better to offer
    }
}

/// Whether an `immodules.cache` text lists a loadable module for `ime`
/// (`fcitx` / `ibus`). Pure — unit-tested without touching the filesystem.
fn cache_lists_module(cache_text: &str, ime: &str) -> bool {
    match ime {
        "fcitx" => cache_text.contains("im-fcitx"),
        "ibus" => cache_text.contains("im-ibus"),
        _ => false,
    }
}

/// Detect the IME the user runs: an inherited `GTK_IM_MODULE` wins, else an
/// `@im=` hint from `XMODIFIERS`, else a scan of the process list.
fn detect_ime() -> Option<&'static str> {
    let from = |s: &str| {
        let s = s.to_ascii_lowercase();
        if s.contains("fcitx") {
            Some("fcitx")
        } else if s.contains("ibus") {
            Some("ibus")
        } else {
            None
        }
    };
    std::env::var("GTK_IM_MODULE")
        .ok()
        .and_then(|v| from(&v))
        .or_else(|| std::env::var("XMODIFIERS").ok().and_then(|v| from(&v)))
        .or_else(detect_running_ime)
}

/// Detect a running input-method daemon by process name. Returns the GTK module
/// name (`fcitx` / `ibus`) or None. Scans `ps` output rather than relying on
/// `pgrep` pattern flags, which vary across distros.
fn detect_running_ime() -> Option<&'static str> {
    let listing = std::process::Command::new("ps")
        .arg("-eo")
        .arg("comm")
        .output()
        .ok()?;
    let text = String::from_utf8_lossy(&listing.stdout);
    let mut has_fcitx = false;
    let mut has_ibus = false;
    for line in text.lines() {
        let name = line.trim();
        if name == "fcitx5" || name == "fcitx" {
            has_fcitx = true;
        } else if name == "ibus-daemon" {
            has_ibus = true;
        }
    }
    if has_fcitx {
        Some("fcitx")
    } else if has_ibus {
        Some("ibus")
    } else {
        None
    }
}

#[cfg(test)]
mod tests {
    use super::{cache_lists_module, plan_ime_module, ImePlan};

    // A bundled linuxdeploy-plugin-gtk cache: generic modules only, no fcitx.
    const BUNDLED_CACHE: &str = r#"
"im-xim.so"
"xim" "X Input Method" "gtk30" "/usr/share/locale" "ko:ja:th:zh"
"im-wayland.so"
"wayland" "Wayland" "gtk30" "" ""
"#;

    // A host cache that does include fcitx5.
    const HOST_CACHE: &str = r#"
"/usr/lib/x86_64-linux-gnu/gtk-3.0/3.0.0/immodules/im-fcitx5.so"
"fcitx" "Fcitx5" "fcitx5" "/usr/locale" "ja:ko:zh:*"
"im-xim.so"
"xim" "X Input Method" "gtk30" "" "ko:ja:th:zh"
"#;

    #[test]
    fn cache_lists_module_matches_native_so() {
        assert!(cache_lists_module(HOST_CACHE, "fcitx"));
        assert!(!cache_lists_module(BUNDLED_CACHE, "fcitx"));
        assert!(!cache_lists_module(BUNDLED_CACHE, "ibus"));
        let ibus = "\"/x/immodules/im-ibus.so\"\n\"ibus\" \"IBus\"\n";
        assert!(cache_lists_module(ibus, "ibus"));
        assert!(!cache_lists_module(ibus, "fcitx"));
        // Never treat a non-native protocol name as a loadable native module.
        assert!(!cache_lists_module(HOST_CACHE, "xim"));
    }

    #[test]
    fn bundled_cache_routes_fcitx_via_xim() {
        // The AppImage case: native module absent, but xim is available.
        assert_eq!(
            plan_ime_module("fcitx", Some(BUNDLED_CACHE)),
            ImePlan::UseXim
        );
        assert_eq!(
            plan_ime_module("ibus", Some(BUNDLED_CACHE)),
            ImePlan::UseXim
        );
    }

    #[test]
    fn native_cache_is_left_alone() {
        assert_eq!(
            plan_ime_module("fcitx", Some(HOST_CACHE)),
            ImePlan::LeaveAlone
        );
    }

    #[test]
    fn no_cache_is_left_alone() {
        assert_eq!(plan_ime_module("fcitx", None), ImePlan::LeaveAlone);
    }

    #[test]
    fn cache_without_native_or_xim_is_left_alone() {
        let bare = "\"im-cedilla.so\"\n\"cedilla\" \"Cedilla\" \"gtk30\" \"\" \"\"\n";
        assert_eq!(plan_ime_module("fcitx", Some(bare)), ImePlan::LeaveAlone);
    }
}
