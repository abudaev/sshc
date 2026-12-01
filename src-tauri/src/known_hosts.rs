// Simple known-hosts store: "host:port" -> { type, fingerprint } (SHA256, base64 like OpenSSH).

use crate::store::{now_ms, read_json, write_json_atomic};
use base64::{engine::general_purpose::STANDARD_NO_PAD as B64, Engine};
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};
use std::path::{Path, PathBuf};

pub fn fingerprint(blob: &[u8]) -> String {
    format!("SHA256:{}", B64.encode(Sha256::digest(blob)))
}

// Host key blob begins with string(key type), e.g. "ssh-ed25519".
pub fn key_type(blob: &[u8]) -> String {
    if blob.len() < 4 {
        return "unknown".into();
    }
    let len = u32::from_be_bytes([blob[0], blob[1], blob[2], blob[3]]) as usize;
    blob.get(4..4 + len).map(|b| String::from_utf8_lossy(b).into_owned()).unwrap_or_else(|| "unknown".into())
}

pub enum Check {
    Known,
    New { fingerprint: String, typ: String },
    Changed { fingerprint: String, typ: String, old_fingerprint: String, old_type: String },
}

pub struct KnownHosts {
    file: PathBuf,
    data: Map<String, Value>,
}

impl KnownHosts {
    pub fn new(dir: &Path) -> Self {
        let file = dir.join("known_hosts.json");
        let data = match read_json(&file) {
            Some(Value::Object(m)) => m,
            _ => Map::new(),
        };
        KnownHosts { file, data }
    }

    fn save(&self) {
        let _ = write_json_atomic(&self.file, &Value::Object(self.data.clone()));
    }

    pub fn check(&self, host: &str, port: u16, blob: &[u8]) -> Check {
        let fp = fingerprint(blob);
        let typ = key_type(blob);
        match self.data.get(&format!("{host}:{port}")) {
            None => Check::New { fingerprint: fp, typ },
            Some(e) => {
                let old_fp = e.get("fingerprint").and_then(Value::as_str).unwrap_or("").to_owned();
                if old_fp == fp {
                    Check::Known
                } else {
                    let old_type = e.get("type").and_then(Value::as_str).unwrap_or("").to_owned();
                    Check::Changed { fingerprint: fp, typ, old_fingerprint: old_fp, old_type }
                }
            }
        }
    }

    pub fn trust(&mut self, host: &str, port: u16, blob: &[u8]) {
        self.data.insert(
            format!("{host}:{port}"),
            json!({ "type": key_type(blob), "fingerprint": fingerprint(blob), "addedAt": now_ms() }),
        );
        self.save();
    }

    pub fn list(&self) -> Value {
        Value::Array(
            self.data
                .iter()
                .map(|(id, v)| {
                    let mut o = v.as_object().cloned().unwrap_or_default();
                    o.insert("id".into(), Value::String(id.clone()));
                    Value::Object(o)
                })
                .collect(),
        )
    }

    pub fn remove(&mut self, id: &str) {
        self.data.remove(id);
        self.save();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn key_type_and_fingerprint() {
        let mut blob = vec![0, 0, 0, 11];
        blob.extend_from_slice(b"ssh-ed25519");
        blob.extend_from_slice(&[0, 0, 0, 1, 42]);
        assert_eq!(key_type(&blob), "ssh-ed25519");
        let fp = fingerprint(&blob);
        assert!(fp.starts_with("SHA256:") && !fp.ends_with('='));
        assert_eq!(key_type(&[1, 2]), "unknown");
    }
}
