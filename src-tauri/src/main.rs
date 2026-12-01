#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod known_hosts;
mod logs;
mod secret;
mod sftp;
mod ssh;
mod store;
mod ui;
mod bitwarden;
mod sites;
mod vpn;
mod ymusic;
mod ymusic_api;

use serde_json::{json, Map, Value};
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use tauri::{AppHandle, Manager, State, WebviewUrl, WebviewWindowBuilder};
use tauri_plugin_clipboard_manager::ClipboardExt;
use tauri_plugin_dialog::DialogExt;
use tauri_plugin_opener::OpenerExt;

pub struct AppState {
    pub store: Mutex<store::Store>,
    pub known: Mutex<known_hosts::KnownHosts>,
    pub prompts: Mutex<HashMap<String, tokio::sync::oneshot::Sender<Value>>>,
    pub ssh: ssh::Tabs,
}

type S<'a> = State<'a, Arc<AppState>>;

// ----- sessions & settings -----

#[tauri::command]
fn sessions_list(state: S) -> Value {
    state.store.lock().unwrap().list_sessions()
}

#[tauri::command]
fn sessions_save(state: S, session: Map<String, Value>) -> Value {
    state.store.lock().unwrap().upsert_session(&session)
}

#[tauri::command]
fn sessions_delete(state: S, id: String) {
    state.store.lock().unwrap().delete_session(&id)
}

#[tauri::command]
fn sessions_duplicate(state: S, id: String) -> Value {
    state.store.lock().unwrap().duplicate_session(&id)
}

#[tauri::command]
fn sessions_rename_folder(state: S, from: String, to: String) {
    state.store.lock().unwrap().rename_folder(&from, &to)
}

#[tauri::command]
async fn sessions_export(app: AppHandle, state: S<'_>) -> Result<Option<String>, String> {
    let d = app.dialog().file().set_title("Экспорт сессий").set_file_name("sshc-sessions.json").add_filter("JSON", &["json"]);
    let picked = tauri::async_runtime::spawn_blocking(move || d.blocking_save_file()).await.map_err(|e| e.to_string())?;
    let Some(path) = picked.and_then(|p| p.into_path().ok()) else { return Ok(None) };
    let data = json!({ "app": "sshc", "version": 1, "sessions": state.store.lock().unwrap().export_sessions() });
    std::fs::write(&path, serde_json::to_vec_pretty(&data).unwrap_or_default()).map_err(|e| e.to_string())?;
    Ok(Some(path.to_string_lossy().into_owned()))
}

#[tauri::command]
async fn sessions_import(app: AppHandle, state: S<'_>) -> Result<Option<usize>, String> {
    let d = app.dialog().file().set_title("Импорт сессий").add_filter("JSON", &["json"]);
    let picked = tauri::async_runtime::spawn_blocking(move || d.blocking_pick_file()).await.map_err(|e| e.to_string())?;
    let Some(path) = picked.and_then(|p| p.into_path().ok()) else { return Ok(None) };
    let text = std::fs::read_to_string(&path).map_err(|e| e.to_string())?;
    let data: Value = serde_json::from_str(&text).map_err(|e| e.to_string())?;
    let list = if data.is_array() { data.as_array() } else { data.get("sessions").and_then(Value::as_array) };
    let list = list.ok_or("Неверный формат файла")?;
    Ok(Some(state.store.lock().unwrap().import_sessions(list)))
}

#[tauri::command]
fn settings_get(state: S) -> Value {
    state.store.lock().unwrap().get_settings()
}

#[tauri::command]
fn settings_set(state: S, patch: Map<String, Value>) -> Value {
    state.store.lock().unwrap().set_settings(&patch)
}

#[tauri::command]
fn known_hosts_list(state: S) -> Value {
    state.known.lock().unwrap().list()
}

#[tauri::command]
fn known_hosts_remove(state: S, id: String) {
    state.known.lock().unwrap().remove(&id)
}

#[tauri::command]
async fn pick_key_file(app: AppHandle) -> Result<Option<String>, String> {
    let home = app.path().home_dir().unwrap_or_default();
    let ssh_dir = home.join(".ssh");
    let start = if ssh_dir.is_dir() { ssh_dir } else { home };
    let d = app
        .dialog()
        .file()
        .set_title("Выберите закрытый ключ")
        .set_directory(start)
        .add_filter("Все файлы", &["*"])
        .add_filter("PuTTY", &["ppk"]);
    let picked = tauri::async_runtime::spawn_blocking(move || d.blocking_pick_file()).await.map_err(|e| e.to_string())?;
    Ok(picked.and_then(|p| p.into_path().ok()).map(|p| p.to_string_lossy().into_owned()))
}

#[tauri::command]
fn clipboard_read(app: AppHandle) -> String {
    app.clipboard().read_text().unwrap_or_default()
}

#[tauri::command]
fn clipboard_write(app: AppHandle, text: String) {
    let _ = app.clipboard().write_text(text);
}

#[tauri::command]
fn open_external(app: AppHandle, url: String) {
    let low = url.to_lowercase();
    if low.starts_with("http://") || low.starts_with("https://") {
        let _ = app.opener().open_url(url, None::<&str>);
    }
}

#[tauri::command]
fn prompt_reply(state: S, id: String, result: Value) {
    ui::reply(&state, &id, result)
}

// ----- isolated modules (each module gets its own data file) -----

fn module_file(app: &AppHandle, id: &str) -> Result<PathBuf, String> {
    let ok = !id.is_empty() && id.len() <= 32 && id.chars().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-');
    if !ok {
        return Err("Недопустимое имя модуля".into());
    }
    Ok(data_dir(app).join("modules").join(format!("{id}.json")))
}

#[tauri::command]
fn module_data_get(app: AppHandle, id: String) -> Result<Value, String> {
    Ok(store::read_json(&module_file(&app, &id)?).unwrap_or(Value::Null))
}

#[tauri::command]
fn module_data_set(app: AppHandle, id: String, data: Value) -> Result<(), String> {
    const MAX: usize = 16 * 1024 * 1024;
    if serde_json::to_vec(&data).map(|v| v.len()).unwrap_or(usize::MAX) > MAX {
        return Err("Данные модуля слишком большие".into());
    }
    store::write_json_atomic(&module_file(&app, &id)?, &data).map_err(|e| e.to_string())
}

// ----- ssh -----

#[tauri::command]
fn ssh_connect(app: AppHandle, state: S, tab_id: String, target: Value, size: Value) {
    let st = state.inner().clone();
    state.ssh.connect(app, st, tab_id, target, size)
}

#[tauri::command]
fn ssh_write(state: S, tab_id: String, data: String) {
    state.ssh.write(&tab_id, data)
}

#[tauri::command]
fn ssh_resize(state: S, tab_id: String, cols: u32, rows: u32) {
    state.ssh.resize(&tab_id, cols, rows)
}

#[tauri::command]
fn ssh_disconnect(state: S, tab_id: String) {
    state.ssh.disconnect(&tab_id)
}

// %APPDATA%\Workspace (~/.config/Workspace). Data of SSHC, the app's former name, moves here once.
pub(crate) fn data_dir(app: &AppHandle) -> PathBuf {
    app.path().config_dir().map(|d| d.join("Workspace")).unwrap_or_else(|_| PathBuf::from("."))
}

fn migrate_from_sshc(app: &AppHandle) {
    let Ok(config) = app.path().config_dir() else { return };
    let (old, new) = (config.join("SSHC"), config.join("Workspace"));
    if old.is_dir() && !new.exists() {
        let _ = std::fs::rename(&old, &new);
    }
}

fn main() {
    tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            if let Some(w) = app.get_webview_window("main") {
                let _ = w.unminimize();
                let _ = w.set_focus();
            }
        }))
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_clipboard_manager::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(sites::bridge_plugin())
        .setup(|app| {
            migrate_from_sshc(app.handle());
            logs::init(app.handle());
            sites::mark_start();
            let dir = data_dir(app.handle());
            let vpn = vpn::Vpn::load(&dir);
            app.manage(vpn.clone());
            // bind the webviews' proxy ports first: apply() must see that the ports are in use and
            // keep sing-box running as a direct pass-through even while the VPN is disconnected
            let _ = vpn.webview_proxy_url("web");
            vpn.apply(app.handle());
            app.manage(Arc::new(ymusic::YMusic::new(&dir, vpn.clone())));
            app.manage(Arc::new(sites::Sites::default()));
            app.manage(Arc::new(AppState {
                store: Mutex::new(store::Store::new(&dir)),
                known: Mutex::new(known_hosts::KnownHosts::new(&dir)),
                prompts: Mutex::new(HashMap::new()),
                ssh: ssh::Tabs::default(),
            }));
            let page = if std::env::args().any(|a| a == "--gallery") { "gallery.html" } else { "index.html" };
            let builder = WebviewWindowBuilder::new(app, "main", WebviewUrl::App(page.into()))
                .title("Workspace")
                .inner_size(1280.0, 800.0)
                .min_inner_size(800.0, 500.0)
                .background_color(tauri::window::Color(0x1e, 0x1f, 0x22, 0xff));
            // Volna plays audio from the main webview: it takes the VPN's "volna" port when set up
            let builder = match vpn.webview_proxy_url("volna") {
                Some(p) => builder.proxy_url(p),
                None => builder,
            };
            builder.build()?;
            Ok(())
        })
        .on_window_event(|window, event| {
            if let tauri::WindowEvent::Destroyed = event {
                let state = window.state::<Arc<AppState>>();
                state.ssh.disconnect_all();
                window.state::<vpn::SharedVpn>().stop();
                ui::cancel_all(&state);
            }
        })
        .invoke_handler(tauri::generate_handler![
            sessions_list,
            sessions_save,
            sessions_delete,
            sessions_duplicate,
            sessions_rename_folder,
            sessions_export,
            sessions_import,
            settings_get,
            settings_set,
            known_hosts_list,
            known_hosts_remove,
            pick_key_file,
            clipboard_read,
            clipboard_write,
            open_external,
            prompt_reply,
            module_data_get,
            module_data_set,
            sites::sites_get,
            sites::sites_set,
            sites::site_favicon,
            sites::site_open,
            sites::site_bounds,
            sites::site_visible,
            sites::site_focus_main,
            sites::site_nav,
            sites::site_close,
            sites::site_reset,
            sites::bw_open,
            bitwarden::bw_status,
            vpn::vpn_get,
            vpn::vpn_set,
            vpn::vpn_connect,
            logs::log_error,
            logs::log_debug,
            logs::logs_debug_set,
            logs::logs_info,
            logs::logs_tail,
            logs::logs_open,
            logs::logs_clear,
            vpn::vpn_install_core,
            vpn::vpn_test,
            vpn::vpn_log,
            bitwarden::bw_install,
            bitwarden::bw_remove,
            sites::site_notification_click,
            ymusic::ym_auth_state,
            ymusic::ym_auth_start,
            ymusic::ym_open_device_page,
            ymusic::ym_auth_cancel,
            ymusic::ym_logout,
            ymusic::ym_wave_tracks,
            ymusic::ym_wave_feedback,
            ymusic::ym_track_url,
            ymusic::ym_track_rate,
            ssh_connect,
            ssh_write,
            ssh_resize,
            ssh_disconnect,
            sftp::sftp_list,
            sftp::sftp_mkdir,
            sftp::sftp_rename,
            sftp::sftp_delete,
            sftp::sftp_download,
            sftp::sftp_upload,
        ])
        .run(tauri::generate_context!())
        .expect("error while running Workspace");
}
