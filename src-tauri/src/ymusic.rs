// Backend of the "volna" module (Yandex Music, My Wave). The module itself is sandboxed:
// it reaches these commands only through the host bridge, which allows the "ym.*" calls
// to that module alone (src/renderer/modules.js).

use crate::secret;
use crate::ymusic_api::{track_view, Api, Body, UNAUTHORIZED, WAVE};
use reqwest::Method;
use serde_json::{json, Value};
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Emitter, State};
use tauri_plugin_opener::OpenerExt;

type Res<T> = Result<T, String>;

pub struct YMusic {
    api: Api,
    token: Mutex<Option<String>>,
    uid: Mutex<Option<String>>,
    auth_gen: AtomicU64,
    device_url: Mutex<Option<String>>,
    token_file: PathBuf,
}

type S<'a> = State<'a, Arc<YMusic>>;

fn load_token(file: &PathBuf) -> Option<String> {
    let v: Value = serde_json::from_str(&std::fs::read_to_string(file).ok()?).ok()?;
    if let Some(enc) = v.get("dpapi").and_then(Value::as_str) {
        return secret::unprotect(enc);
    }
    v.get("plain").and_then(Value::as_str).map(str::to_owned)
}

fn save_token(file: &PathBuf, token: Option<&str>) {
    let Some(token) = token else {
        let _ = std::fs::remove_file(file);
        return;
    };
    let v = match secret::protect(token) {
        Some(enc) => json!({ "dpapi": enc }),
        None => json!({ "plain": token }),
    };
    let _ = crate::store::write_json_atomic(file, &v);
}

impl YMusic {
    pub fn new(data_dir: &std::path::Path, vpn: crate::vpn::SharedVpn) -> Self {
        let token_file = data_dir.join("modules").join("volna-token.json");
        YMusic {
            api: Api::new(Some(vpn)),
            token: Mutex::new(load_token(&token_file)),
            uid: Mutex::new(None),
            auth_gen: AtomicU64::new(0),
            device_url: Mutex::new(None),
            token_file,
        }
    }

    fn token(&self) -> Res<String> {
        self.token.lock().unwrap().clone().ok_or_else(|| UNAUTHORIZED.to_string())
    }

    fn set_token(&self, token: Option<String>) {
        save_token(&self.token_file, token.as_deref());
        let none = token.is_none();
        *self.token.lock().unwrap() = token;
        if none {
            *self.uid.lock().unwrap() = None;
        }
    }

    async fn call(&self, method: Method, path: &str, query: &[(&str, String)], body: Body) -> Res<Value> {
        let token = self.token()?;
        let r = self.api.call(&token, method, path, query, body).await;
        if matches!(&r, Err(e) if e == UNAUTHORIZED) {
            self.set_token(None);
        }
        r
    }

    async fn account(&self) -> Res<Value> {
        let r = self.call(Method::GET, "/account/status", &[], Body::None).await?;
        let a = r.get("account").cloned().unwrap_or(Value::Null);
        let uid = a.get("uid").map(|v| v.to_string().trim_matches('"').to_owned());
        if uid.as_deref().map(|u| u.is_empty() || u == "null").unwrap_or(true) {
            return Err(UNAUTHORIZED.into());
        }
        *self.uid.lock().unwrap() = uid.clone();
        let name = ["displayName", "fullName", "login"]
            .iter()
            .find_map(|k| a.get(*k).and_then(Value::as_str).filter(|s| !s.is_empty()))
            .unwrap_or("Пользователь");
        Ok(json!({
            "uid": uid,
            "name": name,
            "hasPlus": r.get("plus").and_then(|p| p.get("hasPlus")).and_then(Value::as_bool).unwrap_or(false),
        }))
    }
}

// ISO 8601 UTC timestamp, e.g. 2026-12-01T10:00:00.000Z
fn iso_now() -> String {
    let ms = SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as i64).unwrap_or(0);
    let (secs, milli) = (ms.div_euclid(1000), ms.rem_euclid(1000));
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
    format!("{y:04}-{m:02}-{d:02}T{:02}:{:02}:{:02}.{milli:03}Z", sod / 3600, sod % 3600 / 60, sod % 60)
}

// ----- auth -----

#[tauri::command]
pub async fn ym_auth_state(ym: S<'_>) -> Res<Value> {
    if ym.token.lock().unwrap().is_none() {
        return Ok(Value::Null);
    }
    match ym.account().await {
        Ok(a) => Ok(a),
        Err(e) if e == UNAUTHORIZED => {
            ym.set_token(None);
            Ok(Value::Null)
        }
        Err(e) => Err(e),
    }
}

#[tauri::command]
pub async fn ym_auth_start(app: AppHandle, ym: S<'_>) -> Res<Value> {
    let code = ym.api.device_code().await?;
    let gen = ym.auth_gen.fetch_add(1, Ordering::SeqCst) + 1;
    let device_code = code.get("device_code").and_then(Value::as_str).unwrap_or("").to_owned();
    let interval = code.get("interval").and_then(Value::as_u64).unwrap_or(5).max(1);
    let expires = code.get("expires_in").and_then(Value::as_u64).unwrap_or(300);
    let url = code
        .get("verification_url")
        .and_then(Value::as_str)
        .filter(|u| u.starts_with("https://"))
        .unwrap_or("https://ya.ru/device")
        .to_owned();
    *ym.device_url.lock().unwrap() = Some(url.clone());
    let _ = app.opener().open_url(url.clone(), None::<&str>);

    let st = ym.inner().clone();
    tauri::async_runtime::spawn(async move {
        let deadline = std::time::Instant::now() + Duration::from_secs(expires);
        loop {
            tokio::time::sleep(Duration::from_secs(interval)).await;
            if st.auth_gen.load(Ordering::SeqCst) != gen {
                return;
            }
            if std::time::Instant::now() > deadline {
                let _ = app.emit("ym:auth-error", "Код устарел, начните вход заново");
                return;
            }
            match st.api.poll_token(&device_code).await {
                Ok(None) => continue,
                Ok(Some(token)) => {
                    st.set_token(Some(token));
                    match st.account().await {
                        Ok(a) => {
                            let _ = app.emit("ym:auth-done", a);
                        }
                        Err(e) => {
                            st.set_token(None);
                            let msg = if e == UNAUTHORIZED { "Аккаунт не подходит для Яндекс Музыки".to_string() } else { e };
                            let _ = app.emit("ym:auth-error", msg);
                        }
                    }
                    return;
                }
                Err(e) => {
                    let _ = app.emit("ym:auth-error", e);
                    return;
                }
            }
        }
    });
    Ok(json!({ "userCode": code.get("user_code"), "verificationUrl": url, "expiresIn": expires }))
}

// Opens the confirmation page of the sign-in in progress (the module cannot open arbitrary URLs).
#[tauri::command]
pub fn ym_open_device_page(app: AppHandle, ym: S) {
    if let Some(url) = ym.device_url.lock().unwrap().clone() {
        let _ = app.opener().open_url(url, None::<&str>);
    }
}

#[tauri::command]
pub fn ym_auth_cancel(ym: S) {
    ym.auth_gen.fetch_add(1, Ordering::SeqCst);
}

#[tauri::command]
pub fn ym_logout(ym: S) {
    ym.auth_gen.fetch_add(1, Ordering::SeqCst);
    ym.set_token(None);
}

// ----- My Wave -----

#[tauri::command]
pub async fn ym_wave_tracks(ym: S<'_>, queue: Option<String>) -> Res<Value> {
    let q = match queue.filter(|q| !q.is_empty()) {
        Some(q) => vec![("queue", q)],
        None => vec![("settings2", "true".to_string())],
    };
    let r = ym.call(Method::GET, &format!("/rotor/station/{WAVE}/tracks"), &q, Body::None).await?;
    let tracks: Vec<Value> = r
        .get("sequence")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter(|s| s.get("type").and_then(Value::as_str).unwrap_or("track") == "track")
        .filter_map(|s| {
            let mut v = track_view(s.get("track")?)?;
            v["liked"] = json!(s.get("liked").and_then(Value::as_bool).unwrap_or(false));
            Some(v)
        })
        .filter(|t| t["available"] != json!(false))
        .collect();
    Ok(json!({ "batchId": r.get("batchId"), "tracks": tracks }))
}

#[tauri::command]
pub async fn ym_wave_feedback(ym: S<'_>, kind: String, track_id: Option<String>, batch_id: Option<String>, played: Option<f64>) -> Res<()> {
    if !["radioStarted", "trackStarted", "trackFinished", "skip"].contains(&kind.as_str()) {
        return Err("Неизвестный тип события".into());
    }
    let mut body = json!({ "type": kind, "timestamp": iso_now() });
    if kind == "radioStarted" {
        body["from"] = json!("desktop_win-home-wave-default");
    }
    if let Some(t) = track_id {
        if !valid_track_id(&t) {
            return Err("Неверный идентификатор трека".into());
        }
        body["trackId"] = json!(t);
    }
    if let Some(p) = played.filter(|p| *p > 0.0) {
        body["totalPlayedSeconds"] = json!((p * 10.0).round() / 10.0);
    }
    let q: Vec<(&str, String)> = batch_id.filter(|b| !b.is_empty()).map(|b| vec![("batch-id", b)]).unwrap_or_default();
    ym.call(Method::POST, &format!("/rotor/station/{WAVE}/feedback"), &q, Body::Json(body)).await.map(|_| ())
}

fn valid_track_id(id: &str) -> bool {
    !id.is_empty() && id.len() < 64 && id.chars().all(|c| c.is_ascii_digit() || c == ':')
}

#[tauri::command]
pub async fn ym_track_url(ym: S<'_>, track_id: String) -> Res<String> {
    if !valid_track_id(&track_id) {
        return Err("Неверный идентификатор трека".into());
    }
    let token = ym.token()?;
    let r = ym.api.track_url(&token, &track_id).await;
    if matches!(&r, Err(e) if e == UNAUTHORIZED) {
        ym.set_token(None);
    }
    r
}

// action: like | unlike | dislike | undislike
#[tauri::command]
pub async fn ym_track_rate(ym: S<'_>, track_id: String, action: String) -> Res<()> {
    let uid = ym.uid.lock().unwrap().clone().ok_or_else(|| UNAUTHORIZED.to_string())?;
    let path = match action.as_str() {
        "like" => "likes/tracks/add-multiple",
        "unlike" => "likes/tracks/remove",
        "dislike" => "dislikes/tracks/add-multiple",
        "undislike" => "dislikes/tracks/remove",
        _ => return Err("Неизвестное действие".into()),
    };
    // track ids are digits with an optional ":album"; anything else is refused
    if !valid_track_id(&track_id) {
        return Err("Неверный идентификатор трека".into());
    }
    ym.call(Method::POST, &format!("/users/{uid}/{path}"), &[], Body::Form(vec![("track-ids", track_id)])).await.map(|_| ())
}
