// Bitwarden browser extension for the web modules (sites and the browser).
//
// The official Chrome build is downloaded from the bitwarden/clients GitHub releases and
// unpacked to <data>/extensions/bitwarden. A fixed public "key" is written into its manifest,
// so the extension id (and the popup URL) is known in advance. All site webviews share one
// browser profile with extensions enabled, so the vault is unlocked once for every site.

use serde_json::{json, Value};
use std::io::Read;
use std::path::{Path, PathBuf};
use tauri::{AppHandle, Emitter};

type Res<T> = Result<T, String>;

// public half of a key generated for SSHC/Workspace; the private half is not needed
const PUBLIC_KEY: &str = "MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAoGjKdWOU5roepUYmtgY02JrpdqQdn8jgL4pNhubN+zLIrhgy6avL0t/mjjVLHjczKkXdrMoLNRbOdy8RHfSv1Qia/8TyA+xCi0iBH/7T/97g31uk27yF6e5p/fz5z0Hx7dllqB10ir0miVaSz4kNJcD74topRLedGfWT7GJbPwVV0wfoHI9xva6lF7y+WHxmkuWgfigbXszlgV9lkZMfv4q7XQJVC/h2y6OPOlkcXv2pgQIVrNsAAieKx90deWBQ7nkiifIr79n2IZ8qiP4lY20R1Ftr4sQMPVi+m4PYidaS6bbsPpDJtwBgPZ4SBWjK82tokBSJD98WvvPAFSI7/wIDAQAB";
pub const EXTENSION_ID: &str = "jbopeckmdneedfnccmdlkijjcgkoabld";

pub fn extensions_dir(app: &AppHandle) -> PathBuf {
    crate::data_dir(app).join("extensions")
}

fn ext_dir(app: &AppHandle) -> PathBuf {
    extensions_dir(app).join("bitwarden")
}

fn manifest(dir: &Path) -> Option<Value> {
    serde_json::from_str(&std::fs::read_to_string(dir.join("manifest.json")).ok()?).ok()
}

// The popup page of the installed extension, e.g. chrome-extension://<id>/popup/index.html
pub fn popup_url(app: &AppHandle) -> Option<String> {
    popup_url_for(app, EXTENSION_ID)
}

// popup page for the id WebView2 actually gave the extension
pub fn popup_url_for(app: &AppHandle, id: &str) -> Option<String> {
    let m = manifest(&ext_dir(app))?;
    let page = m.get("action").and_then(|a| a.get("default_popup")).and_then(Value::as_str).unwrap_or("popup/index.html");
    let page = page.trim_start_matches('/');
    if page.contains("..") || page.contains(':') || !id.chars().all(|c| c.is_ascii_lowercase()) {
        return None;
    }
    Some(format!("chrome-extension://{id}/{page}"))
}

pub fn dir(app: &AppHandle) -> PathBuf {
    ext_dir(app)
}

type Done = std::sync::Arc<dyn Fn(Result<String, String>) + Send + Sync>;

/// Makes sure the extension is registered in the webview's profile and enabled, and reports its id.
/// wry adds extensions when a webview is created but doesn't wait for or report the result,
/// so a failed or still-running install showed up only as "blocked by Microsoft Edge".
#[cfg(windows)]
pub fn ensure_loaded(wv: &tauri::Webview, path: PathBuf, done: Done) {
    use webview2_com::Microsoft::Web::WebView2::Win32::*;
    use webview2_com::*;
    use windows_core::{Interface, BOOL, HSTRING, PWSTR};

    let d2 = done.clone();
    let r = wv.with_webview(move |pw| unsafe {
        let start = || -> windows_core::Result<()> {
            let core = pw.controller().CoreWebView2()?;
            let profile = core.cast::<ICoreWebView2_13>()?.Profile()?.cast::<ICoreWebView2Profile7>()?;
            let p2 = profile.clone();
            let f = done.clone();
            profile.GetBrowserExtensions(&ProfileGetBrowserExtensionsCompletedHandler::create(Box::new(move |hr, list| {
                let step = || -> windows_core::Result<()> {
                    hr?;
                    let mut found = None;
                    if let Some(list) = list {
                        let mut n = 0u32;
                        list.Count(&mut n)?;
                        for i in 0..n {
                            let e = list.GetValueAtIndex(i)?;
                            let mut id = PWSTR::null();
                            e.Id(&mut id)?;
                            let id = take_pwstr(id);
                            let mut name = PWSTR::null();
                            e.Name(&mut name)?;
                            let name = take_pwstr(name);
                            if id == EXTENSION_ID || name.to_lowercase().contains("bitwarden") {
                                found = Some((id, e));
                                break;
                            }
                        }
                    }
                    match found {
                        Some((id, e)) => {
                            let mut on = BOOL(0);
                            e.IsEnabled(&mut on)?;
                            if on.as_bool() {
                                f(Ok(id));
                            } else {
                                let f2 = f.clone();
                                e.Enable(true, &BrowserExtensionEnableCompletedHandler::create(Box::new(move |hr| {
                                    f2(hr.map(|_| id).map_err(|e| format!("WebView2 не включил расширение: {e}")));
                                    Ok(())
                                })))?;
                            }
                        }
                        None => {
                            let f2 = f.clone();
                            p2.AddBrowserExtension(&HSTRING::from(path.as_path()), &ProfileAddBrowserExtensionCompletedHandler::create(Box::new(move |hr, ext| {
                                let r = (|| -> windows_core::Result<String> {
                                    hr?;
                                    let ext = ext.ok_or_else(|| windows_core::Error::from_hresult(windows_core::HRESULT(0x8000_4003u32 as i32)))?;
                                    let mut id = PWSTR::null();
                                    ext.Id(&mut id)?;
                                    Ok(take_pwstr(id))
                                })();
                                f2(r.map_err(|e| format!("WebView2 не принял расширение: {e}")));
                                Ok(())
                            })))?;
                        }
                    }
                    Ok(())
                };
                if let Err(e) = step() {
                    f(Err(format!("WebView2: {e}")));
                }
                Ok(())
            })))?;
            Ok(())
        };
        if let Err(e) = start() {
            done(Err(format!("WebView2: {e}")));
        }
    });
    if let Err(e) = r {
        d2(Err(e.to_string()));
    }
}

#[cfg(not(windows))]
pub fn ensure_loaded(_wv: &tauri::Webview, _path: PathBuf, done: Done) {
    done(Ok(EXTENSION_ID.to_string()));
}

pub fn installed(app: &AppHandle) -> bool {
    manifest(&ext_dir(app)).map(|m| m.get("key").and_then(Value::as_str) == Some(PUBLIC_KEY)).unwrap_or(false)
}

#[tauri::command]
pub fn bw_status(app: AppHandle) -> Value {
    let m = manifest(&ext_dir(&app));
    json!({
        "installed": installed(&app),
        "version": m.as_ref().and_then(|m| m.get("version")).and_then(Value::as_str),
        "popup": popup_url(&app),
    })
}

fn progress(app: &AppHandle, stage: &str, pct: f64) {
    let _ = app.emit_to(tauri::EventTarget::webview("main"), "bw:progress", json!({ "stage": stage, "pct": pct }));
}

// Downloads and unpacks the latest Bitwarden release for Chrome. Returns the version.
#[tauri::command]
pub async fn bw_install(app: AppHandle) -> Res<String> {
    let r = install(&app).await;
    if let Err(e) = &r {
        crate::logs::error(&app, "bitwarden", &format!("Установка: {e}"));
    }
    r
}

async fn install(app: &AppHandle) -> Res<String> {
    let app = app.clone();
    let mut hb = reqwest::Client::builder();
    if let Some(p) = crate::vpn::proxy_for(&app, "app") {
        hb = hb.proxy(p);
    }
    let http = hb
        .user_agent("Workspace (Tauri)")
        .timeout(std::time::Duration::from_secs(300))
        .build()
        .map_err(|e| e.to_string())?;

    progress(&app, "Поиск последней версии", 0.0);
    let releases: Value = http
        .get("https://api.github.com/repos/bitwarden/clients/releases?per_page=40")
        .header("Accept", "application/vnd.github+json")
        .send()
        .await
        .map_err(|e| format!("GitHub недоступен: {e}"))?
        .error_for_status()
        .map_err(|e| format!("GitHub: {e}"))?
        .json()
        .await
        .map_err(|e| e.to_string())?;
    let (version, url) = releases
        .as_array()
        .into_iter()
        .flatten()
        .filter(|r| r.get("draft") != Some(&json!(true)) && r.get("prerelease") != Some(&json!(true)))
        .filter_map(|r| {
            let tag = r.get("tag_name")?.as_str()?;
            let version = tag.strip_prefix("browser-v")?;
            let asset = r.get("assets")?.as_array()?.iter().find(|a| {
                let n = a.get("name").and_then(Value::as_str).unwrap_or("");
                n.starts_with("bit-dist-chrome-") && n.ends_with(".zip")
            })?;
            let url = asset.get("browser_download_url")?.as_str()?;
            // only the project's own release downloads
            url.starts_with("https://github.com/bitwarden/clients/releases/download/").then(|| (version.to_string(), url.to_string()))
        })
        .next()
        .ok_or("Не найден релиз Bitwarden для Chrome")?;

    progress(&app, &format!("Загрузка Bitwarden {version}"), 0.0);
    let mut resp = http.get(&url).send().await.map_err(|e| e.to_string())?.error_for_status().map_err(|e| e.to_string())?;
    let total = resp.content_length().unwrap_or(0) as f64;
    let mut bytes: Vec<u8> = Vec::with_capacity(total as usize);
    let mut last = 0.0;
    while let Some(chunk) = resp.chunk().await.map_err(|e| e.to_string())? {
        bytes.extend_from_slice(&chunk);
        if bytes.len() > 200 * 1024 * 1024 {
            return Err("Архив слишком большой".into());
        }
        if total > 0.0 {
            let pct = bytes.len() as f64 / total;
            if pct - last > 0.02 {
                last = pct;
                progress(&app, &format!("Загрузка Bitwarden {version}"), pct);
            }
        }
    }

    progress(&app, "Распаковка", 1.0);
    let dir = ext_dir(&app);
    // unpacked outside "extensions": every folder there is loaded as an extension
    let tmp = crate::data_dir(&app).join("extensions-tmp");
    let tmp2 = tmp.clone();
    tauri::async_runtime::spawn_blocking(move || unpack(&bytes, &tmp2)).await.map_err(|e| e.to_string())??;
    // first install: the "extensions" folder doesn't exist yet (rename needs the parent)
    std::fs::create_dir_all(extensions_dir(&app)).map_err(|e| format!("Не удалось создать папку расширений: {e}"))?;
    if dir.exists() {
        std::fs::remove_dir_all(&dir).map_err(|e| format!("Не удалось заменить старую версию (закройте Bitwarden и сайты и повторите): {e}"))?;
    }
    std::fs::rename(&tmp, &dir).map_err(|e| format!("Не удалось установить расширение в {}: {e}", dir.display()))?;
    progress(&app, "Готово", 1.0);
    Ok(version)
}

fn unpack(bytes: &[u8], to: &Path) -> Res<()> {
    let _ = std::fs::remove_dir_all(to);
    std::fs::create_dir_all(to).map_err(|e| format!("{}: {e}", to.display()))?;
    let mut zip = zip::ZipArchive::new(std::io::Cursor::new(bytes)).map_err(|e| format!("Повреждённый архив: {e}"))?;
    for i in 0..zip.len() {
        let mut f = zip.by_index(i).map_err(|e| e.to_string())?;
        // enclosed_name() rejects absolute paths and "..": nothing lands outside the folder
        let Some(rel) = f.enclosed_name() else { continue };
        let out = to.join(rel);
        if f.is_dir() {
            std::fs::create_dir_all(&out).map_err(|e| format!("{}: {e}", out.display()))?;
            continue;
        }
        if let Some(p) = out.parent() {
            std::fs::create_dir_all(p).map_err(|e| format!("{}: {e}", p.display()))?;
        }
        let mut buf = Vec::with_capacity(f.size() as usize);
        f.read_to_end(&mut buf).map_err(|e| e.to_string())?;
        std::fs::write(&out, buf).map_err(|e| format!("{}: {e}", out.display()))?;
    }
    // fixed key -> fixed extension id
    let mpath = to.join("manifest.json");
    let mut m: Value = serde_json::from_str(&std::fs::read_to_string(&mpath).map_err(|_| "В архиве нет manifest.json".to_string())?).map_err(|e| e.to_string())?;
    m["key"] = json!(PUBLIC_KEY);
    std::fs::write(&mpath, serde_json::to_vec_pretty(&m).map_err(|e| e.to_string())?).map_err(|e| e.to_string())?;
    Ok(())
}

#[tauri::command]
pub fn bw_remove(app: AppHandle) -> Res<()> {
    std::fs::remove_dir_all(ext_dir(&app)).map_err(|e| e.to_string())
}
