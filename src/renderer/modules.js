'use strict';
// App switcher (left rail) and host for isolated modules.
//
// A module is a separate web app under modules/<id>/ that runs in a sandboxed iframe
// (opaque origin: no access to this window, window.api, Tauri IPC or the client's storage).
// It talks to the host only through postMessage:
//   module -> host  { type: 'ready' }                       host: { type: 'init', theme, data }
//   module -> host  { type: 'save', data }                  host: { type: 'saved' } | { type: 'error', message }
//   module -> host  { type: 'call', callId, method, args }  host: { type: 'result', callId, ok, result | error }
//   module -> host  { type: 'player', state }               (modules with the "player" capability)
//   host -> module  { type: 'theme', theme } | { type: 'event', name, payload } | { type: 'player:cmd', cmd, value }
// "call" methods are granted per module through capabilities; everything else is refused.
// Plain data is stored by the backend in a file of its own per module.

const CAPABILITIES = {
  // Yandex Music backend (src-tauri/src/ymusic.rs)
  ym: {
    'ym.authState': () => api.ym.authState(),
    'ym.authStart': () => api.ym.authStart(),
    'ym.openDevicePage': () => api.ym.openDevicePage(),
    'ym.authCancel': () => api.ym.authCancel(),
    'ym.logout': () => api.ym.logout(),
    'ym.waveTracks': (a) => api.ym.waveTracks(str(a.queue)),
    'ym.waveFeedback': (a) => api.ym.waveFeedback({ kind: str(a.kind), trackId: str(a.trackId), batchId: str(a.batchId), played: Number(a.played) || null }),
    'ym.trackUrl': (a) => api.ym.trackUrl(str(a.trackId)),
    'ym.trackRate': (a) => api.ym.trackRate(str(a.trackId), str(a.action)),
  },
  // opening links from a module in the system browser
  links: {
    'links.open': (a) => {
      const url = typeof a.url === 'string' ? a.url.slice(0, 2000) : '';
      if (!/^(https?:\/\/|mailto:)/i.test(url)) throw new Error('Можно открывать только http(s) и mailto ссылки');
      return api.openExternal(url);
    },
  },
};
const str = (v) => (typeof v === 'string' ? v.slice(0, 200) : null);

const MODULES = [
  { id: 'todo', title: 'Задачи', icon: 'kanban', src: 'modules/todo/index.html', caps: [] },
  { id: 'notes', title: 'Заметки', icon: 'notebook', src: 'modules/notes/index.html', caps: ['links'] },
  { id: 'volna', title: 'Волна', icon: 'music', src: 'modules/volna/index.html', caps: ['ym', 'player'], allow: 'autoplay; clipboard-write' },
];

const Modules = {
  active: 'ssh',
  frames: new Map(), // id -> iframe

  async init() {
    await api.logs.info().catch(() => {}); // learns whether the debug log is on
    api.logs.debug('app', `интерфейс загружен, ${innerWidth}x${innerHeight}, dpr ${devicePixelRatio}`);
    // the interface itself stalls (long task in the main page): note how long
    let last = performance.now();
    setInterval(() => {
      const now = performance.now();
      const lag = now - last - 1000;
      if (lag > 1500) api.logs.debug('lag', `интерфейс не отвечал ${Math.round(lag)} мс (модуль ${this.active})`);
      last = now;
    }, 1000);
    document.addEventListener('visibilitychange', () => api.logs.debug('app', 'окно ' + (document.hidden ? 'свёрнуто' : 'развёрнуто')));
    // uncaught errors of the interface go to the error log
    window.addEventListener('error', (e) => api.logs.error('ui', `${e.message} (${(e.filename || '').split('/').pop()}:${e.lineno})`));
    window.addEventListener('unhandledrejection', (e) => api.logs.error('ui', 'Promise: ' + (e.reason && e.reason.stack ? e.reason.stack.split('\n').slice(0, 3).join(' ') : e.reason)));
    this.buttons = new Map();
    window.addEventListener('message', (e) => this.onMessage(e));
    document.addEventListener('keydown', (e) => {
      // Ctrl+Alt+1..9 switches apps (inside a site the injected shim forwards it)
      if (e.ctrlKey && e.altKey && /^Digit[1-9]$/.test(e.code)) {
        e.preventDefault();
        this.showIndex(Number(e.code.slice(5)) - 1);
      }
    });
    // backend events for modules that hold the matching capability
    api.ym.onAuthDone((account) => this.emit('ym', 'ym:auth-done', account));
    api.ym.onAuthError((msg) => this.emit('ym', 'ym:auth-error', msg));

    MiniPlayer.init();
    Tray.init();
    Vpn.init();
    await Sites.init();
    await Bitwarden.init();
    this.renderRail();
    const saved = localStorage.getItem('activeApp');
    this.show(this.exists(saved) ? saved : 'ssh');
  },

  // ssh, modules, then web sites
  items() {
    return [
      { id: 'ssh', title: 'Терминал', icon: 'terminal' },
      ...MODULES,
      { id: 'site:browser', title: 'Браузер', icon: 'globe' },
      { id: 'bitwarden', title: 'Bitwarden', icon: 'vault' },
      ...Sites.list.map((s) => ({ id: 'site:' + s.id, title: s.name, site: s })),
    ];
  },

  exists(id) {
    return !!id && this.items().some((m) => m.id === id);
  },

  showIndex(i) {
    const m = this.items()[i];
    if (m) this.show(m.id);
  },

  renderRail() {
    const items = this.items();
    this.buttons = new Map();
    const button = (m, i) => {
      const b = h('button', {
        class: cx('rail-btn', m.site && 'site'),
        title: i < 9 ? `${m.title} (Ctrl+Alt+${i + 1})` : m.title,
        'aria-label': m.title,
        onclick: () => this.show(m.id),
        oncontextmenu: m.site ? (e) => {
          e.preventDefault();
          Sites.railMenu(m.site, e.clientX, e.clientY);
        } : null,
      }, m.site ? SiteIcon(m.site, 22) : Icon(m.icon), h('span', { class: 'rail-badge', hidden: true }),
        m.site?.vpn ? h('span', { class: 'rail-vpn', title: 'Через VPN' }, Icon('vpn')) : null);
      this.buttons.set(m.id, b);
      return b;
    };
    const fixed = items.filter((m) => !m.site);
    const sites = items.filter((m) => m.site);
    $('#rail').replaceChildren(
      ...fixed.map((m) => button(m, items.indexOf(m))),
      h('div', { class: 'rail-sep', role: 'separator' }),
      h('div', { class: 'rail-sites c-scroll' }, ...sites.map((m) => button(m, items.indexOf(m)))),
      h('button', { class: 'rail-btn rail-add', title: 'Добавить сайт', 'aria-label': 'Добавить сайт', onclick: () => Sites.editor(null) }, Icon('plus')));
    if (!this.exists(this.active)) this.active = 'ssh';
    this.markActive();
    this.renderBadges();
    MiniPlayer.render();
  },

  markActive() {
    for (const [mid, b] of this.buttons) {
      b.classList.toggle('active', mid === this.active);
      b.setAttribute('aria-current', mid === this.active ? 'page' : 'false');
    }
  },

  // unread notifications (or a count from the page title) on the rail buttons
  renderBadges() {
    if (!this.buttons) return;
    for (const [id, b] of this.buttons) {
      const badge = b.querySelector('.rail-badge');
      if (!badge) continue;
      let n = typeof Tray !== 'undefined' ? Tray.unread(id) : 0;
      if (id.startsWith('site:')) n = Math.max(n, Sites.titleBadge(id.slice(5)));
      badge.hidden = n === 0;
      badge.classList.toggle('dot', n < 0);
      badge.textContent = n > 0 ? (n > 99 ? '99+' : String(n)) : '';
    }
  },

  def(id) {
    return MODULES.find((m) => m.id === id);
  },

  can(id, cap) {
    const d = this.def(id);
    return !!d && d.caps.includes(cap);
  },

  // Starts a module (once) without switching to it; it keeps running while hidden.
  ensure(id) {
    let frame = this.frames.get(id);
    if (frame) return frame;
    const def = this.def(id);
    frame = h('iframe', {
      class: 'module-frame',
      src: def.src,
      title: def.title,
      sandbox: 'allow-scripts allow-forms',
      allow: def.allow || null,
      referrerpolicy: 'no-referrer',
    });
    frame.hidden = true;
    this.frames.set(id, frame);
    $('#module-host').append(frame);
    return frame;
  },

  show(id) {
    api.logs.debug('module', `show ${id} (было ${this.active})`);
    if (!this.exists(id)) id = 'ssh';
    const wasSite = this.active.startsWith('site:');
    this.active = id;
    localStorage.setItem('activeApp', id);
    this.markActive();
    const isSsh = id === 'ssh';
    const site = id.startsWith('site:') ? id.slice(5) : null;
    const native = !!site || id === 'bitwarden'; // shown in native webviews
    document.body.dataset.app = isSsh ? 'ssh' : native ? 'site' : 'module';
    $('#shell').hidden = !isSsh;
    $('#module-host').hidden = isSsh;
    for (const [mid, f] of this.frames) f.hidden = mid !== id;
    Sites.show(site);
    Bitwarden.view.hidden = id !== 'bitwarden';
    Bitwarden.sync(id === 'bitwarden');
    if (typeof Tray !== 'undefined') Tray.markRead(id);
    MiniPlayer.render();
    if (native) return;
    // keyboard focus back from a native site webview
    if (wasSite) api.sites.focusMain().catch(() => {});
    if (isSsh) {
      requestAnimationFrame(() => {
        Tabs.fitActive();
        Tabs.active?.term.focus();
      });
      return;
    }
    const frame = this.ensure(id);
    frame.hidden = false;
    frame.focus();
  },

  idOfSource(source) {
    for (const [id, f] of this.frames) if (f.contentWindow === source) return id;
    return null;
  },

  post(id, msg) {
    const f = this.frames.get(id);
    // the sandboxed frame has an opaque origin, so '*' is the only possible target
    if (f && f.contentWindow) f.contentWindow.postMessage(msg, '*');
  },

  emit(cap, name, payload) {
    for (const id of this.frames.keys()) if (this.can(id, cap)) this.post(id, { type: 'event', name, payload });
  },

  async onMessage(e) {
    const id = this.idOfSource(e.source);
    if (!id) return; // not one of our module frames
    const msg = e.data;
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === 'call') return this.onCall(id, msg);
    // Ctrl+Alt+1..9 pressed inside a module frame
    if (msg.type === 'key') {
      if (/^[1-9]$/.test(String(msg.key))) this.showIndex(Number(msg.key) - 1);
      return;
    }
    if (msg.type === 'player') {
      if (this.can(id, 'player')) MiniPlayer.update(id, msg.state);
      return;
    }
    try {
      if (msg.type === 'ready') {
        const data = await api.modules.get(id);
        this.post(id, { type: 'init', theme: document.documentElement.dataset.theme, data });
      } else if (msg.type === 'save') {
        await api.modules.set(id, msg.data ?? null);
        this.post(id, { type: 'saved' });
      }
    } catch (err) {
      this.post(id, { type: 'error', message: String(err && err.message ? err.message : err) });
    }
  },

  async onCall(id, msg) {
    const callId = msg.callId;
    const method = typeof msg.method === 'string' ? msg.method : '';
    const cap = method.split('.')[0];
    const fn = this.can(id, cap) && CAPABILITIES[cap] && Object.hasOwn(CAPABILITIES[cap], method) ? CAPABILITIES[cap][method] : null;
    if (!fn) return this.post(id, { type: 'result', callId, ok: false, error: `Модулю недоступен метод ${method}` });
    try {
      const result = await fn(msg.args && typeof msg.args === 'object' ? msg.args : {});
      this.post(id, { type: 'result', callId, ok: true, result: result ?? null });
    } catch (err) {
      const message = String(err && err.message ? err.message : err);
      api.logs.error('module.' + id, `${method}: ${message}`);
      this.post(id, { type: 'result', callId, ok: false, error: message });
    }
  },

  // called by the client when its theme changes
  broadcastTheme() {
    for (const id of this.frames.keys()) this.post(id, { type: 'theme', theme: document.documentElement.dataset.theme });
  },
};

// ---------------------------------------------------------------- mini player
// Floating player over every app, driven by a module with the "player" capability.

const MiniPlayer = {
  source: null, // module id that reports playback
  state: null,
  receivedAt: 0,

  init() {
    this.btnPlay = IconButton({ icon: 'play', title: 'Играть', onClick: () => this.cmd('toggle') });
    this.btnLike = IconButton({ icon: 'heart', size: 'sm', title: 'Нравится', onClick: () => this.cmd('like') });
    this.cover = h('img', { class: 'mp-cover', alt: '' });
    this.title = h('div', { class: 'mp-title' });
    this.artist = h('div', { class: 'mp-artist' });
    this.fill = h('div', { class: 'mp-fill' });
    this.el = h('div', { id: 'mini-player', class: 'c-card', role: 'region', 'aria-label': 'Мини-плеер', hidden: true },
      h('div', { class: 'mp-main' },
        h('button', { class: 'mp-cover-btn', title: 'Открыть Волну', 'aria-label': 'Открыть Волну', onclick: () => this.openSource() }, this.cover),
        h('div', { class: 'mp-meta' }, this.title, this.artist),
        h('div', { class: 'mp-tools' },
          IconButton({ icon: 'maximize', size: 'sm', title: 'Открыть Волну', onClick: () => this.openSource() }),
          IconButton({ icon: 'minimize', size: 'sm', title: 'Свернуть', onClick: () => this.setCollapsed(true) }))),
      h('div', { class: 'mp-controls' },
        IconButton({ icon: 'ban', size: 'sm', title: 'Не нравится', onClick: () => this.cmd('dislike') }),
        IconButton({ icon: 'prev', title: 'Предыдущий', onClick: () => this.cmd('prev') }),
        this.btnPlay,
        IconButton({ icon: 'next', title: 'Следующий', onClick: () => this.cmd('next') }),
        this.btnLike),
      h('div', { class: 'mp-progress' }, this.fill));
    // collapsed form: a round button with the cover; click expands
    this.pill = h('button', { id: 'mini-pill', title: 'Развернуть мини-плеер', 'aria-label': 'Развернуть мини-плеер', hidden: true, onclick: () => !this.dragMoved && this.setCollapsed(false) },
      h('img', { class: 'mp-cover', alt: '' }), h('span', { class: 'mp-pill-state' }));
    document.body.append(this.el, this.pill);
    // compact form in the taskbar, used while a web site is on screen
    this.dockCover = h('img', { class: 'mp-cover', alt: '' });
    this.dockTitle = h('button', { class: 'dock-title', title: 'Открыть Волну', onclick: () => this.openSource() });
    this.dockPlay = IconButton({ icon: 'play', size: 'sm', title: 'Играть', onClick: () => this.cmd('toggle') });
    this.dock = h('div', { id: 'mp-dock', hidden: true },
      this.dockCover, this.dockTitle,
      IconButton({ icon: 'prev', size: 'sm', title: 'Предыдущий', onClick: () => this.cmd('prev') }),
      this.dockPlay,
      IconButton({ icon: 'next', size: 'sm', title: 'Следующий', onClick: () => this.cmd('next') }));
    $('#tray').prepend(this.dock);

    this.collapsed = localStorage.getItem('miniCollapsed') === '1';
    this.pos = JSON.parse(localStorage.getItem('miniPos') || 'null') || { right: 20, bottom: 52 };
    this.makeDraggable(this.el);
    this.makeDraggable(this.pill);
    window.addEventListener('resize', () => this.place());
    setInterval(() => this.tick(), 500);

    if ('mediaSession' in navigator) {
      const ms = navigator.mediaSession;
      ms.setActionHandler('play', () => this.cmd('play'));
      ms.setActionHandler('pause', () => this.cmd('pause'));
      ms.setActionHandler('nexttrack', () => this.cmd('next'));
      ms.setActionHandler('previoustrack', () => this.cmd('prev'));
    }
  },

  cmd(cmd, value) {
    if (this.source) Modules.post(this.source, { type: 'player:cmd', cmd, value });
  },

  openSource() {
    if (this.source) Modules.show(this.source);
  },

  setCollapsed(v) {
    this.collapsed = v;
    localStorage.setItem('miniCollapsed', v ? '1' : '');
    this.render();
  },

  // state from the module is untrusted: keep only expected fields and safe values
  update(id, raw) {
    if (!raw || typeof raw !== 'object' || !raw.track) {
      this.state = null;
      this.source = id;
      return this.render();
    }
    const t = raw.track;
    const s = (v, n = 300) => (typeof v === 'string' ? v.slice(0, n) : '');
    const cover = s(t.cover, 500);
    this.source = id;
    this.state = {
      title: s(t.title),
      artists: s(t.artists),
      cover: /^https:\/\/[a-z0-9.-]+\.yandex\.net\//i.test(cover) ? cover : '',
      liked: !!t.liked,
      playing: !!raw.playing,
      position: Math.max(0, Number(raw.position) || 0),
      duration: Math.max(0, Number(raw.duration) || 0),
    };
    this.receivedAt = performance.now();
    this.render();
  },

  tick() {
    if (this.state && this.state.playing && !this.el.hidden) this.renderProgress();
  },

  renderProgress() {
    const st = this.state;
    if (!st) return;
    const pos = st.position + (st.playing ? (performance.now() - this.receivedAt) / 1000 : 0);
    this.fill.style.width = st.duration ? Math.min(100, (pos / st.duration) * 100) + '%' : '0%';
  },

  render() {
    const st = this.state;
    // over a web site the floating player would be under its native webview: dock it in the tray
    const overSite = document.body.dataset.app === 'site';
    const show = !!st && Modules.active !== this.source && !overSite;
    this.el.hidden = !show || this.collapsed;
    this.pill.hidden = !show || !this.collapsed;
    this.dock.hidden = !st || !overSite;
    if ('mediaSession' in navigator) {
      navigator.mediaSession.metadata = st ? new MediaMetadata({ title: st.title, artist: st.artists, album: 'Моя волна', artwork: st.cover ? [{ src: st.cover, sizes: '400x400' }] : [] }) : null;
      navigator.mediaSession.playbackState = st ? (st.playing ? 'playing' : 'paused') : 'none';
    }
    // rail shows that music is playing even when the player is hidden
    const railBtn = Modules.buttons && this.source && Modules.buttons.get(this.source);
    if (railBtn) railBtn.classList.toggle('playing', !!(st && st.playing));
    if (!st) return;

    this.title.textContent = st.title;
    this.title.title = st.title;
    this.artist.textContent = st.artists;
    for (const img of [this.cover, this.pill.querySelector('img')]) {
      if (st.cover) img.src = st.cover;
      else img.removeAttribute('src');
    }
    this.btnPlay.replaceChildren(Icon(st.playing ? 'pause' : 'play'));
    this.dockPlay.replaceChildren(Icon(st.playing ? 'pause' : 'play'));
    this.dockPlay.title = st.playing ? 'Пауза' : 'Играть';
    this.dockTitle.textContent = st.artists ? `${st.title} — ${st.artists}` : st.title;
    if (st.cover) this.dockCover.src = st.cover;
    else this.dockCover.removeAttribute('src');
    this.btnPlay.title = st.playing ? 'Пауза' : 'Играть';
    this.btnLike.classList.toggle('liked', st.liked);
    this.btnLike.title = st.liked ? 'Убрать из понравившихся' : 'Нравится';
    this.pill.classList.toggle('playing', st.playing);
    this.renderProgress();
    this.place();
  },

  // position is kept as distance from the right/bottom edges, clamped into the window
  place() {
    for (const node of [this.el, this.pill]) {
      if (node.hidden) continue;
      const w = node.offsetWidth, hgt = node.offsetHeight;
      const right = Math.max(8, Math.min(window.innerWidth - w - 8, this.pos.right));
      const bottom = Math.max(8, Math.min(window.innerHeight - hgt - 8, this.pos.bottom));
      node.style.right = right + 'px';
      node.style.bottom = bottom + 'px';
    }
  },

  makeDraggable(node) {
    node.addEventListener('pointerdown', (e) => {
      if (e.button !== 0 || (node === this.el && e.target.closest('button'))) return;
      const start = { x: e.clientX, y: e.clientY, right: this.pos.right, bottom: this.pos.bottom };
      this.dragMoved = false;
      node.setPointerCapture(e.pointerId);
      const move = (ev) => {
        const dx = ev.clientX - start.x, dy = ev.clientY - start.y;
        if (!this.dragMoved && Math.hypot(dx, dy) < 4) return;
        this.dragMoved = true;
        node.classList.add('dragging');
        this.pos = { right: start.right - dx, bottom: start.bottom - dy };
        this.place();
      };
      const up = () => {
        node.removeEventListener('pointermove', move);
        node.removeEventListener('pointerup', up);
        node.removeEventListener('pointercancel', up);
        node.classList.remove('dragging');
        if (this.dragMoved) localStorage.setItem('miniPos', JSON.stringify(this.pos));
        setTimeout(() => (this.dragMoved = false), 0);
      };
      node.addEventListener('pointermove', move);
      node.addEventListener('pointerup', up);
      node.addEventListener('pointercancel', up);
    });
  },
};
