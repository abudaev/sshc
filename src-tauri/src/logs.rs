// Error log: %APPDATA%\Workspace\logs\errors.log (only errors, from every part of the app),
// rotated at 1 MB to errors.1.log. sing-box's own output goes to logs\vpn.log.

use std::io::Write;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};
use tauri::AppHandle;
use tauri_plugin_opener::OpenerExt;

const MAX: u64 = 1024 * 1024;
const MAX_DEBUG: u64 = 8 * 1024 * 1024;
static LOCK: Mutex<()> = Mutex::new(());
// debug log (logs\debug.log): on unless logs\debug.off exists
static DEBUG: AtomicBool = AtomicBool::new(false);

pub fn init(app: &AppHandle) {
    DEBUG.store(!dir(app).join("debug.off").exists(), Ordering::Relaxed);
    debug(app, "app", &format!("Workspace {} запущен, данные: {}", app.package_info().version, crate::data_dir(app).display()));
}

pub fn debug_on() -> bool {
    DEBUG.load(Ordering::Relaxed)
}

/// Debug line: "<time> [source] message", only while the debug log is on.
pub fn debug(app: &AppHandle, source: &str, message: &str) {
    if !debug_on() {
        return;
    }
    let msg: String = message.replace(['\r', '\n'], " ").chars().take(4000).collect();
    let d = dir(app);
    append_max(d.join("debug.log"), d.join("debug.1.log"), &format!("{} [{}] {}", timestamp_ms(), source, msg), MAX_DEBUG);
}

// with milliseconds: the order of fast events matters when something hangs
fn timestamp_ms() -> String {
    let ms = SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.subsec_millis()).unwrap_or(0);
    let t = timestamp();
    format!("{}.{ms:03} UTC", t.trim_end_matches(" UTC"))
}

pub fn dir(app: &AppHandle) -> PathBuf {
    crate::data_dir(app).join("logs")
}

// "2026-12-01 10:00:00 UTC"
pub fn timestamp() -> String {
    let secs = SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs() as i64).unwrap_or(0);
    let (days, sod) = (secs.div_euclid(86400), secs.rem_euclid(86400));
    let z = days + 719468;
    let era = z.div_euclid(146097);
    let doe = z - era * 146097;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = yoe + era * 400 + if m <= 2 { 1 } else { 0 };
    format!("{y:04}-{m:02}-{d:02} {:02}:{:02}:{:02} UTC", sod / 3600, sod % 3600 / 60, sod % 60)
}

fn append(path: PathBuf, rotated: PathBuf, line: &str) {
    append_max(path, rotated, line, MAX)
}

fn append_max(path: PathBuf, rotated: PathBuf, line: &str, max: u64) {
    let _g = LOCK.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(p) = path.parent() {
        let _ = std::fs::create_dir_all(p);
    }
    if std::fs::metadata(&path).map(|m| m.len() > max).unwrap_or(false) {
        let _ = std::fs::rename(&path, &rotated);
    }
    if let Ok(mut f) = std::fs::OpenOptions::new().create(true).append(true).open(&path) {
        let _ = writeln!(f, "{line}");
    }
}

/// Writes one error line: "<time> [source] message".
pub fn error(app: &AppHandle, source: &str, message: &str) {
    let msg: String = message.replace(['\r', '\n'], " ").chars().take(2000).collect();
    let d = dir(app);
    append(d.join("errors.log"), d.join("errors.1.log"), &format!("{} [{}] {}", timestamp(), source, msg));
    // errors also in the debug log, in sequence with everything else
    debug(app, &format!("{source}!"), &msg);
}

/// sing-box output (all levels it prints, i.e. warnings and errors).
pub fn vpn(app: &AppHandle, line: &str) {
    let d = dir(app);
    append(d.join("vpn.log"), d.join("vpn.1.log"), &format!("{} {}", timestamp(), line.chars().take(2000).collect::<String>()));
}

// ----- commands -----

// Errors from the interface (uncaught exceptions, error messages shown to the user).
#[tauri::command]
pub fn log_error(app: AppHandle, source: String, message: String) {
    let source: String = source.chars().filter(|c| c.is_ascii_alphanumeric() || *c == '-' || *c == '.').take(32).collect();
    error(&app, if source.is_empty() { "ui" } else { &source }, &message);
}

// Events from the interface for the debug log (only sent while it's on).
#[tauri::command]
pub fn log_debug(app: AppHandle, source: String, message: String) {
    let source: String = source.chars().filter(|c| c.is_ascii_alphanumeric() || *c == '-' || *c == '.').take(32).collect();
    debug(&app, &format!("ui.{source}"), &message);
}

#[tauri::command]
pub fn logs_debug_set(app: AppHandle, on: bool) -> Result<bool, String> {
    let d = dir(&app);
    std::fs::create_dir_all(&d).map_err(|e| e.to_string())?;
    let flag = d.join("debug.off");
    if on {
        let _ = std::fs::remove_file(&flag);
    } else {
        std::fs::write(&flag, "").map_err(|e| e.to_string())?;
    }
    if !on {
        debug(&app, "app", "Отладочный журнал выключен");
    }
    DEBUG.store(on, Ordering::Relaxed);
    if on {
        debug(&app, "app", "Отладочный журнал включён");
    }
    // sing-box logs every connection while debugging: restart it with the new level
    if let Some(vpn) = tauri::Manager::try_state::<crate::vpn::SharedVpn>(&app) {
        vpn.inner().apply(&app);
    }
    Ok(on)
}

#[tauri::command]
pub fn logs_info(app: AppHandle) -> serde_json::Value {
    let d = dir(&app);
    let size = |n: &str| std::fs::metadata(d.join(n)).map(|m| m.len()).unwrap_or(0);
    serde_json::json!({ "dir": d.to_string_lossy(), "errors": size("errors.log"), "vpn": size("vpn.log"), "debugLog": size("debug.log"), "debug": debug_on() })
}

// The last lines of errors.log, newest last.
#[tauri::command]
pub fn logs_tail(app: AppHandle, lines: Option<usize>, file: Option<String>) -> Vec<String> {
    let name = match file.as_deref() {
        Some("debug") => "debug.log",
        Some("vpn") => "vpn.log",
        _ => "errors.log",
    };
    let text = std::fs::read_to_string(dir(&app).join(name)).unwrap_or_default();
    let all: Vec<&str> = text.lines().collect();
    let n = lines.unwrap_or(200).min(2000);
    all[all.len().saturating_sub(n)..].iter().map(|s| s.to_string()).collect()
}

#[tauri::command]
pub fn logs_open(app: AppHandle) -> Result<(), String> {
    let d = dir(&app);
    std::fs::create_dir_all(&d).map_err(|e| e.to_string())?;
    let file = d.join("errors.log");
    if !file.exists() {
        let _ = std::fs::write(&file, "");
    }
    // Explorer with errors.log selected
    app.opener().reveal_item_in_dir(&file).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn logs_clear(app: AppHandle) -> Result<(), String> {
    let d = dir(&app);
    for n in ["errors.log", "errors.1.log", "debug.log", "debug.1.log"] {
        let _ = std::fs::remove_file(d.join(n));
    }
    Ok(())
}
