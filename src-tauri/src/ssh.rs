// Manages SSH connections: one connection (plus optional jump host) per tab.

use crate::ui::{emit, prompt};
use crate::AppState;
use russh::client::{self, Handle, KeyboardInteractiveAuthResponse};
use russh::keys::{self, HashAlg, PrivateKey, PrivateKeyWithHashAlg, PublicKeyOrCertificate};
use russh::{ChannelMsg, Disconnect};
use russh_sftp::client::SftpSession;
use serde_json::{json, Map, Value};
use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tauri::AppHandle;
use tokio::sync::mpsc;

const MAX_AUTH_ATTEMPTS: u32 = 3;

pub type Res<T> = Result<T, String>;

// ---------- errors ----------

pub fn describe_io(e: &std::io::Error, host: &str) -> String {
    use std::io::ErrorKind::*;
    match e.kind() {
        ConnectionRefused => return "Соединение отклонено (порт закрыт?)".into(),
        TimedOut => return "Превышено время ожидания соединения".into(),
        HostUnreachable | NetworkUnreachable => return "Хост недоступен".into(),
        ConnectionReset | ConnectionAborted => return "Соединение сброшено удалённой стороной".into(),
        _ => {}
    }
    let msg = e.to_string();
    let low = msg.to_lowercase();
    if low.contains("lookup") || low.contains("no such host") || low.contains("name or service not known") || e.raw_os_error() == Some(11001) {
        return format!("Хост не найден ({host})");
    }
    msg
}

pub fn describe(e: &russh::Error, host: &str) -> String {
    match e {
        russh::Error::IO(io) => describe_io(io, host),
        russh::Error::ConnectionTimeout | russh::Error::KeepaliveTimeout => "Превышено время ожидания ответа сервера".into(),
        russh::Error::UnknownKey => "Ключ хоста не принят".into(),
        russh::Error::Disconnect | russh::Error::HUP => "Соединение закрыто".into(),
        other => other.to_string(),
    }
}

// ---------- utf-8 stream decoder (keeps incomplete multibyte tails) ----------

#[derive(Default)]
struct Utf8Decoder {
    pending: Vec<u8>,
}

impl Utf8Decoder {
    fn decode(&mut self, data: &[u8]) -> String {
        self.pending.extend_from_slice(data);
        let buf = std::mem::take(&mut self.pending);
        let mut out = String::with_capacity(buf.len());
        let mut rest = &buf[..];
        loop {
            match std::str::from_utf8(rest) {
                Ok(s) => {
                    out.push_str(s);
                    break;
                }
                Err(e) => {
                    let (ok, bad) = rest.split_at(e.valid_up_to());
                    out.push_str(std::str::from_utf8(ok).unwrap_or(""));
                    match e.error_len() {
                        Some(n) => {
                            out.push('\u{FFFD}');
                            rest = &bad[n..];
                        }
                        None => {
                            self.pending = bad.to_vec();
                            break;
                        }
                    }
                }
            }
        }
        out
    }
}

// ---------- connection config ----------

#[derive(Clone, Default)]
struct Cfg {
    id: Option<String>,
    host: String,
    port: u16,
    username: String,
    auth_type: String,
    password: Option<String>,
    key_path: Option<String>,
    key_data: Option<String>,
    passphrase: Option<String>,
    agent: Option<String>,
    term: Option<String>,
    initial_command: Option<String>,
    jump_session_id: Option<String>,
}

fn opt_str(m: &Map<String, Value>, k: &str) -> Option<String> {
    match m.get(k) {
        Some(Value::String(s)) if !s.is_empty() => Some(s.clone()),
        _ => None,
    }
}

fn port_of(m: &Map<String, Value>) -> u16 {
    m.get("port")
        .and_then(|v| v.as_u64().or_else(|| v.as_str().and_then(|s| s.trim().parse().ok())))
        .filter(|p| *p > 0 && *p < 65536)
        .unwrap_or(22) as u16
}

impl Cfg {
    fn from_map(m: &Map<String, Value>) -> Cfg {
        Cfg {
            id: opt_str(m, "id"),
            host: opt_str(m, "host").unwrap_or_default(),
            port: port_of(m),
            username: opt_str(m, "username").unwrap_or_default(),
            auth_type: opt_str(m, "authType").unwrap_or_else(|| "password".into()),
            password: opt_str(m, "password"),
            key_path: opt_str(m, "keyPath"),
            key_data: opt_str(m, "keyData"),
            passphrase: opt_str(m, "passphrase"),
            agent: opt_str(m, "agent"),
            term: opt_str(m, "term"),
            initial_command: opt_str(m, "initialCommand"),
            jump_session_id: opt_str(m, "jumpSessionId"),
        }
    }
}

fn resolve_config(state: &AppState, target: &Value) -> Res<Cfg> {
    if let Some(id) = target.get("sessionId").and_then(Value::as_str) {
        let s = state.store.lock().unwrap().session_with_secrets(id).ok_or("Сессия не найдена")?;
        return Ok(Cfg::from_map(&s));
    }
    let q = target.get("quick").and_then(Value::as_object).cloned().unwrap_or_default();
    let mut c = Cfg::from_map(&q);
    c.id = None;
    c.key_data = None;
    c.passphrase = None;
    c.jump_session_id = None;
    c.initial_command = None;
    Ok(c)
}

// ---------- russh handler ----------

struct Client {
    app: AppHandle,
    state: Arc<AppState>,
    tab_id: String,
    host: String,
    port: u16,
}

impl client::Handler for Client {
    type Error = russh::Error;

    async fn auth_banner(&mut self, banner: &str, _session: &mut client::Session) -> Result<(), Self::Error> {
        emit(&self.app, "ssh:data", json!([self.tab_id, banner.replace("\r\n", "\n").replace('\n', "\r\n")]));
        Ok(())
    }

    async fn check_server_key(&mut self, key: &PublicKeyOrCertificate) -> Result<bool, Self::Error> {
        let blob = match key {
            PublicKeyOrCertificate::PublicKey { key, .. } => key.to_bytes(),
            PublicKeyOrCertificate::Certificate(c) => keys::PublicKey::from(c.public_key().clone()).to_bytes(),
        }
        .map_err(|_| russh::Error::UnknownKey)?;
        Ok(verify_host(&self.app, &self.state, &self.host, self.port, &blob).await)
    }
}

async fn verify_host(app: &AppHandle, state: &AppState, host: &str, port: u16, blob: &[u8]) -> bool {
    use crate::known_hosts::Check;
    let check = state.known.lock().unwrap().check(host, port, blob);
    let spec = match check {
        Check::Known => return true,
        Check::New { fingerprint, typ } => json!({
            "title": "Новый хост",
            "message": format!("Подключение к {host}:{port} впервые. Сверьте отпечаток ключа с администратором сервера"),
            "code": format!("{typ}\n{fingerprint}"),
            "fields": [],
            "okLabel": "Доверять и подключиться",
        }),
        Check::Changed { fingerprint, typ, old_fingerprint, old_type } => json!({
            "title": "Ключ хоста изменился",
            "danger": true,
            "message": format!("Ключ {host}:{port} не совпадает с сохранённым. Это бывает после переустановки сервера, но может означать перехват соединения"),
            "code": format!("Было   {old_type} {old_fingerprint}\nСейчас {typ} {fingerprint}"),
            "fields": [],
            "okLabel": "Заменить ключ и подключиться",
        }),
    };
    if prompt(app, state, spec).await.is_none() {
        return false;
    }
    state.known.lock().unwrap().trust(host, port, blob);
    true
}

// ---------- per-tab state ----------

enum Cmd {
    Data(Vec<u8>),
    Resize(u32, u32),
}

pub struct Conn {
    handle: Handle<Client>,
    _jump: Option<Handle<Client>>,
    tx: mpsc::UnboundedSender<Cmd>,
    sftp: tokio::sync::Mutex<Option<Arc<SftpSession>>>,
}

struct TabEntry {
    gen: u64,
    abort: Option<tokio::task::AbortHandle>,
    conn: Option<Arc<Conn>>,
}

#[derive(Default)]
pub struct Tabs {
    map: Mutex<HashMap<String, TabEntry>>,
    seq: AtomicU64,
}

fn status(app: &AppHandle, tab_id: &str, level: &str, message: &str) {
    if level == "error" {
        crate::logs::error(app, "ssh", message);
    }
    emit(app, "ssh:status", json!([tab_id, { "level": level, "message": message }]));
}

fn close_conn(conn: Arc<Conn>) {
    tauri::async_runtime::spawn(async move {
        let _ = conn.handle.disconnect(Disconnect::ByApplication, "", "en").await;
        if let Some(j) = &conn._jump {
            let _ = j.disconnect(Disconnect::ByApplication, "", "en").await;
        }
    });
}

impl Tabs {
    pub fn connect(&self, app: AppHandle, state: Arc<AppState>, tab_id: String, target: Value, size: Value) {
        self.disconnect(&tab_id);
        let gen = self.seq.fetch_add(1, Ordering::SeqCst) + 1;
        let mut map = self.map.lock().unwrap();
        let tid = tab_id.clone();
        let task = tauri::async_runtime::spawn(async move {
            run(app, state, tid, gen, target, size).await;
        });
        map.insert(tab_id, TabEntry { gen, abort: Some(task.inner().abort_handle()), conn: None });
    }

    pub fn disconnect(&self, tab_id: &str) {
        let entry = self.map.lock().unwrap().remove(tab_id);
        if let Some(e) = entry {
            if let Some(a) = e.abort {
                a.abort();
            }
            if let Some(c) = e.conn {
                close_conn(c);
            }
        }
    }

    pub fn disconnect_all(&self) {
        let ids: Vec<String> = self.map.lock().unwrap().keys().cloned().collect();
        for id in ids {
            self.disconnect(&id);
        }
    }

    // Removes the tab if it still belongs to this connection attempt; returns true if it did.
    fn finish(&self, tab_id: &str, gen: u64) -> bool {
        let mut map = self.map.lock().unwrap();
        if map.get(tab_id).map(|e| e.gen == gen).unwrap_or(false) {
            let e = map.remove(tab_id).unwrap();
            drop(map);
            if let Some(c) = e.conn {
                close_conn(c);
            }
            true
        } else {
            false
        }
    }

    pub fn conn(&self, tab_id: &str) -> Res<Arc<Conn>> {
        self.map
            .lock()
            .unwrap()
            .get(tab_id)
            .and_then(|e| e.conn.clone())
            .ok_or_else(|| "Нет активного подключения".to_string())
    }

    pub fn write(&self, tab_id: &str, data: String) {
        if let Ok(c) = self.conn(tab_id) {
            let _ = c.tx.send(Cmd::Data(data.into_bytes()));
        }
    }

    pub fn resize(&self, tab_id: &str, cols: u32, rows: u32) {
        if cols == 0 || rows == 0 {
            return;
        }
        if let Ok(c) = self.conn(tab_id) {
            let _ = c.tx.send(Cmd::Resize(cols, rows));
        }
    }
}

async fn run(app: AppHandle, state: Arc<AppState>, tab_id: String, gen: u64, target: Value, size: Value) {
    if let Err(msg) = session(&app, &state, &tab_id, gen, &target, &size).await {
        if state.ssh.finish(&tab_id, gen) {
            status(&app, &tab_id, "error", &msg);
            emit(&app, "ssh:closed", json!([tab_id]));
        }
    }
}

async fn session(app: &AppHandle, state: &Arc<AppState>, tab_id: &str, gen: u64, target: &Value, size: &Value) -> Res<()> {
    let mut cfg = resolve_config(state, target)?;
    let mut jump = None;
    let mut sock = None;
    if let Some(jid) = cfg.jump_session_id.clone() {
        let jm = state.store.lock().unwrap().session_with_secrets(&jid).ok_or("Промежуточный хост (jump host) не найден")?;
        let mut jcfg = Cfg::from_map(&jm);
        if jcfg.jump_session_id.is_some() {
            status(app, tab_id, "warn", "Цепочки jump-хостов глубже одного уровня не поддерживаются, используется только первый");
        }
        status(app, tab_id, "info", &format!("Подключение к промежуточному хосту {}:{}...", jcfg.host, jcfg.port));
        let jh = open_client(app, state, tab_id, &mut jcfg, None).await?;
        status(app, tab_id, "info", &format!("Туннель к {}:{} через {}...", cfg.host, cfg.port, jcfg.host));
        let ch = jh
            .channel_open_direct_tcpip(cfg.host.clone(), cfg.port as u32, "127.0.0.1", 0)
            .await
            .map_err(|e| describe(&e, &cfg.host))?;
        sock = Some(ch.into_stream());
        jump = Some(jh);
    }
    status(app, tab_id, "info", &format!("Подключение к {}:{}...", cfg.host, cfg.port));
    let handle = open_client(app, state, tab_id, &mut cfg, sock).await?;

    let err = |e: russh::Error| describe(&e, &cfg.host);
    let channel = handle.channel_open_session().await.map_err(err)?;
    let cols = size.get("cols").and_then(Value::as_u64).unwrap_or(80) as u32;
    let rows = size.get("rows").and_then(Value::as_u64).unwrap_or(24) as u32;
    let term = cfg.term.clone().unwrap_or_else(|| "xterm-256color".into());
    channel.request_pty(false, &term, cols, rows, 0, 0, &[]).await.map_err(err)?;
    // Like OpenSSH "SendEnv LANG": servers with "AcceptEnv LANG LC_*" then use a UTF-8 locale.
    let lang = state.store.lock().unwrap().settings.get("remoteLang").and_then(Value::as_str).unwrap_or("").to_owned();
    if !lang.is_empty() {
        let _ = channel.set_env(false, "LANG", lang).await;
    }
    channel.request_shell(true).await.map_err(err)?;

    let (mut reader, writer) = channel.split();
    let (tx, mut rx) = mpsc::unbounded_channel::<Cmd>();
    let conn = Arc::new(Conn { handle, _jump: jump, tx, sftp: tokio::sync::Mutex::new(None) });
    {
        let mut map = state.ssh.map.lock().unwrap();
        match map.get_mut(tab_id) {
            Some(e) if e.gen == gen => e.conn = Some(conn.clone()),
            _ => {
                drop(map);
                close_conn(conn);
                return Ok(());
            }
        }
    }
    let host = cfg.host.clone();
    emit(app, "ssh:ready", json!([tab_id, { "host": host, "port": cfg.port, "username": cfg.username }]));

    tauri::async_runtime::spawn(async move {
        while let Some(cmd) = rx.recv().await {
            let r = match cmd {
                Cmd::Data(d) => writer.data(&d[..]).await,
                Cmd::Resize(c, r) => writer.window_change(c, r, 0, 0).await,
            };
            if r.is_err() {
                break;
            }
        }
    });
    if let Some(cmd) = &cfg.initial_command {
        let text = cmd.replace("\r\n", "\n").replace('\n', "\r") + "\r";
        let _ = conn.tx.send(Cmd::Data(text.into_bytes()));
    }
    drop(conn);

    let mut dec = Utf8Decoder::default();
    while let Some(msg) = reader.wait().await {
        match msg {
            ChannelMsg::Data { data } => {
                let s = dec.decode(&data);
                if !s.is_empty() {
                    emit(app, "ssh:data", json!([tab_id, s]));
                }
            }
            ChannelMsg::ExtendedData { data, .. } => {
                emit(app, "ssh:data", json!([tab_id, String::from_utf8_lossy(&data)]));
            }
            ChannelMsg::Close => break,
            _ => {}
        }
    }
    if state.ssh.finish(tab_id, gen) {
        status(app, tab_id, "info", "Сессия завершена");
        emit(app, "ssh:closed", json!([tab_id]));
    }
    Ok(())
}

// ---------- authentication ----------

fn load_key(cfg: &Cfg, passphrase: Option<&str>) -> Res<Result<PrivateKey, bool>> {
    let text = if let Some(d) = &cfg.key_data {
        d.clone()
    } else if let Some(p) = &cfg.key_path {
        std::fs::read_to_string(p).map_err(|e| format!("Не удалось прочитать ключ {p}: {e}"))?
    } else {
        return Err("Не указан закрытый ключ".into());
    };
    match keys::decode_secret_key(&text, passphrase) {
        Ok(k) => Ok(Ok(k)),
        Err(e) => {
            let msg = e.to_string().to_lowercase();
            let needs_pass = matches!(e, keys::Error::KeyIsEncrypted)
                || msg.contains("passphrase")
                || msg.contains("encrypt")
                || msg.contains("decrypt")
                || msg.contains("crypto")
                || msg.contains("mac");
            if needs_pass {
                Ok(Err(passphrase.is_some()))
            } else {
                Err(format!("Неподдерживаемый формат ключа: {e}"))
            }
        }
    }
}

async fn open_client(
    app: &AppHandle,
    state: &Arc<AppState>,
    tab_id: &str,
    cfg: &mut Cfg,
    sock: Option<russh::ChannelStream<client::Msg>>,
) -> Res<Handle<Client>> {
    if cfg.username.is_empty() {
        let r = prompt(
            app,
            state,
            json!({ "title": "Логин", "message": format!("Подключение к {}", cfg.host), "fields": [{ "name": "username", "label": "Логин", "type": "text" }] }),
        )
        .await;
        let u = r.as_ref().and_then(|r| r.get("username")).and_then(Value::as_str).unwrap_or("").trim().to_owned();
        if u.is_empty() {
            return Err("Отменено пользователем".into());
        }
        cfg.username = u;
    }
    let label = format!("{}@{}", cfg.username, cfg.host);

    // Load the private key (asking for the passphrase if needed) before connecting
    let mut private_key = None;
    if cfg.auth_type == "key" {
        let mut pass = cfg.passphrase.clone();
        let mut i = 0;
        loop {
            match load_key(cfg, pass.as_deref())? {
                Ok(k) => break private_key = Some(k),
                Err(_) => {
                    if i >= MAX_AUTH_ATTEMPTS {
                        return Err("Неверная парольная фраза ключа".into());
                    }
                    let name = cfg
                        .key_path
                        .as_ref()
                        .and_then(|p| std::path::Path::new(p).file_name())
                        .map(|n| format!("{} ", n.to_string_lossy()))
                        .unwrap_or_default();
                    let msg = if i == 0 { format!("Ключ {name}зашифрован") } else { "Парольная фраза не подошла".into() };
                    let r = prompt(
                        app,
                        state,
                        json!({
                            "title": "Парольная фраза ключа",
                            "message": msg,
                            "fields": [{ "name": "passphrase", "label": "Парольная фраза", "type": "password" }],
                            "remember": if cfg.id.is_some() { json!("Сохранить парольную фразу") } else { Value::Null },
                        }),
                    )
                    .await
                    .ok_or("Отменено пользователем")?;
                    let p = r.get("passphrase").and_then(Value::as_str).unwrap_or("").to_owned();
                    if r.get("remember").and_then(Value::as_bool).unwrap_or(false) {
                        if let Some(id) = &cfg.id {
                            let mut m = Map::new();
                            m.insert("id".into(), json!(id));
                            m.insert("passphrase".into(), json!(p));
                            state.store.lock().unwrap().upsert_session(&m);
                        }
                    }
                    pass = Some(p);
                    i += 1;
                }
            }
        }
    }

    // Connect
    let keepalive = state.store.lock().unwrap().settings.get("keepAliveInterval").and_then(Value::as_u64).unwrap_or(0);
    let config = Arc::new(client::Config {
        keepalive_interval: (keepalive > 0).then(|| Duration::from_secs(keepalive)),
        keepalive_max: 3,
        inactivity_timeout: None,
        ..Default::default()
    });
    let handler = Client { app: app.clone(), state: state.clone(), tab_id: tab_id.to_owned(), host: cfg.host.clone(), port: cfg.port };
    let host = cfg.host.clone();
    let mut h = match sock {
        Some(s) => client::connect_stream(config, s, handler).await.map_err(|e| describe(&e, &host))?,
        None => {
            let tcp = tokio::time::timeout(Duration::from_secs(20), crate::vpn::tcp_connect(&app, host.as_str(), cfg.port))
                .await
                .map_err(|_| "Превышено время ожидания соединения".to_string())?
                .map_err(|e| describe_io(&e, &host))?;
            let _ = tcp.set_nodelay(true);
            client::connect_stream(config, tcp, handler).await.map_err(|e| describe(&e, &host))?
        }
    };
    let err = |e: russh::Error| describe(&e, &host);
    let user = cfg.username.clone();
    let denied = "Ошибка аутентификации: все методы отклонены сервером".to_string();

    match cfg.auth_type.as_str() {
        "key" => {
            let key = Arc::new(private_key.unwrap());
            let hash = if key.algorithm().is_rsa() { h.best_supported_rsa_hash().await.map_err(err)?.flatten() } else { None };
            let r = h.authenticate_publickey(user.clone(), PrivateKeyWithHashAlg::new(key, hash)).await.map_err(err)?;
            if r.success() || keyboard_interactive(app, state, &mut h, &user, &cfg.host, None).await.map_err(err)? {
                return Ok(h);
            }
            Err(denied)
        }
        "agent" => {
            if agent_auth(&mut h, &user, cfg.agent.as_deref()).await? || keyboard_interactive(app, state, &mut h, &user, &cfg.host, None).await.map_err(err)? {
                return Ok(h);
            }
            Err(denied)
        }
        _ => {
            let mut password = cfg.password.clone();
            for attempt in 1..=MAX_AUTH_ATTEMPTS {
                if password.is_none() {
                    let msg = if attempt == 1 { label.clone() } else { format!("Сервер отклонил пароль для {label}") };
                    let r = prompt(
                        app,
                        state,
                        json!({
                            "title": "Пароль",
                            "message": msg,
                            "fields": [{ "name": "password", "label": "Пароль", "type": "password" }],
                            "remember": if cfg.id.is_some() { json!("Сохранить пароль") } else { Value::Null },
                        }),
                    )
                    .await
                    .ok_or("Отменено пользователем")?;
                    let p = r.get("password").and_then(Value::as_str).unwrap_or("").to_owned();
                    if r.get("remember").and_then(Value::as_bool).unwrap_or(false) {
                        if let Some(id) = &cfg.id {
                            let mut m = Map::new();
                            m.insert("id".into(), json!(id));
                            m.insert("password".into(), json!(p));
                            m.insert("savePassword".into(), json!(true));
                            state.store.lock().unwrap().upsert_session(&m);
                        }
                    }
                    password = Some(p);
                }
                let pw = password.clone().unwrap_or_default();
                let r = h.authenticate_password(user.clone(), pw.clone()).await.map_err(err)?;
                if r.success() || keyboard_interactive(app, state, &mut h, &user, &cfg.host, Some(&pw)).await.map_err(err)? {
                    return Ok(h);
                }
                if attempt < MAX_AUTH_ATTEMPTS {
                    status(app, tab_id, "warn", "Доступ запрещён");
                }
                password = None;
            }
            Err(denied)
        }
    }
}

async fn keyboard_interactive(
    app: &AppHandle,
    state: &Arc<AppState>,
    h: &mut Handle<Client>,
    user: &str,
    host: &str,
    password: Option<&str>,
) -> Result<bool, russh::Error> {
    let mut resp = h.authenticate_keyboard_interactive_start(user, None).await?;
    let mut used_password = false;
    loop {
        match resp {
            KeyboardInteractiveAuthResponse::Success => return Ok(true),
            KeyboardInteractiveAuthResponse::Failure { .. } => return Ok(false),
            KeyboardInteractiveAuthResponse::InfoRequest { name, instructions, prompts } => {
                let answers = if prompts.is_empty() {
                    vec![]
                } else if password.is_some()
                    && !used_password
                    && prompts.len() == 1
                    && !prompts[0].echo
                    && (prompts[0].prompt.to_lowercase().contains("password") || prompts[0].prompt.to_lowercase().contains("пароль"))
                {
                    // Typical password-only keyboard-interactive: answer with the known password
                    used_password = true;
                    vec![password.unwrap().to_owned()]
                } else {
                    let fields: Vec<Value> = prompts
                        .iter()
                        .enumerate()
                        .map(|(i, p)| json!({ "name": format!("f{i}"), "label": p.prompt.trim(), "type": if p.echo { "text" } else { "password" } }))
                        .collect();
                    let title = if name.is_empty() { "Аутентификация".to_string() } else { name };
                    let message = if instructions.is_empty() { format!("Сервер {host} запрашивает данные") } else { instructions };
                    let Some(r) = prompt(app, state, json!({ "title": title, "message": message, "fields": fields })).await else {
                        return Ok(false);
                    };
                    (0..prompts.len()).map(|i| r.get(&format!("f{i}")).and_then(Value::as_str).unwrap_or("").to_owned()).collect()
                };
                resp = h.authenticate_keyboard_interactive_respond(answers).await?;
            }
        }
    }
}

async fn try_agent<S>(h: &mut Handle<Client>, user: &str, agent: &mut keys::agent::client::AgentClient<S>) -> Res<bool>
where
    S: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin + Send + 'static,
{
    let ids = agent.request_identities().await.map_err(|e| format!("SSH-агент: {e}"))?;
    if ids.is_empty() {
        return Err("SSH-агент не содержит ключей".into());
    }
    for id in ids {
        let keys::agent::AgentIdentity::PublicKey { key, .. } = id else { continue };
        let hash: Option<HashAlg> = if key.algorithm().is_rsa() { h.best_supported_rsa_hash().await.ok().flatten().flatten() } else { None };
        if let Ok(r) = h.authenticate_publickey_with(user, key, hash, agent).await {
            if r.success() {
                return Ok(true);
            }
        }
    }
    Ok(false)
}

#[cfg(windows)]
async fn agent_auth(h: &mut Handle<Client>, user: &str, choice: Option<&str>) -> Res<bool> {
    use keys::agent::client::AgentClient;
    if choice == Some("openssh") {
        let mut a = AgentClient::connect_named_pipe(r"\\.\pipe\openssh-ssh-agent")
            .await
            .map_err(|e| format!("Агент OpenSSH недоступен: {e}"))?;
        try_agent(h, user, &mut a).await
    } else {
        let mut a = AgentClient::connect_pageant().await.map_err(|e| format!("Pageant недоступен: {e}"))?;
        try_agent(h, user, &mut a).await
    }
}

#[cfg(not(windows))]
async fn agent_auth(h: &mut Handle<Client>, user: &str, _choice: Option<&str>) -> Res<bool> {
    use keys::agent::client::AgentClient;
    let mut a = AgentClient::connect_env().await.map_err(|_| "SSH-агент не найден (SSH_AUTH_SOCK не задан)".to_string())?;
    try_agent(h, user, &mut a).await
}

// ---------- SFTP ----------

pub fn sftp_err(e: russh_sftp::client::error::Error) -> String {
    use russh_sftp::client::error::Error as E;
    match e {
        E::Status(s) => {
            let m = s.error_message.trim().to_owned();
            if m.is_empty() { format!("{}", s.status_code) } else { m }
        }
        other => other.to_string(),
    }
}

pub async fn sftp(state: &AppState, tab_id: &str) -> Res<Arc<SftpSession>> {
    let conn = state.ssh.conn(tab_id)?;
    let mut guard = conn.sftp.lock().await;
    if let Some(s) = guard.as_ref() {
        return Ok(s.clone());
    }
    let ch = conn.handle.channel_open_session().await.map_err(|e| describe(&e, ""))?;
    ch.request_subsystem(true, "sftp").await.map_err(|e| describe(&e, ""))?;
    let s = Arc::new(SftpSession::new(ch.into_stream()).await.map_err(sftp_err)?);
    *guard = Some(s.clone());
    Ok(s)
}

// Drop a broken SFTP session so the next call opens a new one.
pub async fn sftp_reset(state: &AppState, tab_id: &str) {
    if let Ok(conn) = state.ssh.conn(tab_id) {
        *conn.sftp.lock().await = None;
    }
}

#[cfg(test)]
mod tests {
    use super::Utf8Decoder;

    #[test]
    fn utf8_split_across_chunks() {
        let text = "привет, мир ✓";
        let bytes = text.as_bytes();
        for cut in 0..bytes.len() {
            let mut d = Utf8Decoder::default();
            let s = d.decode(&bytes[..cut]) + &d.decode(&bytes[cut..]);
            assert_eq!(s, text, "cut at {cut}");
        }
    }

    #[test]
    fn utf8_invalid_bytes_replaced() {
        let mut d = Utf8Decoder::default();
        assert_eq!(d.decode(b"a\xffb"), "a\u{FFFD}b");
    }
}
