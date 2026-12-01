// Persistent storage for saved sessions and app settings.
// Secrets (passwords, passphrases, inline private keys) are encrypted with
// DPAPI on Windows. Elsewhere they are stored as-is (the UI warns the user).

use crate::secret;
use serde_json::{json, Map, Value};
use std::fs;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

const SECRET_FIELDS: [&str; 3] = ["password", "passphrase", "keyData"];
const PLAIN_FIELDS: [&str; 13] = [
    "name", "folder", "host", "port", "username", "authType", "keyPath", "savePassword",
    "initialCommand", "color", "term", "jumpSessionId", "agent",
];

pub fn now_ms() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
}

pub fn new_id() -> String {
    uuid::Uuid::new_v4().to_string()
}

fn default_settings() -> Map<String, Value> {
    let v = json!({
        "fontFamily": "\"Geist Mono Variable\", \"Cascadia Mono\", Consolas, monospace",
        "fontSize": 14,
        "scrollback": 10000,
        "copyOnSelect": true,
        "rightClickPaste": true,
        "cursorBlink": true,
        "theme": "light",
        "terminalTheme": "dark",
        "keepAliveInterval": 30,
        "remoteLang": "en_US.UTF-8",
        "confirmCloseTab": true,
        "confirmMultilinePaste": true
    });
    match v {
        Value::Object(m) => m,
        _ => unreachable!(),
    }
}

pub fn read_json(file: &Path) -> Option<Value> {
    fs::read_to_string(file).ok().and_then(|s| serde_json::from_str(&s).ok())
}

pub fn write_json_atomic(file: &Path, data: &Value) -> std::io::Result<()> {
    if let Some(dir) = file.parent() {
        fs::create_dir_all(dir)?;
    }
    let tmp = file.with_extension("json.tmp");
    fs::write(&tmp, serde_json::to_vec_pretty(data).unwrap_or_default())?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(&tmp, fs::Permissions::from_mode(0o600));
    }
    fs::rename(&tmp, file)
}

fn encrypt_secret(value: &str) -> Value {
    if value.is_empty() {
        return Value::Null;
    }
    match secret::protect(value) {
        Some(enc) => json!({ "dpapi": enc }),
        None => json!({ "plain": value }),
    }
}

fn decrypt_secret(blob: &Value) -> Option<String> {
    let o = blob.as_object()?;
    if let Some(enc) = o.get("dpapi").and_then(Value::as_str) {
        return secret::unprotect(enc);
    }
    // "enc" blobs come from the Electron version (safeStorage) and cannot be read here.
    o.get("plain").and_then(Value::as_str).map(str::to_owned)
}

fn str_of(v: Option<&Value>) -> String {
    match v {
        Some(Value::String(s)) => s.clone(),
        Some(Value::Number(n)) => n.to_string(),
        _ => String::new(),
    }
}

pub struct Store {
    sessions_file: PathBuf,
    settings_file: PathBuf,
    pub sessions: Vec<Map<String, Value>>,
    pub settings: Map<String, Value>,
}

impl Store {
    pub fn new(dir: &Path) -> Self {
        let sessions_file = dir.join("sessions.json");
        let settings_file = dir.join("settings.json");
        let sessions = read_json(&sessions_file)
            .and_then(|v| v.get("sessions").and_then(Value::as_array).cloned())
            .unwrap_or_default()
            .into_iter()
            .filter_map(|v| match v {
                Value::Object(m) => Some(m),
                _ => None,
            })
            .collect();
        let mut settings = default_settings();
        if let Some(Value::Object(m)) = read_json(&settings_file) {
            for (k, v) in m {
                settings.insert(k, v);
            }
        }
        Store { sessions_file, settings_file, sessions, settings }
    }

    fn save_sessions(&self) {
        let _ = write_json_atomic(&self.sessions_file, &json!({ "version": 1, "sessions": self.sessions }));
    }

    // Session as seen by the UI: no secrets, only flags.
    fn public_session(s: &Map<String, Value>) -> Value {
        let mut out = s.clone();
        for f in SECRET_FIELDS {
            let has = s.get(f).map(|v| !v.is_null()).unwrap_or(false);
            out.insert(format!("has_{f}"), Value::Bool(has));
            out.remove(f);
        }
        Value::Object(out)
    }

    pub fn list_sessions(&self) -> Value {
        Value::Array(self.sessions.iter().map(Self::public_session).collect())
    }

    fn index(&self, id: &str) -> Option<usize> {
        self.sessions.iter().position(|s| s.get("id").and_then(Value::as_str) == Some(id))
    }

    // Full session with decrypted secrets, for use in the backend only.
    pub fn session_with_secrets(&self, id: &str) -> Option<Map<String, Value>> {
        let s = &self.sessions[self.index(id)?];
        let mut out = s.clone();
        for f in SECRET_FIELDS {
            let v = s.get(f).and_then(decrypt_secret).map(Value::String).unwrap_or(Value::Null);
            out.insert(f.into(), v);
        }
        Some(out)
    }

    // For secret fields: missing/null -> keep, '' -> clear, string -> set.
    pub fn upsert_session(&mut self, input: &Map<String, Value>) -> Value {
        let idx = input.get("id").and_then(Value::as_str).and_then(|id| self.index(id));
        let mut s = match idx {
            Some(i) => self.sessions[i].clone(),
            None => {
                let mut m = Map::new();
                m.insert("id".into(), Value::String(new_id()));
                m.insert("createdAt".into(), json!(now_ms()));
                m
            }
        };
        for f in PLAIN_FIELDS {
            if let Some(v) = input.get(f) {
                s.insert(f.into(), v.clone());
            }
        }
        let port = s.get("port").and_then(|v| v.as_u64().or_else(|| v.as_str().and_then(|x| x.trim().parse().ok())));
        s.insert("port".into(), json!(port.filter(|p| *p > 0).unwrap_or(22)));
        let host = str_of(s.get("host")).trim().to_owned();
        let username = str_of(s.get("username")).trim().to_owned();
        let mut name = str_of(s.get("name")).trim().to_owned();
        if name.is_empty() {
            name = if username.is_empty() { host.clone() } else { format!("{username}@{host}") };
        }
        let folder = str_of(s.get("folder")).trim().to_owned();
        let auth = str_of(s.get("authType"));
        let auth = if ["password", "key", "agent"].contains(&auth.as_str()) { auth } else { "password".into() };
        s.insert("host".into(), Value::String(host));
        s.insert("username".into(), Value::String(username));
        s.insert("name".into(), Value::String(name));
        s.insert("folder".into(), Value::String(folder));
        s.insert("authType".into(), Value::String(auth));

        for f in SECRET_FIELDS {
            if let Some(Value::String(v)) = input.get(f) {
                s.insert(f.into(), encrypt_secret(v));
            }
        }
        if s.get("savePassword") == Some(&Value::Bool(false)) {
            s.insert("password".into(), Value::Null);
        }
        s.insert("updatedAt".into(), json!(now_ms()));
        let out = Self::public_session(&s);
        match idx {
            Some(i) => self.sessions[i] = s,
            None => self.sessions.push(s),
        }
        self.save_sessions();
        out
    }

    pub fn duplicate_session(&mut self, id: &str) -> Value {
        let Some(i) = self.index(id) else { return Value::Null };
        let mut copy = self.sessions[i].clone();
        let name = format!("{} копия", str_of(copy.get("name")));
        copy.insert("id".into(), Value::String(new_id()));
        copy.insert("name".into(), Value::String(name));
        copy.insert("createdAt".into(), json!(now_ms()));
        let out = Self::public_session(&copy);
        self.sessions.push(copy);
        self.save_sessions();
        out
    }

    pub fn delete_session(&mut self, id: &str) {
        self.sessions.retain(|s| s.get("id").and_then(Value::as_str) != Some(id));
        for s in &mut self.sessions {
            if s.get("jumpSessionId").and_then(Value::as_str) == Some(id) {
                s.insert("jumpSessionId".into(), Value::Null);
            }
        }
        self.save_sessions();
    }

    pub fn rename_folder(&mut self, old: &str, new: &str) {
        for s in &mut self.sessions {
            if s.get("folder").and_then(Value::as_str).unwrap_or("") == old {
                s.insert("folder".into(), Value::String(new.into()));
            }
        }
        self.save_sessions();
    }

    // Export without secrets (safe to share).
    pub fn export_sessions(&self) -> Value {
        Value::Array(
            self.sessions
                .iter()
                .map(|s| {
                    let mut o = s.clone();
                    for f in SECRET_FIELDS {
                        o.remove(f);
                    }
                    Value::Object(o)
                })
                .collect(),
        )
    }

    pub fn import_sessions(&mut self, list: &[Value]) -> usize {
        let mut n = 0;
        for item in list {
            let Some(o) = item.as_object() else { continue };
            if !o.get("host").map(Value::is_string).unwrap_or(false) {
                continue;
            }
            let mut s = o.clone();
            s.insert("id".into(), Value::String(new_id()));
            s.insert("createdAt".into(), json!(now_ms()));
            for f in SECRET_FIELDS {
                s.remove(f);
            }
            self.sessions.push(s);
            n += 1;
        }
        self.save_sessions();
        n
    }

    pub fn get_settings(&self) -> Value {
        let mut out = self.settings.clone();
        out.insert("encryptionAvailable".into(), Value::Bool(secret::available()));
        Value::Object(out)
    }

    pub fn set_settings(&mut self, patch: &Map<String, Value>) -> Value {
        for k in default_settings().keys() {
            if let Some(v) = patch.get(k) {
                self.settings.insert(k.clone(), v.clone());
            }
        }
        let _ = write_json_atomic(&self.settings_file, &Value::Object(self.settings.clone()));
        self.get_settings()
    }
}
