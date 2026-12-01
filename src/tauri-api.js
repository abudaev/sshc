'use strict';
// window.api on top of Tauri IPC: same interface the UI used with the Electron preload.

(() => {
  const { invoke } = window.__TAURI__.core;
  const { listen } = window.__TAURI__.event;

  // Event payloads are arrays of arguments: [tabId, data] -> cb(tabId, data)
  function on(event, cb) {
    const p = listen(event, (e) => cb(...(Array.isArray(e.payload) ? e.payload : [e.payload])));
    return () => p.then((unlisten) => unlisten());
  }

  // Commands whose callers expect { ok, result } / { ok: false, error }
  async function wrap(cmd, args) {
    try {
      return { ok: true, result: await invoke(cmd, args) };
    } catch (err) {
      return { ok: false, error: String(err && err.message ? err.message : err) };
    }
  }

  // Terminal input must arrive in order: one request in flight per tab, the rest is batched.
  const outgoing = new Map(); // tabId -> { buf, busy }
  function write(tabId, data) {
    let q = outgoing.get(tabId);
    if (!q) outgoing.set(tabId, (q = { buf: '', busy: false }));
    q.buf += data;
    flush(tabId, q);
  }
  function flush(tabId, q) {
    if (q.busy || !q.buf) return;
    const data = q.buf;
    q.buf = '';
    q.busy = true;
    invoke('ssh_write', { tabId, data }).catch(() => {}).finally(() => {
      q.busy = false;
      if (q.buf) flush(tabId, q);
      else outgoing.delete(tabId);
    });
  }

  const ua = navigator.userAgent;
  const platform = /Windows/.test(ua) ? 'win32' : /Mac/.test(ua) ? 'darwin' : 'linux';

  window.api = {
    platform,

    sessions: {
      list: () => invoke('sessions_list'),
      save: (session) => invoke('sessions_save', { session }),
      remove: (id) => invoke('sessions_delete', { id }),
      duplicate: (id) => invoke('sessions_duplicate', { id }),
      renameFolder: (from, to) => invoke('sessions_rename_folder', { from, to }),
      exportAll: () => invoke('sessions_export'),
      importFile: () => wrap('sessions_import'),
    },
    settings: {
      get: () => invoke('settings_get'),
      set: (patch) => invoke('settings_set', { patch }),
    },
    knownHosts: {
      list: () => invoke('known_hosts_list'),
      remove: (id) => invoke('known_hosts_remove', { id }),
    },
    pickKeyFile: () => invoke('pick_key_file'),
    clipboard: {
      read: () => invoke('clipboard_read'),
      write: (text) => invoke('clipboard_write', { text: String(text) }),
    },
    openExternal: (url) => invoke('open_external', { url }),

    // Files dragged from the OS: cb(type, paths, {x, y}) with type 'over' | 'drop' | 'leave'
    onFileDrop(cb) {
      const p = window.__TAURI__.webview.getCurrentWebview().onDragDropEvent((e) => {
        const d = e.payload;
        const ratio = window.devicePixelRatio || 1;
        const pos = d.position ? { x: d.position.x / ratio, y: d.position.y / ratio } : null;
        const type = d.type === 'enter' ? 'over' : d.type;
        cb(type, d.paths || [], pos);
      });
      return () => p.then((unlisten) => unlisten());
    },

    ssh: {
      connect: (tabId, target, size) => invoke('ssh_connect', { tabId, target, size: size || {} }),
      write,
      resize: (tabId, cols, rows) => invoke('ssh_resize', { tabId, cols, rows }).catch(() => {}),
      disconnect: (tabId) => invoke('ssh_disconnect', { tabId }),
      onData: (cb) => on('ssh:data', cb),
      onStatus: (cb) => on('ssh:status', cb),
      onReady: (cb) => on('ssh:ready', cb),
      onClosed: (cb) => on('ssh:closed', cb),
    },
    sftp: {
      list: (tabId, dir) => wrap('sftp_list', { tabId, dir }),
      mkdir: (tabId, path) => wrap('sftp_mkdir', { tabId, path }),
      rename: (tabId, from, to) => wrap('sftp_rename', { tabId, from, to }),
      remove: (tabId, path, isDir) => wrap('sftp_delete', { tabId, path, isDir: !!isDir }),
      download: (tabId, dir, items) => wrap('sftp_download', { tabId, dir, items }),
      upload: (tabId, dir, paths, pickDirs) => wrap('sftp_upload', { tabId, dir, paths: paths || null, pickDirs: !!pickDirs }),
      onProgress: (cb) => on('sftp:progress', cb),
      onTransfer: (cb) => on('sftp:transfer', cb),
    },
    // Storage for isolated modules (one file per module id)
    modules: {
      get: (id) => invoke('module_data_get', { id }),
      set: (id, data) => invoke('module_data_set', { id, data }),
    },
    // Yandex Music backend of the "volna" module (reached by the module only via the host bridge)
    ym: {
      authState: () => invoke('ym_auth_state'),
      authStart: () => invoke('ym_auth_start'),
      openDevicePage: () => invoke('ym_open_device_page'),
      authCancel: () => invoke('ym_auth_cancel'),
      logout: () => invoke('ym_logout'),
      waveTracks: (queue) => invoke('ym_wave_tracks', { queue: queue || null }),
      waveFeedback: ({ kind, trackId, batchId, played }) => invoke('ym_wave_feedback', { kind, trackId: trackId || null, batchId: batchId || null, played: played ?? null }),
      trackUrl: (trackId) => invoke('ym_track_url', { trackId }),
      trackRate: (trackId, action) => invoke('ym_track_rate', { trackId, action }),
      onAuthDone: (cb) => on('ym:auth-done', cb),
      onAuthError: (cb) => on('ym:auth-error', cb),
    },
    // web sites in the rail (src-tauri/src/sites.rs)
    sites: {
      list: () => invoke('sites_get'),
      save: (sites) => invoke('sites_set', { sites }),
      favicon: (url) => invoke('site_favicon', { url }),
      open: (o) => invoke('site_open', o),
      bounds: (label, r) => invoke('site_bounds', { label, x: r.x, y: r.y, w: r.w, h: r.h }),
      visible: (label, visible, focus = false) => invoke('site_visible', { label, visible, focus }),
      focusMain: () => invoke('site_focus_main'),
      nav: (label, action) => invoke('site_nav', { label, action }),
      close: (label) => invoke('site_close', { label }),
      reset: () => invoke('site_reset'),
      onCrashed: (cb) => on('site:crashed', cb),
      notificationClick: (label, id) => invoke('site_notification_click', { label, id }),
      onNewTab: (cb) => on('site:new-tab', cb),
      onTitle: (cb) => on('site:title', cb),
      onLoad: (cb) => on('site:load', cb),
      onNotify: (cb) => on('site:notify', cb),
      onDownload: (cb) => on('site:download', cb),
      onHotkey: (cb) => on('site:hotkey', cb),
    },
    // Bitwarden extension for the web modules (src-tauri/src/bitwarden.rs)
    bw: {
      status: () => invoke('bw_status'),
      install: () => invoke('bw_install'),
      remove: () => invoke('bw_remove'),
      open: (label, r) => invoke('bw_open', { label, x: r.x, y: r.y, w: r.w, h: r.h }),
      onProgress: (cb) => on('bw:progress', cb),
    },
    // VLESS VPN (src-tauri/src/vpn.rs)
    vpn: {
      get: () => invoke('vpn_get'),
      set: (o) => invoke('vpn_set', { link: o.link ?? null, mode: o.mode, modules: o.modules }),
      connect: (on) => invoke('vpn_connect', { on }),
      installCore: () => invoke('vpn_install_core'),
      test: () => invoke('vpn_test'),
      log: () => invoke('vpn_log'),
      onStatus: (cb) => on('vpn:status', cb),
      onProgress: (cb) => on('vpn:progress', cb),
    },
    // error log: <data>/logs/errors.log (src-tauri/src/logs.rs)
    logs: {
      error: (source, message) => invoke('log_error', { source, message: String(message) }).catch(() => {}),
      // debug lines are sent only while the debug log is on (set from logs.info / setDebug)
      debugOn: false,
      debug(source, message) {
        if (this.debugOn) invoke('log_debug', { source, message: String(message) }).catch(() => {});
      },
      async setDebug(on) {
        this.debugOn = await invoke('logs_debug_set', { on });
        return this.debugOn;
      },
      info: async () => {
        const i = await invoke('logs_info');
        window.api.logs.debugOn = !!i.debug;
        return i;
      },
      tail: (lines, file) => invoke('logs_tail', { lines: lines ?? null, file: file ?? null }),
      open: () => invoke('logs_open'),
      clear: () => invoke('logs_clear'),
    },
    bwEvents: { onCrashed: (cb) => on('bw:crashed', cb), onPopout: (cb) => on('bw:popout', cb) },
    onPrompt: (cb) => on('ui:prompt', cb),
    replyPrompt: (id, result) => invoke('prompt_reply', { id, result: result ?? null }),
  };
})();
