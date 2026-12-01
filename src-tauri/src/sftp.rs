// SFTP commands for the file panel: listing, file operations and transfers with progress.

use crate::ssh::{sftp, sftp_err, sftp_reset, Res};
use crate::store::new_id;
use crate::ui::emit;
use crate::AppState;
use russh_sftp::client::SftpSession;
use serde_json::{json, Value};
use std::future::Future;
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::sync::Arc;
use std::time::{Duration, Instant};
use tauri::{AppHandle, Manager, State};
use tauri_plugin_dialog::DialogExt;
use tokio::io::{AsyncReadExt, AsyncWriteExt};

pub fn posix_join(dir: &str, name: &str) -> String {
    if dir.ends_with('/') { format!("{dir}{name}") } else { format!("{dir}/{name}") }
}

const S_IFMT: u32 = 0o170000;

struct Entry {
    name: String,
    typ: &'static str,
    size: u64,
    mtime: u64,
    mode: u32,
}

async fn read_dir(s: &SftpSession, path: &str) -> Res<Vec<Entry>> {
    let rd = s.read_dir(path).await.map_err(sftp_err)?;
    Ok(rd
        .map(|e| {
            let m = e.metadata();
            let mode = m.permissions.unwrap_or(0);
            let typ = match mode & S_IFMT {
                0o040000 => "dir",
                0o120000 => "link",
                _ => "file",
            };
            Entry { name: e.file_name(), typ, size: m.size.unwrap_or(0), mtime: m.mtime.unwrap_or(0) as u64 * 1000, mode }
        })
        .filter(|e| e.name != "." && e.name != "..")
        .collect())
}

// Run an SFTP operation; if the SFTP channel broke, reset it so the next call reconnects.
async fn with_sftp<T, F, Fut>(state: &AppState, tab_id: &str, f: F) -> Res<T>
where
    F: FnOnce(Arc<SftpSession>) -> Fut,
    Fut: Future<Output = Res<T>>,
{
    let s = sftp(state, tab_id).await?;
    let r = f(s).await;
    if let Err(e) = &r {
        if e.starts_with("I/O") || e == "Timeout" {
            sftp_reset(state, tab_id).await;
        }
    }
    r
}

#[tauri::command]
pub async fn sftp_list(state: State<'_, Arc<AppState>>, tab_id: String, dir: Option<String>) -> Res<Value> {
    with_sftp(&state, &tab_id, |s| async move {
        let dir = dir.filter(|d| !d.is_empty()).unwrap_or_else(|| ".".into());
        let real = s.canonicalize(dir).await.map_err(sftp_err)?;
        let mut entries = read_dir(&s, &real).await?;
        let mut link_dirs = vec![false; entries.len()];
        for (i, e) in entries.iter().enumerate() {
            if e.typ == "link" {
                // Resolve symlinks pointing to directories (stat follows links)
                if let Ok(m) = s.metadata(posix_join(&real, &e.name)).await {
                    link_dirs[i] = m.permissions.unwrap_or(0) & S_IFMT == 0o040000;
                }
            }
        }
        let mut items: Vec<(Entry, bool)> = entries.drain(..).zip(link_dirs).collect();
        items.sort_by(|(a, al), (b, bl)| {
            let ad = a.typ == "dir" || *al;
            let bd = b.typ == "dir" || *bl;
            bd.cmp(&ad).then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase())).then_with(|| a.name.cmp(&b.name))
        });
        let list: Vec<Value> = items
            .into_iter()
            .map(|(e, ld)| {
                let mut v = json!({ "name": e.name, "type": e.typ, "size": e.size, "mtime": e.mtime, "mode": e.mode });
                if ld {
                    v["linkDir"] = json!(true);
                }
                v
            })
            .collect();
        Ok(json!({ "path": real, "entries": list }))
    })
    .await
}

#[tauri::command]
pub async fn sftp_mkdir(state: State<'_, Arc<AppState>>, tab_id: String, path: String) -> Res<()> {
    with_sftp(&state, &tab_id, |s| async move { s.create_dir(path).await.map_err(sftp_err) }).await
}

#[tauri::command]
pub async fn sftp_rename(state: State<'_, Arc<AppState>>, tab_id: String, from: String, to: String) -> Res<()> {
    with_sftp(&state, &tab_id, |s| async move { s.rename(from, to).await.map_err(sftp_err) }).await
}

fn remove_rec(s: Arc<SftpSession>, p: String, is_dir: bool) -> Pin<Box<dyn Future<Output = Res<()>> + Send>> {
    Box::pin(async move {
        if !is_dir {
            return s.remove_file(p).await.map_err(sftp_err);
        }
        for e in read_dir(&s, &p).await? {
            remove_rec(s.clone(), posix_join(&p, &e.name), e.typ == "dir").await?;
        }
        s.remove_dir(p).await.map_err(sftp_err)
    })
}

#[tauri::command]
pub async fn sftp_delete(state: State<'_, Arc<AppState>>, tab_id: String, path: String, is_dir: bool) -> Res<()> {
    with_sftp(&state, &tab_id, |s| remove_rec(s, path, is_dir)).await
}

// ---------- transfers ----------

struct Progress<'a> {
    app: &'a AppHandle,
    id: String,
    total: u64,
    done: u64,
    last: Instant,
}

impl Progress<'_> {
    fn add(&mut self, n: usize) {
        self.done += n as u64;
        if self.last.elapsed() >= Duration::from_millis(100) {
            self.flush();
        }
    }
    fn flush(&mut self) {
        self.last = Instant::now();
        emit(self.app, "sftp:progress", json!([self.id, self.done, self.total]));
    }
}

async fn copy_file(app: &AppHandle, s: &SftpSession, kind: &str, remote: &str, local: &Path) -> Res<()> {
    let name = if kind == "download" { local.file_name().map(|n| n.to_string_lossy().into_owned()) } else { remote.rsplit('/').next().map(str::to_owned) }
        .unwrap_or_default();
    let id = new_id();
    emit(app, "sftp:transfer", json!([id, { "kind": kind, "name": name, "state": "start" }]));
    let mut p = Progress { app, id: id.clone(), total: 0, done: 0, last: Instant::now() };
    let mut buf = vec![0u8; 256 * 1024];
    let r: Res<()> = async {
        if kind == "download" {
            p.total = s.metadata(remote).await.ok().and_then(|m| m.size).unwrap_or(0);
            let mut src = s.open(remote).await.map_err(sftp_err)?;
            let mut dst = tokio::fs::File::create(local).await.map_err(|e| e.to_string())?;
            loop {
                let n = src.read(&mut buf).await.map_err(|e| e.to_string())?;
                if n == 0 {
                    break;
                }
                dst.write_all(&buf[..n]).await.map_err(|e| e.to_string())?;
                p.add(n);
            }
            dst.flush().await.map_err(|e| e.to_string())?;
        } else {
            let mut src = tokio::fs::File::open(local).await.map_err(|e| e.to_string())?;
            p.total = src.metadata().await.map(|m| m.len()).unwrap_or(0);
            let mut dst = s.create(remote).await.map_err(sftp_err)?;
            loop {
                let n = src.read(&mut buf).await.map_err(|e| e.to_string())?;
                if n == 0 {
                    break;
                }
                dst.write_all(&buf[..n]).await.map_err(|e| e.to_string())?;
                p.add(n);
            }
            dst.shutdown().await.map_err(|e| e.to_string())?;
        }
        p.flush();
        Ok(())
    }
    .await;
    match &r {
        Ok(()) => emit(app, "sftp:transfer", json!([id, { "kind": kind, "name": name, "state": "done" }])),
        Err(e) => emit(app, "sftp:transfer", json!([id, { "kind": kind, "name": name, "state": "error", "error": e }])),
    }
    r
}

fn download_rec<'a>(app: &'a AppHandle, s: &'a SftpSession, remote: String, local: PathBuf, is_dir: bool) -> Pin<Box<dyn Future<Output = Res<usize>> + Send + 'a>> {
    Box::pin(async move {
        if !is_dir {
            copy_file(app, s, "download", &remote, &local).await?;
            return Ok(1);
        }
        std::fs::create_dir_all(&local).map_err(|e| e.to_string())?;
        let mut n = 0;
        for e in read_dir(s, &remote).await? {
            if e.typ == "link" {
                continue; // don't follow links when copying trees
            }
            n += download_rec(app, s, posix_join(&remote, &e.name), local.join(&e.name), e.typ == "dir").await?;
        }
        Ok(n)
    })
}

fn upload_rec<'a>(app: &'a AppHandle, s: &'a SftpSession, local: PathBuf, remote: String) -> Pin<Box<dyn Future<Output = Res<usize>> + Send + 'a>> {
    Box::pin(async move {
        let meta = std::fs::metadata(&local).map_err(|e| e.to_string())?;
        if !meta.is_dir() {
            copy_file(app, s, "upload", &remote, &local).await?;
            return Ok(1);
        }
        let _ = s.create_dir(remote.clone()).await; // may already exist
        let mut names: Vec<_> = std::fs::read_dir(&local).map_err(|e| e.to_string())?.filter_map(|e| e.ok()).map(|e| e.file_name()).collect();
        names.sort();
        let mut n = 0;
        for name in names {
            n += upload_rec(app, s, local.join(&name), posix_join(&remote, &name.to_string_lossy())).await?;
        }
        Ok(n)
    })
}

fn downloads_dir(app: &AppHandle) -> PathBuf {
    app.path().download_dir().or_else(|_| app.path().home_dir()).unwrap_or_default()
}

#[derive(serde::Deserialize)]
pub struct Item {
    name: String,
    #[serde(rename = "type")]
    typ: String,
}

#[tauri::command]
pub async fn sftp_download(app: AppHandle, state: State<'_, Arc<AppState>>, tab_id: String, dir: String, items: Vec<Item>) -> Res<usize> {
    if items.is_empty() {
        return Ok(0);
    }
    let dl = downloads_dir(&app);
    if items.len() == 1 && items[0].typ != "dir" {
        let name = items[0].name.clone();
        let d = app.dialog().file().set_title("Сохранить файл").set_directory(&dl).set_file_name(&name);
        let picked = tauri::async_runtime::spawn_blocking(move || d.blocking_save_file()).await.map_err(|e| e.to_string())?;
        let Some(path) = picked.and_then(|p| p.into_path().ok()) else { return Ok(0) };
        let remote = posix_join(&dir, &name);
        return with_sftp(&state, &tab_id, |s| async move { copy_file(&app, &s, "download", &remote, &path).await.map(|_| 1) }).await;
    }
    let d = app.dialog().file().set_title("Папка для сохранения").set_directory(&dl);
    let picked = tauri::async_runtime::spawn_blocking(move || d.blocking_pick_folder()).await.map_err(|e| e.to_string())?;
    let Some(target) = picked.and_then(|p| p.into_path().ok()) else { return Ok(0) };
    with_sftp(&state, &tab_id, |s| async move {
        let mut n = 0;
        for it in &items {
            n += download_rec(&app, &s, posix_join(&dir, &it.name), target.join(&it.name), it.typ == "dir").await?;
        }
        Ok(n)
    })
    .await
}

#[tauri::command]
pub async fn sftp_upload(app: AppHandle, state: State<'_, Arc<AppState>>, tab_id: String, dir: String, paths: Option<Vec<String>>, pick_dirs: Option<bool>) -> Res<usize> {
    let mut list: Vec<PathBuf> = paths.unwrap_or_default().into_iter().map(PathBuf::from).collect();
    if list.is_empty() {
        let dirs = pick_dirs.unwrap_or(false);
        let d = app.dialog().file().set_title(if dirs { "Выберите папки для загрузки" } else { "Выберите файлы для загрузки" });
        let picked = tauri::async_runtime::spawn_blocking(move || if dirs { d.blocking_pick_folders() } else { d.blocking_pick_files() })
            .await
            .map_err(|e| e.to_string())?;
        list = picked.unwrap_or_default().into_iter().filter_map(|p| p.into_path().ok()).collect();
        if list.is_empty() {
            return Ok(0);
        }
    }
    with_sftp(&state, &tab_id, |s| async move {
        let mut n = 0;
        for p in list {
            let name = p.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
            n += upload_rec(&app, &s, p.clone(), posix_join(&dir, &name)).await?;
        }
        Ok(n)
    })
    .await
}
