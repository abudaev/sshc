// Yandex Music for the "volna" module: OAuth device flow, account, My Wave (rotor), track links, likes.
// Endpoints follow the open-source yandex-music-api library (MarshalX/yandex-music-api).

use md5::{Digest, Md5};
use reqwest::{Method, StatusCode};
use serde_json::{json, Value};

const API: &str = "https://api.music.yandex.net";
const OAUTH: &str = "https://oauth.yandex.ru";
// Public OAuth credentials of the official Android app (as used by yandex-music-api)
const CLIENT_ID: &str = "23cabbbdc6cd418abb4b39c32c41195d";
const CLIENT_SECRET: &str = "53bc75238f0c4d08a118e51fe9203300";
const MUSIC_CLIENT: &str = "YandexMusicAndroid/24023621";
const SIGN_SALT: &str = "XGRlBW9FXlekgbPrRHuSiA";
pub const WAVE: &str = "user:onyourwave";

pub const UNAUTHORIZED: &str = "UNAUTHORIZED";

pub enum Body {
    None,
    Json(Value),
    Form(Vec<(&'static str, String)>),
}

pub struct Api {
    direct: reqwest::Client,
    vpn: Option<crate::vpn::SharedVpn>,
}

fn net_err(e: reqwest::Error) -> String {
    if e.is_timeout() {
        "Сервер не ответил вовремя".into()
    } else if e.is_connect() {
        "Нет соединения с сервером".into()
    } else {
        e.to_string()
    }
}

impl Api {
    // Volna's requests go through the VPN when it is on for "volna" (or the whole app)
    fn http(&self) -> reqwest::Client {
        match &self.vpn {
            Some(v) if v.active_port("volna").is_some() => v.http_client("volna"),
            _ => self.direct.clone(),
        }
    }

    pub fn new(vpn: Option<crate::vpn::SharedVpn>) -> Self {
        let http = reqwest::Client::builder()
            .user_agent("Workspace-Volna/0.1")
            .timeout(std::time::Duration::from_secs(15))
            .build()
            .expect("http client");
        Api { direct: http, vpn }
    }

    // Calls the music API and returns the "result" field.
    pub async fn call(&self, token: &str, method: Method, path: &str, query: &[(&str, String)], body: Body) -> Result<Value, String> {
        let mut req = self
            .http()
            .request(method, format!("{API}{path}"))
            .query(query)
            .header("X-Yandex-Music-Client", MUSIC_CLIENT)
            .header("Accept-Language", "ru")
            .header("Authorization", format!("OAuth {token}"));
        req = match body {
            Body::None => req,
            Body::Json(v) => req.json(&v),
            Body::Form(f) => req.form(&f),
        };
        let resp = req.send().await.map_err(net_err)?;
        let status = resp.status();
        if status == StatusCode::UNAUTHORIZED || status == StatusCode::FORBIDDEN {
            return Err(UNAUTHORIZED.into());
        }
        let v: Value = resp.json().await.map_err(|e| format!("Неожиданный ответ сервера ({status}): {e}"))?;
        if let Some(err) = v.get("error") {
            let msg = err.get("message").and_then(Value::as_str).or_else(|| err.as_str()).unwrap_or("ошибка");
            return Err(format!("Яндекс Музыка: {msg}"));
        }
        if !status.is_success() {
            return Err(format!("Яндекс Музыка: HTTP {status}"));
        }
        Ok(v.get("result").cloned().unwrap_or(Value::Null))
    }

    // ----- OAuth device flow -----

    pub async fn device_code(&self) -> Result<Value, String> {
        let device_id: String = {
            use rand::Rng;
            let mut r = rand::thread_rng();
            (0..10).map(|_| r.sample(rand::distributions::Alphanumeric) as char).collect()
        };
        let resp = self
            .http()
            .post(format!("{OAUTH}/device/code"))
            .form(&[("client_id", CLIENT_ID), ("device_id", &device_id), ("device_name", "Volna")])
            .send()
            .await
            .map_err(net_err)?;
        let v: Value = resp.json().await.map_err(|e| e.to_string())?;
        if v.get("device_code").is_none() {
            let msg = v.get("error_description").or_else(|| v.get("error")).and_then(Value::as_str).unwrap_or("не удалось получить код");
            return Err(format!("Яндекс ID: {msg}"));
        }
        Ok(v)
    }

    // Ok(Some(token)) when confirmed, Ok(None) while pending.
    pub async fn poll_token(&self, device_code: &str) -> Result<Option<String>, String> {
        let resp = self
            .http()
            .post(format!("{OAUTH}/token"))
            .form(&[("grant_type", "device_code"), ("code", device_code), ("client_id", CLIENT_ID), ("client_secret", CLIENT_SECRET)])
            .send()
            .await
            .map_err(net_err)?;
        let v: Value = resp.json().await.map_err(|e| e.to_string())?;
        if let Some(t) = v.get("access_token").and_then(Value::as_str) {
            return Ok(Some(t.to_owned()));
        }
        match v.get("error").and_then(Value::as_str) {
            Some("authorization_pending") | Some("slow_down") => Ok(None),
            Some("expired_token") => Err("Код устарел, начните вход заново".into()),
            Some("access_denied") => Err("Вход отклонён".into()),
            _ => Err(format!(
                "Яндекс ID: {}",
                v.get("error_description").or_else(|| v.get("error")).and_then(Value::as_str).unwrap_or("ошибка входа")
            )),
        }
    }

    // ----- tracks -----

    // Direct mp3 link (valid for about a minute): download-info -> XML -> signed URL.
    pub async fn track_url(&self, token: &str, track_id: &str) -> Result<String, String> {
        let infos = self.call(token, Method::GET, &format!("/tracks/{track_id}/download-info"), &[], Body::None).await?;
        let best = infos
            .as_array()
            .into_iter()
            .flatten()
            .filter(|i| i.get("codec").and_then(Value::as_str) == Some("mp3"))
            .max_by_key(|i| i.get("bitrateInKbps").and_then(Value::as_u64).unwrap_or(0))
            .ok_or("Трек недоступен для прослушивания")?;
        let info_url = best.get("downloadInfoUrl").and_then(Value::as_str).ok_or("Нет ссылки на трек")?;
        let xml = self
            .http()
            .get(info_url)
            .header("Authorization", format!("OAuth {token}"))
            .send()
            .await
            .map_err(net_err)?
            .text()
            .await
            .map_err(net_err)?;
        let tag = |name: &str| -> Result<String, String> {
            let open = format!("<{name}>");
            let close = format!("</{name}>");
            let a = xml.find(&open).ok_or("Неверный ответ download-info")? + open.len();
            let b = xml[a..].find(&close).ok_or("Неверный ответ download-info")? + a;
            Ok(xml[a..b].to_owned())
        };
        let (host, path, ts, s) = (tag("host")?, tag("path")?, tag("ts")?, tag("s")?);
        let sign = format!("{:x}", Md5::digest(format!("{SIGN_SALT}{}{s}", &path[1.min(path.len())..]).as_bytes()));
        Ok(format!("https://{host}/get-mp3/{sign}/{ts}{path}"))
    }
}

// Compact track for the UI.
pub fn track_view(t: &Value) -> Option<Value> {
    let id = match t.get("id")? {
        Value::String(s) => s.clone(),
        Value::Number(n) => n.to_string(),
        _ => return None,
    };
    let album = t.get("albums").and_then(Value::as_array).and_then(|a| a.first());
    let album_id = album.and_then(|a| a.get("id")).map(|v| match v {
        Value::String(s) => s.clone(),
        other => other.to_string(),
    });
    let mut title = t.get("title").and_then(Value::as_str).unwrap_or("").to_owned();
    if let Some(v) = t.get("version").and_then(Value::as_str).filter(|v| !v.is_empty()) {
        title = format!("{title} ({v})");
    }
    let artists: Vec<String> = t
        .get("artists")
        .and_then(Value::as_array)
        .map(|a| a.iter().filter_map(|x| x.get("name").and_then(Value::as_str).map(str::to_owned)).collect())
        .unwrap_or_default();
    let cover = t.get("coverUri").or_else(|| t.get("ogImage")).and_then(Value::as_str).map(|u| format!("https://{}", u.replace("%%", "400x400")));
    Some(json!({
        "id": id,
        "albumId": album_id,
        "title": title,
        "artists": artists,
        "album": album.and_then(|a| a.get("title")).and_then(Value::as_str),
        "cover": cover,
        "durationMs": t.get("durationMs").and_then(Value::as_u64).unwrap_or(0),
        "available": t.get("available").and_then(Value::as_bool).unwrap_or(true),
        "explicit": t.get("contentWarning").and_then(Value::as_str) == Some("explicit") || t.get("explicit").and_then(Value::as_bool).unwrap_or(false),
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn view_of_track() {
        let t = json!({"id": "123", "title": "Song", "version": "Remix", "artists": [{"name": "A"}, {"name": "B"}],
            "albums": [{"id": 77, "title": "Alb"}], "coverUri": "avatars.yandex.net/get-music-content/x/%%", "durationMs": 1000});
        let v = track_view(&t).unwrap();
        assert_eq!(v["title"], "Song (Remix)");
        assert_eq!(v["albumId"], "77");
        assert_eq!(v["cover"], "https://avatars.yandex.net/get-music-content/x/400x400");
        assert_eq!(v["artists"], json!(["A", "B"]));
    }
}
