// VLESS VPN for the whole app or for chosen modules, with one connection config for everything.
//
// The VLESS client is sing-box (downloaded on demand from the SagerNet/sing-box releases) running
// as a hidden child process. It listens on one local proxy port per traffic class:
//   ssh   - SSH/SFTP connections (SOCKS5)
//   web   - sites, the browser and Bitwarden (WebView2 --proxy-server)
//   volna - Volna's API calls and its audio (the main webview's proxy)
//   app   - other downloads of the app itself (favicons, extension and core updates)
// and routes each port either through the VLESS server or directly, as configured. Changing
// the routing restarts sing-box on the same ports, so it applies at once to everything.
// Webviews get their proxy when they are created: if sing-box was not set up at startup,
// web modules join the VPN after a restart (the UI says so).

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::io::{BufRead, BufReader, Read};
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tauri::{AppHandle, Emitter, Manager, Url};

type Res<T> = Result<T, String>;

pub const CLASSES: [&str; 4] = ["ssh", "web", "volna", "app"];
// extra inbound that always goes through the tunnel: the connection check uses it
const PROBE: &str = "probe";

#[derive(Serialize, Deserialize, Clone, Default)]
struct Stored {
    #[serde(default)]
    link_dpapi: Option<String>,
    #[serde(default)]
    link_plain: Option<String>,
    // what goes through the tunnel: "all" | "modules" ("off" in old configs = disconnected)
    #[serde(default)]
    mode: String,
    // tunnel up (connect / disconnect), independent of the routing choice
    #[serde(default)]
    enabled: Option<bool>,
    // subset of ssh / web / volna
    #[serde(default)]
    modules: Vec<String>,
    // local port per traffic class, kept stable so running webviews stay valid
    #[serde(default)]
    ports: HashMap<String, u16>,
}

#[derive(Default)]
struct Inner {
    stored: Stored,
    link: Option<String>,
    child: Option<Child>,
    status: String, // off | starting | on | error
    error: Option<String>,
    log: Vec<String>,
    gen: u64,               // apply() generation: stale threads of an older start do nothing
    tunnel: Option<Value>,  // last successful check through the server: ip, country, ms
    site_domains: Vec<String>, // domains of the sites marked "через VPN" (sites.rs)
    checking: bool,
}

#[derive(Default)]
pub struct Vpn {
    inner: Mutex<Inner>,
    dir: Mutex<PathBuf>,
    // classes whose webviews were created with the local proxy (fixed for this run)
    pub webview_proxy: Mutex<Option<HashMap<String, u16>>>,
    clients: Mutex<HashMap<String, (bool, reqwest::Client)>>,
    restarts: std::sync::atomic::AtomicU32,
}

pub type SharedVpn = Arc<Vpn>;

fn core_path(dir: &std::path::Path) -> PathBuf {
    dir.join(if cfg!(windows) { "sing-box.exe" } else { "sing-box" })
}

fn free_port() -> u16 {
    std::net::TcpListener::bind("127.0.0.1:0").and_then(|l| l.local_addr()).map(|a| a.port()).unwrap_or(0)
}

// ---------------------------------------------------------------- VLESS link -> sing-box outbound

pub fn parse_link(link: &str) -> Res<(Value, String)> {
    let link = link.trim();
    let u = Url::parse(link).map_err(|_| "Ссылка должна начинаться с vless://".to_string())?;
    if u.scheme() != "vless" {
        return Err("Поддерживаются только ссылки vless://".into());
    }
    let uuid = percent_decode(u.username());
    let ok_uuid = uuid.len() == 36 && uuid.chars().enumerate().all(|(i, c)| if [8, 13, 18, 23].contains(&i) { c == '-' } else { c.is_ascii_hexdigit() });
    if !ok_uuid {
        return Err("В ссылке нет корректного UUID пользователя".into());
    }
    let host = u.host_str().ok_or("В ссылке нет адреса сервера")?.trim_matches(|c| c == '[' || c == ']').to_string();
    let port = u.port().ok_or("В ссылке нет порта сервера")?;
    let q: HashMap<String, String> = u.query_pairs().map(|(k, v)| (k.to_string(), v.to_string())).collect();
    let get = |k: &str| q.get(k).map(|s| s.trim().to_string()).filter(|s| !s.is_empty());

    let mut out = json!({
        "type": "vless",
        "tag": "proxy",
        "server": host,
        "server_port": port,
        "uuid": uuid,
        "packet_encoding": "xudp",
    });
    if let Some(flow) = get("flow") {
        if flow != "xtls-rprx-vision" && flow != "xtls-rprx-vision-udp443" {
            return Err(format!("flow «{flow}» не поддерживается (нужен xtls-rprx-vision)"));
        }
        out["flow"] = json!("xtls-rprx-vision");
    }
    let security = get("security").unwrap_or_else(|| "none".into());
    if security == "tls" || security == "reality" {
        let mut tls = json!({
            "enabled": true,
            "server_name": get("sni").or_else(|| get("peer")).unwrap_or_else(|| host.clone()),
            "utls": { "enabled": true, "fingerprint": get("fp").unwrap_or_else(|| "chrome".into()) },
        });
        if matches!(get("allowInsecure").as_deref(), Some("1") | Some("true")) {
            tls["insecure"] = json!(true);
        }
        if let Some(alpn) = get("alpn") {
            tls["alpn"] = json!(alpn.split(',').map(str::trim).filter(|s| !s.is_empty()).collect::<Vec<_>>());
        }
        if security == "reality" {
            let pbk = get("pbk").ok_or("Для Reality в ссылке нужен параметр pbk")?;
            tls["reality"] = json!({ "enabled": true, "public_key": pbk, "short_id": get("sid").unwrap_or_default() });
        }
        out["tls"] = tls;
    } else if security != "none" {
        return Err(format!("security «{security}» не поддерживается"));
    }
    let path = get("path").unwrap_or_else(|| "/".into());
    match get("type").as_deref().unwrap_or("tcp") {
        "tcp" | "raw" => {
            if get("headerType").as_deref() == Some("http") {
                out["transport"] = json!({ "type": "http", "host": get("host").map(|h| vec![h]).unwrap_or_default(), "path": path });
            }
        }
        "ws" => {
            let mut t = json!({ "type": "ws", "path": path });
            if let Some(h) = get("host") {
                t["headers"] = json!({ "Host": h });
            }
            out["transport"] = t;
        }
        "grpc" => out["transport"] = json!({ "type": "grpc", "service_name": get("serviceName").unwrap_or_default() }),
        "http" | "h2" => out["transport"] = json!({ "type": "http", "host": get("host").map(|h| vec![h]).unwrap_or_default(), "path": path }),
        "httpupgrade" => out["transport"] = json!({ "type": "httpupgrade", "host": get("host").unwrap_or_default(), "path": path }),
        other => return Err(format!("Транспорт «{other}» не поддерживается")),
    }
    let name = u.fragment().map(percent_decode).filter(|s| !s.is_empty()).unwrap_or_else(|| format!("{host}:{port}"));
    Ok((out, name))
}

fn percent_decode(s: &str) -> String {
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'%' && i + 2 < b.len() {
            if let Some(v) = std::str::from_utf8(&b[i + 1..i + 3]).ok().and_then(|h| u8::from_str_radix(h, 16).ok()) {
                out.push(v);
                i += 3;
                continue;
            }
        }
        out.push(if b[i] == b'+' { b' ' } else { b[i] });
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

// link with the user id hidden, for display
fn masked(link: &str) -> String {
    match parse_link(link) {
        Ok((o, name)) => format!("{} · {}:{}", name, o["server"].as_str().unwrap_or(""), o["server_port"]),
        Err(_) => "ссылка задана".into(),
    }
}

// ---------------------------------------------------------------- state

impl Vpn {
    pub fn load(data_dir: &std::path::Path) -> SharedVpn {
        let dir = data_dir.join("vpn");
        let stored: Stored = std::fs::read_to_string(dir.join("vpn.json")).ok().and_then(|s| serde_json::from_str(&s).ok()).unwrap_or_default();
        let link = stored
            .link_dpapi
            .as_deref()
            .and_then(crate::secret::unprotect)
            .or_else(|| stored.link_plain.clone());
        let vpn = Vpn::default();
        *vpn.dir.lock().unwrap() = dir;
        {
            let mut i = vpn.inner.lock().unwrap();
            i.stored = stored;
            i.link = link;
            i.status = "off".into();
            // old "off" mode = scope "all", disconnected
            if i.stored.enabled.is_none() {
                let was_on = !i.stored.mode.is_empty() && i.stored.mode != "off";
                i.stored.enabled = Some(was_on);
            }
            if i.stored.mode != "modules" {
                i.stored.mode = "all".into();
            }
        }
        Arc::new(vpn)
    }

    fn dir(&self) -> PathBuf {
        self.dir.lock().unwrap().clone()
    }

    fn save(&self, i: &Inner) {
        let dir = self.dir();
        let _ = std::fs::create_dir_all(&dir);
        let mut st = i.stored.clone();
        st.link_dpapi = None;
        st.link_plain = None;
        if let Some(l) = &i.link {
            match crate::secret::protect(l) {
                Some(enc) => st.link_dpapi = Some(enc),
                None => st.link_plain = Some(l.clone()),
            }
        }
        let _ = crate::store::write_json_atomic(&dir.join("vpn.json"), &serde_json::to_value(&st).unwrap_or(Value::Null));
    }

    pub fn core_installed(&self) -> bool {
        core_path(&self.dir()).is_file()
    }

    fn ensure_ports(&self, i: &mut Inner) {
        let mut changed = false;
        for c in CLASSES.into_iter().chain([PROBE]) {
            if i.stored.ports.get(c).copied().unwrap_or(0) == 0 {
                i.stored.ports.insert(c.into(), free_port());
                changed = true;
            }
        }
        if changed {
            self.save(i);
        }
    }

    fn enabled(i: &Inner) -> bool {
        i.stored.enabled.unwrap_or(false) && i.link.is_some()
    }

    fn routes_through_vpn(i: &Inner, class: &str) -> bool {
        if !Self::enabled(i) {
            return false;
        }
        match i.stored.mode.as_str() {
            "all" => true,
            "modules" => class != "app" && i.stored.modules.iter().any(|m| m == class),
            _ => false,
        }
    }

    // Whether sing-box should run at all: VPN in use, or webviews of this run depend on its ports.
    fn wanted(&self, i: &Inner) -> bool {
        self.core_installed() && (Self::tunnel_needed(i) || self.webview_proxy.lock().unwrap().is_some())
    }

    // The one tunnel is in use: VPN connected for modules, or some site is marked "через VPN"
    // (such a site raises the tunnel itself and shares it with everything else).
    fn tunnel_needed(i: &Inner) -> bool {
        i.link.is_some() && (Self::enabled(i) || !i.site_domains.is_empty())
    }

    // Domains of the marked sites as a sing-box rule-set file. sing-box watches local rule-sets and
    // reloads them on change, so marking a site doesn't restart it or drop open connections.
    fn write_site_rules(&self, i: &Inner) -> std::io::Result<PathBuf> {
        let dir = self.dir();
        std::fs::create_dir_all(&dir)?;
        let path = dir.join("sites-rules.json");
        // an empty rule list isn't valid: a domain that never resolves stands in
        let domains: Vec<String> = if i.site_domains.is_empty() { vec!["none.workspace.invalid".into()] } else { i.site_domains.clone() };
        let body = serde_json::to_vec_pretty(&json!({ "version": 2, "rules": [{ "domain_suffix": domains }] })).unwrap_or_default();
        if std::fs::read(&path).ok().as_deref() != Some(&body[..]) {
            let tmp = dir.join("sites-rules.json.tmp");
            std::fs::write(&tmp, &body)?;
            std::fs::rename(&tmp, &path)?;
        }
        Ok(path)
    }

    /// Proxy for webviews of a class, decided once per run (at the first webview of that class).
    pub fn webview_proxy_url(&self, class: &str) -> Option<Url> {
        let mut wp = self.webview_proxy.lock().unwrap();
        if wp.is_none() {
            let mut i = self.inner.lock().unwrap();
            // whenever the VPN is set up at startup (even disconnected): sing-box then routes
            // these ports directly or through the tunnel, so connecting later needs no restart
            if !(self.core_installed() && i.link.is_some()) {
                return None;
            }
            self.ensure_ports(&mut i);
            *wp = Some(i.stored.ports.clone());
        }
        let port = wp.as_ref()?.get(class).copied()?;
        Url::parse(&format!("http://127.0.0.1:{port}")).ok()
    }

    /// Local proxy port for a class if its traffic should go through the VPN right now.
    pub fn active_port(&self, class: &str) -> Option<u16> {
        let i = self.inner.lock().unwrap();
        (i.status == "on" && Self::routes_through_vpn(&i, class)).then(|| i.stored.ports.get(class).copied()).flatten()
    }

    /// HTTP client for app requests of a class: through the VPN when it applies.
    pub fn http_client(&self, class: &str) -> reqwest::Client {
        let port = self.active_port(class);
        let mut cache = self.clients.lock().unwrap();
        let key = format!("{class}:{}", port.unwrap_or(0));
        if let Some((_, c)) = cache.get(&key) {
            return c.clone();
        }
        let mut b = reqwest::Client::builder().user_agent("Workspace/0.1").timeout(Duration::from_secs(300)).connect_timeout(Duration::from_secs(20));
        if let Some(p) = port {
            if let Ok(px) = reqwest::Proxy::all(format!("http://127.0.0.1:{p}")) {
                b = b.proxy(px);
            }
        } else {
            b = b.no_proxy();
        }
        let c = b.build().unwrap_or_default();
        cache.insert(key, (port.is_some(), c.clone()));
        c
    }

    fn config(&self, i: &Inner) -> Res<Value> {
        let mut outbounds = vec![json!({ "type": "direct", "tag": "direct" })];
        if let Some(link) = &i.link {
            outbounds.insert(0, parse_link(link)?.0);
        }
        let inbounds: Vec<Value> = CLASSES
            .iter()
            .chain(i.link.is_some().then_some(&PROBE))
            .map(|c| json!({ "type": "mixed", "tag": c, "listen": "127.0.0.1", "listen_port": i.stored.ports.get(*c).copied().unwrap_or(0) }))
            .collect();
        let mut rules: Vec<Value> = vec![];
        if i.link.is_some() {
            rules.push(json!({ "inbound": [PROBE], "outbound": "proxy" }));
        }
        // marked sites through the tunnel whether or not the VPN is connected for the modules
        let mut rule_sets = vec![];
        if i.link.is_some() {
            let path = self.write_site_rules(i).map_err(|e| format!("Не удалось записать правила сайтов: {e}"))?;
            rule_sets.push(json!({ "type": "local", "tag": "vpn-sites", "format": "source", "path": path.to_string_lossy() }));
            rules.push(json!({ "inbound": ["web"], "rule_set": ["vpn-sites"], "outbound": "proxy" }));
        }
        rules.extend(CLASSES.iter().map(|c| json!({ "inbound": [c], "outbound": if Self::routes_through_vpn(i, c) { "proxy" } else { "direct" } })));
        Ok(json!({
            "log": { "level": if crate::logs::debug_on() { "info" } else { "warn" }, "timestamp": false },
            "inbounds": inbounds,
            "outbounds": outbounds,
            // sing-box 1.14 requires an explicit resolver for dialing domain names
            "dns": { "servers": [{ "type": "local", "tag": "local" }] },
            "route": { "rules": rules, "rule_set": rule_sets, "final": "direct", "default_domain_resolver": "local" },
        }))
    }

    fn stop_locked(i: &mut Inner) {
        if let Some(mut c) = i.child.take() {
            let _ = c.kill();
            let _ = c.wait();
        }
    }

    pub fn stop(&self) {
        let mut i = self.inner.lock().unwrap();
        Self::stop_locked(&mut i);
        i.status = "off".into();
    }

    fn fail(&self, app: &AppHandle, msg: String) {
        {
            let mut i = self.inner.lock().unwrap();
            i.status = "error".into();
            i.error = Some(msg.clone());
            i.tunnel = None;
            i.checking = false;
        }
        crate::logs::error(app, "vpn", &msg);
        self.emit(app);
    }

    /// (Re)starts sing-box for the current settings; stops it when it isn't needed.
    pub fn apply(self: &Arc<Self>, app: &AppHandle) {
        let domains = crate::sites::vpn_domains(app);
        let mut i = self.inner.lock().unwrap();
        crate::logs::debug(app, "vpn", &format!("apply: подключён={} режим={} модули={:?} сайты={:?} окна_привязаны={} ядро={}",
            Self::enabled(&i), i.stored.mode, i.stored.modules, domains, self.webview_proxy.lock().unwrap().is_some(), self.core_installed()));
        i.site_domains = domains;
        Self::stop_locked(&mut i);
        self.clients.lock().unwrap().clear();
        i.gen += 1;
        let gen = i.gen;
        i.error = None;
        i.tunnel = None;
        i.checking = false;
        i.log.clear();
        if !self.wanted(&i) {
            i.status = "off".into();
            drop(i);
            self.emit(app);
            return;
        }
        self.ensure_ports(&mut i);
        let cfg = match self.config(&i) {
            Ok(c) => c,
            Err(e) => {
                drop(i);
                return self.fail(app, format!("Неверная ссылка VLESS: {e}"));
            }
        };
        let dir = self.dir();
        let cfg_path = dir.join("run.json");
        if let Err(e) = std::fs::create_dir_all(&dir).and_then(|_| std::fs::write(&cfg_path, serde_json::to_vec_pretty(&cfg).unwrap_or_default())) {
            drop(i);
            return self.fail(app, format!("Не удалось записать конфигурацию sing-box: {e}"));
        }
        let mut cmd = Command::new(core_path(&dir));
        cmd.arg("run").arg("-c").arg(&cfg_path).arg("--disable-color").current_dir(&dir).stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::piped());
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
        }
        let mut child = match cmd.spawn() {
            Ok(c) => c,
            Err(e) => {
                let _ = std::fs::remove_file(&cfg_path);
                drop(i);
                return self.fail(app, format!("Не удалось запустить sing-box: {e}"));
            }
        };
        #[cfg(windows)]
        kill_with_app(&child);
        if let Some(err) = child.stderr.take() {
            let me = self.clone();
            let app2 = app.clone();
            std::thread::spawn(move || {
                let mut seen: HashMap<String, std::time::Instant> = HashMap::new();
                for line in BufReader::new(err).lines().map_while(Result::ok) {
                    crate::logs::vpn(&app2, &line);
                    // every connection with its route (info level while debugging), next to the page events
                    crate::logs::debug(&app2, "sing-box", &line);
                    if serious_line(&line, &mut seen) {
                        crate::logs::error(&app2, "sing-box", &line);
                    }
                    let mut i = me.inner.lock().unwrap();
                    i.log.push(line.chars().take(400).collect());
                    if i.log.len() > 30 {
                        i.log.remove(0);
                    }
                }
                // stderr closed: the process ended
                let (ours, last) = {
                    let mut i = me.inner.lock().unwrap();
                    let ours = i.gen == gen && i.child.is_some();
                    if ours {
                        i.child = None;
                    }
                    (ours, i.log.iter().rev().find(|l| l.contains("FATAL") || l.contains("ERROR")).cloned())
                };
                if ours {
                    me.fail(&app2, last.unwrap_or_else(|| "sing-box неожиданно завершился".into()));
                    // webviews are bound to its ports and have no other way out: restart it
                    // (a few times, so a broken config doesn't loop forever)
                    if me.webview_proxy.lock().unwrap().is_some() {
                        let n = me.restarts.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                        if n < 3 {
                            std::thread::sleep(Duration::from_secs(2 + 3 * n as u64));
                            if me.inner.lock().unwrap().gen == gen {
                                crate::logs::error(&app2, "vpn", "Перезапуск sing-box");
                                me.apply(&app2);
                            }
                        }
                    }
                }
            });
        }
        crate::logs::debug(app, "vpn", &format!("sing-box запущен, pid {}, порты {:?}", child.id(), i.stored.ports));
        i.child = Some(child);
        i.status = "starting".into();
        let port = i.stored.ports.get("app").copied().unwrap_or(0);
        drop(i);
        self.emit(app);
        // ready when the local port accepts connections (the config file is removed then),
        // then the tunnel itself is checked with a request through the server
        let me = self.clone();
        let app2 = app.clone();
        std::thread::spawn(move || {
            let mut ready = false;
            for _ in 0..50 {
                std::thread::sleep(Duration::from_millis(100));
                if std::net::TcpStream::connect(("127.0.0.1", port)).is_ok() {
                    ready = true;
                    break;
                }
            }
            let _ = std::fs::remove_file(&cfg_path);
            {
                let mut i = me.inner.lock().unwrap();
                if i.gen != gen || i.status != "starting" {
                    return;
                }
                if ready {
                    i.status = "on".into();
                    me.restarts.store(0, std::sync::atomic::Ordering::Relaxed);
                }
            }
            if !ready {
                return me.fail(&app2, "sing-box не открыл локальный порт за 5 секунд".into());
            }
            crate::logs::debug(&app2, "vpn", "sing-box готов");
            me.emit(&app2);
            tauri::async_runtime::spawn(async move { me.check(&app2, gen).await });
        });
    }

    /// The sites' VPN choice changed: re-route (restarts sing-box only when the domains differ).
    pub fn sites_changed(self: &Arc<Self>, app: &AppHandle) {
        let domains = crate::sites::vpn_domains(app);
        let (running, gen, check) = {
            let mut i = self.inner.lock().unwrap();
            if i.site_domains == domains {
                return;
            }
            crate::logs::debug(app, "vpn", &format!("сайты через VPN: {:?} -> {:?}", i.site_domains, domains));
            i.site_domains = domains;
            let running = i.child.is_some() && i.status != "error";
            if running {
                if let Err(e) = self.write_site_rules(&i) {
                    drop(i);
                    return self.fail(app, format!("Не удалось записать правила сайтов: {e}"));
                }
            }
            if !Self::tunnel_needed(&i) {
                i.tunnel = None; // last marked site gone and the VPN is off: nothing uses the tunnel
                if i.status == "error" && running {
                    i.status = "on".into();
                    i.error = None;
                }
            }
            // tunnel just became needed (first marked site): confirm it works
            let check = running && i.status == "on" && Self::tunnel_needed(&i) && i.tunnel.is_none() && !i.checking;
            (running, i.gen, check)
        };
        if !running {
            // not up yet (or failed): start the one instance
            return self.apply(app);
        }
        self.emit(app);
        if check {
            let me = self.clone();
            let app2 = app.clone();
            tauri::async_runtime::spawn(async move { me.check(&app2, gen).await });
        }
    }

    /// Request through the tunnel; a failure marks the VPN as an error (and logs it).
    async fn check(self: &Arc<Self>, app: &AppHandle, gen: u64) -> Option<Value> {
        let port = {
            let mut i = self.inner.lock().unwrap();
            if i.gen != gen || i.status != "on" || !Self::tunnel_needed(&i) {
                return None;
            }
            i.checking = true;
            i.stored.ports.get(PROBE).copied().unwrap_or(0)
        };
        self.emit(app);
        let mut b = reqwest::Client::builder().user_agent("Workspace/0.1");
        if let Ok(px) = reqwest::Proxy::all(format!("http://127.0.0.1:{port}")) {
            b = b.proxy(px);
        }
        let http = b.build().unwrap_or_default();
        let t = std::time::Instant::now();
        let res = async {
            http.get("https://www.cloudflare.com/cdn-cgi/trace")
                .timeout(Duration::from_secs(15))
                .send()
                .await
                .map_err(|e| e.to_string())?
                .text()
                .await
                .map_err(|e| e.to_string())
        }
        .await;
        if self.inner.lock().unwrap().gen != gen {
            return None;
        }
        match res {
            Ok(text) => {
                let field = |k: &str| text.lines().find_map(|l| l.strip_prefix(&format!("{k}="))).unwrap_or("").to_string();
                let v = json!({ "ip": field("ip"), "country": field("loc"), "ms": t.elapsed().as_millis() as u64 });
                crate::logs::debug(app, "vpn", &format!("проверка туннеля: {v}"));
                {
                    let mut i = self.inner.lock().unwrap();
                    i.tunnel = Some(v.clone());
                    i.checking = false;
                }
                self.emit(app);
                Some(v)
            }
            Err(e) => {
                let log = self.inner.lock().unwrap().log.iter().rev().take(3).cloned().collect::<Vec<_>>().join(" | ");
                self.fail(app, format!("Сервер VPN не отвечает: {e}{}", if log.is_empty() { String::new() } else { format!(" (sing-box: {log})") }));
                None
            }
        }
    }

    fn view(&self) -> Value {
        let i = self.inner.lock().unwrap();
        let wp = self.webview_proxy.lock().unwrap().is_some();
        json!({
            "configured": i.link.is_some(),
            "enabled": Self::enabled(&i),
            // the tunnel is up for someone: the modules or marked sites only
            "active": Self::tunnel_needed(&i),
            "tunnel": i.tunnel,
            "checking": i.checking,
            "server": i.link.as_deref().map(masked),
            "mode": i.stored.mode,
            "modules": i.stored.modules,
            "status": i.status,
            "error": i.error,
            "coreInstalled": self.core_installed(),
            // web modules and Volna's audio take the proxy when created: false = needs a restart
            "webviewsBound": wp,
            "sites": i.site_domains,
            "routes": CLASSES.iter().map(|c| (c.to_string(), json!(Self::routes_through_vpn(&i, c)))).collect::<serde_json::Map<_, _>>(),
        })
    }

    fn emit(&self, app: &AppHandle) {
        let _ = app.emit_to(tauri::EventTarget::webview("main"), "vpn:status", self.view());
    }
}

// The core dies with the app even if the app is killed: a job object closes with our process.
#[cfg(windows)]
fn kill_with_app(child: &Child) {
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::System::JobObjects::{
        AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation, SetInformationJobObject, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
        JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
    };
    unsafe {
        let job = CreateJobObjectW(std::ptr::null(), std::ptr::null());
        if job.is_null() {
            return;
        }
        let mut info: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = std::mem::zeroed();
        info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        SetInformationJobObject(job, JobObjectExtendedLimitInformation, &info as *const _ as *const _, std::mem::size_of_val(&info) as u32);
        AssignProcessToJobObject(job, child.as_raw_handle() as _);
        // the job handle stays open for the life of the app on purpose
    }
}

/// Proxy for a reqwest builder of the app when the class goes through the VPN.
pub fn proxy_for(app: &AppHandle, class: &str) -> Option<reqwest::Proxy> {
    let port = app.try_state::<SharedVpn>()?.active_port(class)?;
    reqwest::Proxy::all(format!("http://127.0.0.1:{port}")).ok()
}

// ---------------------------------------------------------------- SSH through the local SOCKS5 port

pub async fn tcp_connect(app: &AppHandle, host: &str, port: u16) -> std::io::Result<tokio::net::TcpStream> {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let proxy = app.try_state::<SharedVpn>().and_then(|v| v.active_port("ssh"));
    let Some(pp) = proxy else {
        return tokio::net::TcpStream::connect((host, port)).await;
    };
    let mut s = tokio::net::TcpStream::connect(("127.0.0.1", pp)).await?;
    let err = |m: &str| std::io::Error::new(std::io::ErrorKind::Other, format!("VPN: {m}"));
    s.write_all(&[5, 1, 0]).await?;
    let mut r = [0u8; 2];
    s.read_exact(&mut r).await?;
    if r != [5, 0] {
        return Err(err("прокси отклонил подключение"));
    }
    let h = host.trim_matches(|c| c == '[' || c == ']');
    let mut req = vec![5, 1, 0];
    if let Ok(ip) = h.parse::<std::net::IpAddr>() {
        match ip {
            std::net::IpAddr::V4(v) => {
                req.push(1);
                req.extend_from_slice(&v.octets());
            }
            std::net::IpAddr::V6(v) => {
                req.push(4);
                req.extend_from_slice(&v.octets());
            }
        }
    } else {
        if h.len() > 255 {
            return Err(err("слишком длинное имя хоста"));
        }
        req.push(3);
        req.push(h.len() as u8);
        req.extend_from_slice(h.as_bytes());
    }
    req.extend_from_slice(&port.to_be_bytes());
    s.write_all(&req).await?;
    let mut head = [0u8; 4];
    s.read_exact(&mut head).await?;
    if head[1] != 0 {
        return Err(err(match head[1] {
            2 => "соединение запрещено",
            3 => "сеть недоступна",
            4 => "хост недоступен",
            5 => "соединение отклонено",
            6 => "истекло время ожидания",
            _ => "не удалось подключиться через VPN",
        }));
    }
    let skip = match head[3] {
        1 => 4,
        4 => 16,
        3 => {
            let mut l = [0u8; 1];
            s.read_exact(&mut l).await?;
            l[0] as usize
        }
        _ => return Err(err("неверный ответ прокси")),
    } + 2;
    let mut rest = vec![0u8; skip];
    s.read_exact(&mut rest).await?;
    Ok(s)
}

// ---------------------------------------------------------------- commands

type V<'a> = tauri::State<'a, SharedVpn>;

#[tauri::command]
pub fn vpn_get(vpn: V) -> Value {
    vpn.view()
}

#[tauri::command]
pub fn vpn_set(app: AppHandle, vpn: V, link: Option<String>, mode: String, modules: Vec<String>) -> Res<Value> {
    // the routing choice; connecting is vpn_connect ("off" from older interfaces = disconnect)
    let disconnect = mode == "off";
    let mode = if mode == "modules" { "modules" } else if mode == "all" || disconnect { "all" } else { return Err("Неизвестный режим".into()) };
    let modules: Vec<String> = modules.into_iter().filter(|m| ["ssh", "web", "volna"].contains(&m.as_str())).collect();
    {
        let mut i = vpn.inner.lock().unwrap();
        if let Some(l) = link {
            let l = l.trim().to_string();
            if l.is_empty() {
                i.link = None;
            } else {
                parse_link(&l)?;
                i.link = Some(l);
            }
        }
        i.stored.mode = mode.into();
        i.stored.modules = modules;
        if disconnect || i.link.is_none() {
            i.stored.enabled = Some(false);
        }
        vpn.save(&i);
    }
    vpn.inner().apply(&app);
    Ok(vpn.view())
}

// Brings the tunnel up or down with the saved settings.
#[tauri::command]
pub fn vpn_connect(app: AppHandle, vpn: V, on: bool) -> Res<Value> {
    {
        let mut i = vpn.inner.lock().unwrap();
        if on {
            if i.link.is_none() {
                return Err("Сначала вставьте ссылку vless:// в настройках VPN".into());
            }
            if !vpn.core_installed() {
                return Err("Сначала установите ядро sing-box в настройках VPN".into());
            }
            if i.stored.mode == "modules" && i.stored.modules.is_empty() && crate::sites::vpn_domains(&app).is_empty() {
                return Err("Не выбран ни один модуль или сайт для VPN".into());
            }
        }
        i.stored.enabled = Some(on);
        vpn.save(&i);
    }
    vpn.inner().apply(&app);
    Ok(vpn.view())
}

// Downloads sing-box for Windows from the official releases.
#[tauri::command]
pub async fn vpn_install_core(app: AppHandle, vpn: V<'_>) -> Res<String> {
    let r = install_core(&app, vpn.inner()).await;
    if let Err(e) = &r {
        crate::logs::error(&app, "vpn", &format!("Установка sing-box: {e}"));
    }
    r
}

async fn install_core(app: &AppHandle, vpn: &SharedVpn) -> Res<String> {
    if !cfg!(windows) {
        return Err("Автоматическая установка ядра доступна только в Windows".into());
    }
    let http = vpn.http_client("app");
    let rel: Value = http
        .get("https://api.github.com/repos/SagerNet/sing-box/releases/latest")
        .header("User-Agent", "Workspace")
        .header("Accept", "application/vnd.github+json")
        .send()
        .await
        .map_err(|e| format!("GitHub недоступен: {e}"))?
        .error_for_status()
        .map_err(|e| e.to_string())?
        .json()
        .await
        .map_err(|e| e.to_string())?;
    let version = rel.get("tag_name").and_then(Value::as_str).unwrap_or("").trim_start_matches('v').to_string();
    let name = format!("sing-box-{version}-windows-amd64.zip");
    let url = rel
        .get("assets")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .find(|a| a.get("name").and_then(Value::as_str) == Some(name.as_str()))
        .and_then(|a| a.get("browser_download_url").and_then(Value::as_str))
        .filter(|u| u.starts_with("https://github.com/SagerNet/sing-box/releases/download/"))
        .ok_or("Не найдена сборка sing-box для Windows")?
        .to_string();
    let _ = app.emit_to(tauri::EventTarget::webview("main"), "vpn:progress", format!("Загрузка sing-box {version}"));
    let bytes = http.get(&url).header("User-Agent", "Workspace").send().await.map_err(|e| e.to_string())?.error_for_status().map_err(|e| e.to_string())?.bytes().await.map_err(|e| e.to_string())?;
    let dir = vpn.dir();
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let exe = tauri::async_runtime::spawn_blocking(move || -> Res<Vec<u8>> {
        let mut zip = zip::ZipArchive::new(std::io::Cursor::new(bytes)).map_err(|e| format!("Повреждённый архив: {e}"))?;
        for i in 0..zip.len() {
            let mut f = zip.by_index(i).map_err(|e| e.to_string())?;
            if f.name().ends_with("/sing-box.exe") || f.name() == "sing-box.exe" {
                let mut buf = Vec::new();
                f.read_to_end(&mut buf).map_err(|e| e.to_string())?;
                return Ok(buf);
            }
        }
        Err("В архиве нет sing-box.exe".into())
    })
    .await
    .map_err(|e| e.to_string())??;
    // stop the old core before replacing its file
    vpn.stop();
    let tmp = dir.join("sing-box.exe.new");
    std::fs::write(&tmp, exe).map_err(|e| e.to_string())?;
    std::fs::rename(&tmp, core_path(&dir)).map_err(|e| format!("Не удалось установить ядро: {e}"))?;
    vpn.apply(app);
    Ok(version)
}

// Checks the connection through the VPN again: exit IP, country and latency.
#[tauri::command]
pub async fn vpn_test(app: AppHandle, vpn: V<'_>) -> Res<Value> {
    let gen = {
        let i = vpn.inner.lock().unwrap();
        if i.status != "on" || !Vpn::tunnel_needed(&i) {
            return Err("VPN не подключён".into());
        }
        i.gen
    };
    let me = vpn.inner().clone();
    me.check(&app, gen).await.ok_or_else(|| me.inner.lock().unwrap().error.clone().unwrap_or_else(|| "Ни один модуль не направлен через VPN".into()))
}

#[tauri::command]
pub fn vpn_log(vpn: V) -> Vec<String> {
    vpn.inner.lock().unwrap().log.clone()
}

/// Which sing-box lines go to errors.log (all of them stay in vpn.log):
/// errors of the tunnel itself, not sites that are unreachable without VPN ("outbound/direct"),
/// and the same failure at most once in 10 minutes.
fn serious_line(line: &str, seen: &mut HashMap<String, std::time::Instant>) -> bool {
    if line.contains("FATAL") {
        return true;
    }
    if !line.contains("ERROR") || line.contains("outbound/direct") {
        return false;
    }
    // "ERROR[0013] [723522397 5.33s] connection: ..." -> "connection: ..."
    let key: String = line.rsplit("] ").next().unwrap_or(line).chars().take(200).collect();
    let now = std::time::Instant::now();
    seen.retain(|_, t| now.duration_since(*t) < Duration::from_secs(600));
    if seen.contains_key(&key) {
        return false;
    }
    seen.insert(key, now);
    true
}
