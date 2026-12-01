// Web sites in the left rail (Jira, Confluence, Slack, ...).
//
// Each site runs in native child webviews of the main window (iframes are refused by such
// sites). Sites and the browser module share one browser profile (<data>/web), like a regular
// browser: one sign-in for SSO, one Bitwarden vault (src/bitwarden.rs).
// Site pages get no access to SSHC: remote origins may call only the two commands of the
// "sitebridge" plugin (capabilities/sites.json), used by the injected notification shim.
//
// Navigation policy:
// - in-place navigation is allowed for http(s) (sign-in flows hop across domains);
// - a new window/tab on the same base domain opens as a new tab of the same site module;
// - anything else goes to the system browser.

use serde_json::{json, Value};
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use tauri::webview::{DownloadEvent, NewWindowResponse, PageLoadEvent, WebviewBuilder};
use tauri::{AppHandle, Emitter, LogicalPosition, LogicalSize, Manager, Runtime, Url, Webview, WebviewUrl};
use tauri_plugin_opener::OpenerExt;

type Res<T> = Result<T, String>;

#[derive(Default)]
pub struct Sites {
    // webview label -> site id (only webviews created here)
    tabs: Mutex<HashMap<String, String>>,
}

type S<'a> = tauri::State<'a, Arc<Sites>>;

const SHIM: &str = include_str!("site_shim.js");

fn sites_file(app: &AppHandle) -> PathBuf {
    crate::data_dir(app).join("sites.json")
}

fn valid_id(id: &str) -> bool {
    !id.is_empty() && id.len() <= 32 && id.chars().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit())
}

fn valid_label(label: &str) -> bool {
    (label.len() <= 64 && label.starts_with("site-") && label[5..].chars().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-'))
        || label == "bw-main"
        || label == "bw-panel"
}

// Shared profile with browser extensions (Bitwarden) for every web webview.
// All webviews on one profile must use the same environment options, so this is the only place
// that sets them.
fn web_builder(app: &AppHandle, label: &str, url: Url) -> WebviewBuilder<tauri::Wry> {
    let mut b = WebviewBuilder::new(label, WebviewUrl::External(url))
        .data_directory(crate::data_dir(app).join("web"))
        .browser_extensions_enabled(true);
    // VPN: the local sing-box port for web traffic (fixed for this run, see vpn.rs)
    if let Some(p) = app.try_state::<crate::vpn::SharedVpn>().and_then(|v| v.webview_proxy_url("web")) {
        b = b.proxy_url(p);
    }
    let ext = crate::bitwarden::extensions_dir(app);
    if std::fs::read_dir(&ext).map(|mut d| d.next().is_some()).unwrap_or(false) {
        b = b.extensions_path(ext);
    }
    b
}

fn http_url(url: &str) -> Res<Url> {
    let u = Url::parse(url).map_err(|_| "Неверный адрес".to_string())?;
    if !matches!(u.scheme(), "http" | "https") || u.host_str().is_none() {
        return Err("Поддерживаются только адреса http и https".into());
    }
    Ok(u)
}

// Second-level suffixes under which the registrable domain takes three labels.
const SECOND_LEVEL: &[&str] = &[
    "co.uk", "org.uk", "ac.uk", "gov.uk", "com.au", "net.au", "org.au", "co.jp", "co.kr", "com.br", "com.cn", "com.tr",
    "com.ru", "net.ru", "org.ru", "msk.ru", "spb.ru", "com.ua", "co.nz", "co.za", "co.in", "com.mx", "com.sg",
];

// "team.atlassian.net" -> "atlassian.net", "a.b.example.co.uk" -> "example.co.uk"; IPs as is.
pub fn base_domain(host: &str) -> String {
    let host = host.trim_end_matches('.').to_ascii_lowercase();
    if host.parse::<std::net::IpAddr>().is_ok() || host.starts_with('[') {
        return host;
    }
    let labels: Vec<&str> = host.split('.').collect();
    if labels.len() <= 2 {
        return host;
    }
    let last2 = labels[labels.len() - 2..].join(".");
    let n = if SECOND_LEVEL.contains(&last2.as_str()) { 3 } else { 2 };
    labels[labels.len().saturating_sub(n)..].join(".")
}

fn same_site(a: &Url, b: &Url) -> bool {
    match (a.host_str(), b.host_str()) {
        (Some(x), Some(y)) => base_domain(x) == base_domain(y),
        _ => false,
    }
}

fn emit_main<S: serde::Serialize + Clone>(app: &AppHandle, event: &str, payload: S) {
    let _ = app.emit_to(tauri::EventTarget::webview("main"), event, payload);
}

// ----- stored list of sites -----

#[tauri::command]
pub fn sites_get(app: AppHandle) -> Value {
    crate::store::read_json(&sites_file(&app)).filter(Value::is_array).unwrap_or_else(|| json!([]))
}

#[tauri::command]
pub fn sites_set(app: AppHandle, sites: Value) -> Res<()> {
    let list = sites.as_array().ok_or("Ожидался список сайтов")?;
    if list.len() > 50 {
        return Err("Слишком много сайтов".into());
    }
    for s in list {
        let id = s.get("id").and_then(Value::as_str).unwrap_or("");
        let url = s.get("url").and_then(Value::as_str).unwrap_or("");
        if !valid_id(id) {
            return Err("Неверный идентификатор сайта".into());
        }
        http_url(url)?;
    }
    if serde_json::to_vec(&sites).map(|v| v.len()).unwrap_or(usize::MAX) > 2 * 1024 * 1024 {
        return Err("Список сайтов слишком большой".into());
    }
    for s in list {
        for d in s.get("vpnDomains").and_then(Value::as_array).into_iter().flatten() {
            if clean_domain(d.as_str().unwrap_or("")).is_none() {
                return Err(format!("Неверный домен: {}", d.as_str().unwrap_or("")));
            }
        }
    }
    crate::store::write_json_atomic(&sites_file(&app), &sites).map_err(|e| e.to_string())?;
    if let Some(vpn) = app.try_state::<crate::vpn::SharedVpn>() {
        vpn.inner().sites_changed(&app);
    }
    Ok(())
}

// "*.Telegram.org/" -> "telegram.org"
fn clean_domain(d: &str) -> Option<String> {
    let d = d.trim().trim_start_matches("*.").trim_start_matches('.').trim_end_matches('/').to_ascii_lowercase();
    let ok = !d.is_empty() && d.len() <= 253 && d.contains('.') && d.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '.') && !d.starts_with('-') && !d.contains("..");
    ok.then_some(d)
}

/// Domains of the sites marked "через VPN": the site's own domain (with subdomains) plus the extra ones.
pub fn vpn_domains(app: &AppHandle) -> Vec<String> {
    let mut out: Vec<String> = vec![];
    for s in sites_get(app.clone()).as_array().into_iter().flatten() {
        if s.get("vpn").and_then(Value::as_bool) != Some(true) {
            continue;
        }
        if let Some(host) = s.get("url").and_then(Value::as_str).and_then(|u| Url::parse(u).ok()).and_then(|u| u.host_str().map(base_domain)) {
            out.push(host);
        }
        for d in s.get("vpnDomains").and_then(Value::as_array).into_iter().flatten() {
            out.extend(d.as_str().and_then(clean_domain));
        }
    }
    out.sort();
    out.dedup();
    out
}

// Site icon as a data: URL (the page's <link rel=icon>, else /favicon.ico); null if none.
#[tauri::command]
pub async fn site_favicon(app: AppHandle, url: String) -> Res<Option<String>> {
    use base64::Engine;
    let base = http_url(&url)?;
    let mut hb = reqwest::Client::builder();
    if let Some(p) = crate::vpn::proxy_for(&app, "app") {
        hb = hb.proxy(p);
    }
    let http = hb
        .user_agent("Mozilla/5.0 (Windows NT 10.0; Win64; x64) Workspace")
        .timeout(std::time::Duration::from_secs(8))
        .build()
        .map_err(|e| e.to_string())?;
    let mut candidates: Vec<Url> = Vec::new();
    if let Ok(r) = http.get(base.clone()).send().await {
        let page_url = r.url().clone();
        if let Ok(html) = r.text().await {
            let head = &html[..html.len().min(200_000)];
            for tag in head.split('<').filter(|t| t.len() > 5 && t[..5].eq_ignore_ascii_case("link ")) {
                let lower = tag.to_ascii_lowercase();
                if !(lower.contains("rel=\"icon\"") || lower.contains("rel=\"shortcut icon\"") || lower.contains("rel=icon") || lower.contains("rel='icon'") || lower.contains("apple-touch-icon")) {
                    continue;
                }
                if let Some(i) = lower.find("href=") {
                    let rest = &tag[i + 5..];
                    let q = rest.chars().next().unwrap_or(' ');
                    let href: String = if q == '"' || q == '\'' {
                        rest[1..].chars().take_while(|c| *c != q).collect()
                    } else {
                        rest.chars().take_while(|c| !c.is_whitespace() && *c != '>').collect()
                    };
                    if let Ok(u) = page_url.join(&href) {
                        candidates.push(u);
                    }
                }
            }
            if let Ok(u) = page_url.join("/favicon.ico") {
                candidates.push(u);
            }
        }
    }
    if let Ok(u) = base.join("/favicon.ico") {
        candidates.push(u);
    }
    for u in candidates.into_iter().filter(|u| u.scheme() == "https" || u.scheme() == "http").take(6) {
        let Ok(r) = http.get(u).send().await else { continue };
        if !r.status().is_success() {
            continue;
        }
        let ct = r.headers().get("content-type").and_then(|v| v.to_str().ok()).unwrap_or("").to_ascii_lowercase();
        let Ok(bytes) = r.bytes().await else { continue };
        if bytes.is_empty() || bytes.len() > 256 * 1024 {
            continue;
        }
        let mime = if ct.starts_with("image/") && !ct.contains("svg") {
            ct.split(';').next().unwrap_or("image/png").trim().to_string()
        } else if bytes.starts_with(&[0x89, b'P', b'N', b'G']) {
            "image/png".into()
        } else if bytes.starts_with(&[0, 0, 1, 0]) {
            "image/x-icon".into()
        } else if bytes.starts_with(b"GIF8") {
            "image/gif".into()
        } else if bytes.starts_with(&[0xff, 0xd8]) {
            "image/jpeg".into()
        } else {
            continue; // svg and unknown types are skipped (svg could carry scripts)
        };
        return Ok(Some(format!("data:{mime};base64,{}", base64::engine::general_purpose::STANDARD.encode(&bytes))));
    }
    Ok(None)
}

// ----- webviews -----

fn webview(app: &AppHandle, label: &str) -> Res<Webview> {
    if !valid_label(label) {
        return Err("Неверная вкладка".into());
    }
    app.get_webview(label).ok_or_else(|| "Вкладка закрыта".to_string())
}

fn open_external(app: &AppHandle, url: &Url) {
    if matches!(url.scheme(), "http" | "https" | "mailto" | "tel" | "msteams" | "slack" | "zoommtg") {
        let _ = app.opener().open_url(url.as_str(), None::<&str>);
    }
}

// Creates a tab (child webview) of site `site_id` at the given bounds (CSS px of the main view).
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn site_open(app: AppHandle, sites: S<'_>, site_id: String, label: String, url: String, home: String, browser: bool, x: f64, y: f64, w: f64, h: f64, visible: bool) -> Res<()> {
    if !valid_id(&site_id) || !valid_label(&label) || !label.starts_with(&format!("site-{site_id}-")) {
        return Err("Неверная вкладка".into());
    }
    crate::logs::debug(&app, "site", &format!("open {label} {url} at {x},{y} {w}x{h} visible={visible}"));
    if app.get_webview(&label).is_some() {
        crate::logs::debug(&app, "site", &format!("open {label}: уже существует"));
        return Err("Вкладка уже открыта".into());
    }
    // the browser module may start a tab empty; it has no home domain (every link opens as a tab)
    let browser = browser && site_id == "browser";
    let url = if browser && url == "about:blank" { Url::parse("about:blank").unwrap() } else { http_url(&url)? };
    let home = if browser { url.clone() } else { http_url(&home)? };
    let window = app.get_window("main").ok_or("Нет главного окна")?;

    let nav_app = app.clone();
    let new_app = app.clone();
    let new_label = label.clone();
    let new_home = home.clone();
    let title_app = app.clone();
    let load_app = app.clone();
    let dl_app = app.clone();

    let builder = web_builder(&app, &label, url)
        .initialization_script(SHIM)
        .on_navigation({
            let nav_label = label.clone();
            move |u| {
                let ok = matches!(u.scheme(), "http" | "https" | "about" | "data" | "blob");
                crate::logs::debug(&nav_app, "nav", &format!("{nav_label} -> {u}{}", if ok { "" } else { " (во внешний браузер)" }));
                if !ok {
                    open_external(&nav_app, u);
                }
                ok
            }
        })
        .on_new_window(move |u, _features| {
            // same base domain as the site's home -> new tab here; otherwise the system browser
            // Bitwarden asks for its own window (unlock, passkeys, …): there are no browser windows
            // here, the side panel takes that role
            if u.scheme() == "chrome-extension" && u.host_str().is_some_and(|h| *BW_ID.lock().unwrap() == h || h == crate::bitwarden::EXTENSION_ID) {
                crate::logs::debug(&new_app, "bitwarden", &format!("{new_label}: окно расширения {u} -> боковая панель"));
                emit_main(&new_app, "bw:popout", json!({ "label": new_label, "url": u.as_str() }));
                return NewWindowResponse::Deny;
            }
            let here = matches!(u.scheme(), "http" | "https") && (browser || same_site(&u, &new_home));
            crate::logs::debug(&new_app, "nav", &format!("{new_label} новое окно {u}: {}", if here { "вкладка" } else { "внешний браузер" }));
            if here {
                emit_main(&new_app, "site:new-tab", json!({ "label": new_label, "url": u.as_str() }));
            } else {
                open_external(&new_app, &u);
            }
            NewWindowResponse::Deny
        })
        .on_document_title_changed(move |wv, title| {
            emit_main(&title_app, "site:title", json!({ "label": wv.label(), "title": title.chars().take(300).collect::<String>() }));
        })
        .on_page_load(move |wv, p| {
            let state = if matches!(p.event(), PageLoadEvent::Started) { "loading" } else { "done" };
            crate::logs::debug(&load_app, "load", &format!("{} {state} {}", wv.label(), p.url()));
            emit_main(&load_app, "site:load", json!({ "label": wv.label(), "url": p.url().as_str(), "state": state }));
        })
        .on_download(move |wv, ev| {
            if let DownloadEvent::Finished { url: _, path, success } = &ev {
                crate::logs::debug(&dl_app, "download", &format!("{} {:?} success={success}", wv.label(), path));
            }
            if let DownloadEvent::Finished { url: _, path, success } = ev {
                let file = path.as_ref().and_then(|p| p.file_name()).map(|n| n.to_string_lossy().into_owned());
                emit_main(&dl_app, "site:download", json!({ "label": wv.label(), "file": file, "path": path.map(|p| p.to_string_lossy().into_owned()), "success": success }));
            }
            true
        });

    let wv = window
        .add_child(builder, LogicalPosition::new(x, y), LogicalSize::new(w.max(1.0), h.max(1.0)))
        .map_err(|e| {
            crate::logs::error(&app, "site", &format!("Не удалось создать вкладку {label}: {e}"));
            e.to_string()
        })?;
    watch_process(&app, &wv);
    crate::logs::debug(&app, "site", &format!("open {label}: создана"));
    if !visible {
        let _ = wv.hide();
    }
    sites.tabs.lock().unwrap().insert(label, site_id);
    Ok(())
}

#[tauri::command]
pub fn site_bounds(app: AppHandle, label: String, x: f64, y: f64, w: f64, h: f64) -> Res<()> {
    crate::logs::debug(&app, "view", &format!("bounds {label} {x},{y} {w}x{h}"));
    let wv = webview(&app, &label)?;
    wv.set_position(LogicalPosition::new(x, y)).map_err(|e| e.to_string())?;
    wv.set_size(LogicalSize::new(w.max(1.0), h.max(1.0))).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn site_visible(app: AppHandle, label: String, visible: bool, focus: bool) -> Res<()> {
    crate::logs::debug(&app, "view", &format!("{} {label}{}", if visible { "show" } else { "hide" }, if focus { " +focus" } else { "" }));
    let wv = webview(&app, &label).inspect_err(|e| crate::logs::debug(&app, "view", &format!("{label}: {e}")))?;
    if visible {
        wv.show().map_err(|e| e.to_string())?;
        if focus {
            let _ = wv.set_focus();
        }
    } else {
        wv.hide().map_err(|e| e.to_string())?;
    }
    Ok(())
}

// Gives keyboard focus back to the SSHC interface (after a site had it).
#[tauri::command]
pub fn site_focus_main(app: AppHandle) {
    if let Some(wv) = app.get_webview("main") {
        let _ = wv.set_focus();
    }
}

// action: back | forward | reload | home:<url> | external
#[tauri::command]
pub fn site_nav(app: AppHandle, label: String, action: String) -> Res<()> {
    crate::logs::debug(&app, "nav", &format!("{label} {action}"));
    let wv = webview(&app, &label)?;
    match action.as_str() {
        "back" => wv.eval("history.back()").map_err(|e| e.to_string()),
        "forward" => wv.eval("history.forward()").map_err(|e| e.to_string()),
        "reload" => wv.reload().map_err(|e| e.to_string()),
        "external" => {
            let u = wv.url().map_err(|e| e.to_string())?;
            open_external(&app, &u);
            Ok(())
        }
        a if a.starts_with("home:") => wv.navigate(http_url(&a[5..])?).map_err(|e| e.to_string()),
        _ => Err("Неизвестное действие".into()),
    }
}

#[tauri::command]
pub fn site_close(app: AppHandle, sites: S, label: String) -> Res<()> {
    crate::logs::debug(&app, "site", &format!("close {label}"));
    sites.tabs.lock().unwrap().remove(&label);
    if let Ok(wv) = webview(&app, &label) {
        wv.close().map_err(|e| e.to_string())?;
    }
    Ok(())
}

// The interface was reloaded: close the site and Bitwarden webviews left from before,
// the new page creates its own.
#[tauri::command]
pub fn site_reset(app: AppHandle, sites: S) {
    crate::logs::debug(&app, "site", &format!("reset: интерфейс перезагружен, открытых окон {}", app.webviews().len().saturating_sub(1)));
    sites.tabs.lock().unwrap().clear();
    for (label, wv) in app.webviews() {
        if label != "main" && valid_label(&label) {
            let _ = wv.close();
        }
    }
}

// Bitwarden window: the module in the rail ("bw-main") or the side panel next to a site ("bw-panel").
#[tauri::command]
pub async fn bw_open(app: AppHandle, label: String, x: f64, y: f64, w: f64, h: f64) -> Res<()> {
    if label != "bw-main" && label != "bw-panel" {
        return Err("Неверное окно".into());
    }
    crate::logs::debug(&app, "bitwarden", &format!("open {label} at {x},{y} {w}x{h} (существует: {})", app.get_webview(&label).is_some()));
    if let Some(wv) = app.get_webview(&label) {
        wv.set_position(LogicalPosition::new(x, y)).map_err(|e| e.to_string())?;
        wv.set_size(LogicalSize::new(w.max(1.0), h.max(1.0))).map_err(|e| e.to_string())?;
        return wv.show().map_err(|e| e.to_string());
    }
    if !crate::bitwarden::installed(&app) {
        return Err("Bitwarden не установлен".into());
    }
    let window = app.get_window("main").ok_or("Нет главного окна")?;
    let ext_app = app.clone();
    // opens on a blank page; the vault page is loaded once the extension is confirmed in the profile
    let load_app = app.clone();
    let builder = web_builder(&app, &label, Url::parse("about:blank").unwrap())
        .on_page_load(move |wv, p| {
            let done = !matches!(p.event(), PageLoadEvent::Started);
            crate::logs::debug(&load_app, "load", &format!("{} {} {}", wv.label(), if done { "done" } else { "loading" }, p.url()));
            // Right after Workspace starts, the extension's background service worker may not be up
            // yet when its page loads; the page then waits for it forever (white, spinner). Reloading
            // once fixes it, so the first extension page of a cold start reloads itself after a moment.
            if done && p.url().scheme() == "chrome-extension" && START.elapsed() < std::time::Duration::from_secs(30) && BW_RELOADED.lock().unwrap().insert(wv.label().to_string()) {
                let app2 = load_app.clone();
                let wv = wv.clone();
                std::thread::spawn(move || {
                    std::thread::sleep(std::time::Duration::from_millis(1500));
                    crate::logs::debug(&app2, "bitwarden", &format!("{}: перезагрузка после холодного старта", wv.label()));
                    let _ = wv.eval("location.reload()");
                });
            }
        })
        .on_navigation(move |u| match u.scheme() {
        "chrome-extension" => u.host_str().is_some_and(|h| *BW_ID.lock().unwrap() == h),
        "about" | "data" | "blob" => true,
        _ => {
            // links in the vault (web vault, help, item URIs) open outside
            open_external(&ext_app, u);
            false
        }
    });
    let wv = window
        .add_child(builder, LogicalPosition::new(x, y), LogicalSize::new(w.max(1.0), h.max(1.0)))
        .map_err(|e| e.to_string())?;
    let (tx, rx) = tokio::sync::oneshot::channel::<Result<String, String>>();
    let tx = Mutex::new(Some(tx));
    crate::bitwarden::ensure_loaded(&wv, crate::bitwarden::dir(&app), Arc::new(move |r| {
        if let Some(tx) = tx.lock().unwrap().take() {
            let _ = tx.send(r);
        }
    }));
    let res = match tokio::time::timeout(std::time::Duration::from_secs(30), rx).await {
        Ok(Ok(r)) => r,
        Ok(Err(_)) => Err("WebView2 не ответил".into()),
        Err(_) => Err("WebView2 не загрузил расширение за 30 секунд".into()),
    };
    crate::logs::debug(&app, "bitwarden", &format!("{label}: расширение {res:?}"));
    watch_process(&app, &wv);
    let res = res.and_then(|id| {
        let url = crate::bitwarden::popup_url_for(&app, &id).and_then(|u| Url::parse(&u).ok()).ok_or("Нет страницы расширения")?;
        *BW_ID.lock().unwrap() = id;
        wv.navigate(url).map_err(|e| e.to_string())
    });
    if let Err(e) = res {
        crate::logs::error(&app, "bitwarden", &format!("Открытие расширения: {e}"));
        let _ = wv.close();
        return Err(e);
    }
    let _ = wv.set_focus();
    Ok(())
}

// the id WebView2 registered Bitwarden under (normally EXTENSION_ID, from the manifest key)
static BW_ID: Mutex<String> = Mutex::new(String::new());
static BW_RELOADED: Mutex<std::collections::BTreeSet<String>> = Mutex::new(std::collections::BTreeSet::new());
static START: std::sync::LazyLock<std::time::Instant> = std::sync::LazyLock::new(std::time::Instant::now);

/// Marks the start of the run (for the cold-start reload of the Bitwarden page).
pub fn mark_start() {
    let _ = *START;
}

// Notification was clicked in the notification center: run the page's onclick handler.
#[tauri::command]
pub fn site_notification_click(app: AppHandle, label: String, id: u32) -> Res<()> {
    let wv = webview(&app, &label)?;
    wv.eval(format!("window.__sshcNotificationClick && window.__sshcNotificationClick({id})")).map_err(|e| e.to_string())
}

// ----- "sitebridge" plugin: the only commands site pages may call -----

fn site_of<R: Runtime>(app: &tauri::AppHandle<R>, wv: &Webview<R>) -> Option<String> {
    app.try_state::<Arc<Sites>>()?.tabs.lock().unwrap().get(wv.label()).cloned()
}

fn clip(v: &Value, key: &str, n: usize) -> String {
    v.get(key).and_then(Value::as_str).unwrap_or("").chars().take(n).collect()
}

#[tauri::command]
fn notify<R: Runtime>(app: tauri::AppHandle<R>, webview: Webview<R>, n: Value) -> Res<()> {
    let Some(site_id) = site_of(&app, &webview) else { return Err("not a site".into()) };
    let id = n.get("id").and_then(Value::as_u64).unwrap_or(0) as u32;
    let payload = json!({
        "label": webview.label(),
        "siteId": site_id,
        "id": id,
        "title": clip(&n, "title", 200),
        "body": clip(&n, "body", 600),
        "tag": clip(&n, "tag", 100),
    });
    let _ = app.emit_to(tauri::EventTarget::webview("main"), "site:notify", payload);
    if let Some(w) = app.get_window("main") {
        if !w.is_focused().unwrap_or(true) {
            let _ = w.request_user_attention(Some(tauri::UserAttentionType::Informational));
        }
    }
    Ok(())
}

// Shortcuts pressed inside a site that belong to SSHC: Ctrl+Alt+1..9 (switch apps) and the
// tab keys Ctrl+T / Ctrl+W / Ctrl+L / Ctrl+Tab / Ctrl+Shift+Tab.
#[tauri::command]
fn hotkey<R: Runtime>(app: tauri::AppHandle<R>, webview: Webview<R>, key: String) -> Res<()> {
    let ok = matches!(key.as_str(), "1" | "2" | "3" | "4" | "5" | "6" | "7" | "8" | "9" | "t" | "w" | "l" | "tab" | "shift-tab");
    if site_of(&app, &webview).is_none() || !ok {
        return Err("not allowed".into());
    }
    let _ = app.emit_to(tauri::EventTarget::webview("main"), "site:hotkey", json!({ "label": webview.label(), "key": key }));
    Ok(())
}

pub fn bridge_plugin<R: Runtime>() -> tauri::plugin::TauriPlugin<R> {
    tauri::plugin::Builder::new("sitebridge").invoke_handler(tauri::generate_handler![notify, hotkey]).build()
}

#[cfg(test)]
mod tests {
    use super::base_domain;
    #[test]
    fn domains() {
        assert_eq!(base_domain("team.atlassian.net"), "atlassian.net");
        assert_eq!(base_domain("app.slack.com"), "slack.com");
        assert_eq!(base_domain("jira.corp.example.co.uk"), "example.co.uk");
        assert_eq!(base_domain("localhost"), "localhost");
        assert_eq!(base_domain("10.0.0.5"), "10.0.0.5");
    }
}

/// Crashes and hangs of the WebView2 processes behind a webview: logged with details, and recovered:
/// a site whose page process died reloads; a dead Bitwarden window is closed and the interface
/// creates it again (its extension pages share one process, so both windows die together).
#[cfg(windows)]
fn watch_process(app: &AppHandle, wv: &Webview) {
    use webview2_com::Microsoft::Web::WebView2::Win32::*;
    use webview2_com::{take_pwstr, ProcessFailedEventHandler};
    use windows_core::{Interface, PWSTR};
    let app = app.clone();
    let label = wv.label().to_string();
    let _ = wv.with_webview(move |pw| unsafe {
        let Ok(core) = pw.controller().CoreWebView2() else { return };
        let handler = ProcessFailedEventHandler::create(Box::new(move |sender, args| {
            let mut kind = COREWEBVIEW2_PROCESS_FAILED_KIND(-1);
            let (mut reason, mut code, mut desc) = (COREWEBVIEW2_PROCESS_FAILED_REASON(-1), 0i32, String::new());
            if let Some(a) = &args {
                let _ = a.ProcessFailedKind(&mut kind);
                if let Ok(a2) = a.cast::<ICoreWebView2ProcessFailedEventArgs2>() {
                    let _ = a2.Reason(&mut reason);
                    let _ = a2.ExitCode(&mut code);
                    let mut p = PWSTR::null();
                    if a2.ProcessDescription(&mut p).is_ok() {
                        desc = take_pwstr(p);
                    }
                }
            }
            let what = match kind {
                COREWEBVIEW2_PROCESS_FAILED_KIND_BROWSER_PROCESS_EXITED => "процесс браузера WebView2 завершился",
                COREWEBVIEW2_PROCESS_FAILED_KIND_RENDER_PROCESS_EXITED => "процесс страницы упал",
                COREWEBVIEW2_PROCESS_FAILED_KIND_RENDER_PROCESS_UNRESPONSIVE => "страница не отвечает (зависла)",
                COREWEBVIEW2_PROCESS_FAILED_KIND_FRAME_RENDER_PROCESS_EXITED => "процесс фрейма упал",
                COREWEBVIEW2_PROCESS_FAILED_KIND_GPU_PROCESS_EXITED => "процесс GPU завершился",
                COREWEBVIEW2_PROCESS_FAILED_KIND_UTILITY_PROCESS_EXITED => "служебный процесс завершился",
                _ => "процесс WebView2 завершился",
            };
            let why = match reason {
                COREWEBVIEW2_PROCESS_FAILED_REASON_CRASHED => "сбой",
                COREWEBVIEW2_PROCESS_FAILED_REASON_LAUNCH_FAILED => "не запустился",
                COREWEBVIEW2_PROCESS_FAILED_REASON_OUT_OF_MEMORY => "нехватка памяти",
                COREWEBVIEW2_PROCESS_FAILED_REASON_TERMINATED => "завершён извне",
                COREWEBVIEW2_PROCESS_FAILED_REASON_UNRESPONSIVE => "не отвечал",
                COREWEBVIEW2_PROCESS_FAILED_REASON_PROFILE_DELETED => "профиль удалён",
                _ => "причина не указана",
            };
            crate::logs::error(&app, "webview2", &format!("{label}: {what}; {why}; код {code:#x}; процесс «{desc}» (kind {}, reason {})", kind.0, reason.0));
            let dead = kind != COREWEBVIEW2_PROCESS_FAILED_KIND_RENDER_PROCESS_UNRESPONSIVE
                && kind != COREWEBVIEW2_PROCESS_FAILED_KIND_GPU_PROCESS_EXITED
                && kind != COREWEBVIEW2_PROCESS_FAILED_KIND_UTILITY_PROCESS_EXITED;
            if dead && (label == "bw-main" || label == "bw-panel") {
                emit_main(&app, "bw:crashed", json!({ "label": label }));
            } else if dead && kind == COREWEBVIEW2_PROCESS_FAILED_KIND_BROWSER_PROCESS_EXITED {
                emit_main(&app, "site:crashed", json!({ "label": label }));
            } else if kind == COREWEBVIEW2_PROCESS_FAILED_KIND_RENDER_PROCESS_EXITED {
                crate::logs::debug(&app, "site", &format!("{label}: перезагрузка после сбоя страницы"));
                if let Some(core) = &sender {
                    let _ = core.Reload();
                }
            }
            Ok(())
        }));
        let mut token = 0i64;
        let _ = core.add_ProcessFailed(&handler, &mut token);
    });
}

#[cfg(not(windows))]
fn watch_process(_app: &AppHandle, _wv: &Webview) {}
