'use strict';
// Volna module for SSHC: sign-in with Yandex ID (device code), My Wave and the player.
// Runs in a sandboxed frame. Everything outside it goes through the host bridge
// (src/renderer/modules.js): "ym.*" calls, events, and the mini player protocol.

const Bridge = {
  seq: 0,
  pending: new Map(),
  handlers: {},

  init() {
    window.addEventListener('message', (e) => {
      if (e.source !== window.parent) return;
      const m = e.data || {};
      if (m.type === 'result') {
        const p = this.pending.get(m.callId);
        if (!p) return;
        this.pending.delete(m.callId);
        if (m.ok) p.resolve(m.result);
        else p.reject(new Error(m.error));
      } else if (m.type === 'event') this.handlers[m.name]?.(m.payload);
      else if (m.type === 'init' || m.type === 'theme') {
        setTheme(m.theme);
        if (m.type === 'init' && m.data && Number.isFinite(m.data.volume)) Player.setVolume(m.data.volume);
      }
      else if (m.type === 'player:cmd') Player.command(m.cmd, m.value);
    });
    window.parent.postMessage({ type: 'ready' }, '*');
  },

  call(method, args) {
    return new Promise((resolve, reject) => {
      const callId = ++this.seq;
      this.pending.set(callId, { resolve, reject });
      window.parent.postMessage({ type: 'call', callId, method, args: args || {} }, '*');
    });
  },
};

function setTheme(theme) {
  document.documentElement.dataset.theme = theme === 'dark' ? 'dark' : 'light';
}

// Same names as in the standalone app, mapped onto the host's "ym.*" calls
const METHODS = {
  auth_state: 'ym.authState', auth_start: 'ym.authStart', auth_cancel: 'ym.authCancel', logout: 'ym.logout',
  open_url: 'ym.openDevicePage', wave_tracks: 'ym.waveTracks', wave_feedback: 'ym.waveFeedback',
  track_url: 'ym.trackUrl', track_rate: 'ym.trackRate',
};
const invoke = (cmd, args) => Bridge.call(METHODS[cmd], args);
const EVENTS = { 'auth:done': 'ym:auth-done', 'auth:error': 'ym:auth-error' };
const listen = (name, cb) => (Bridge.handlers[EVENTS[name]] = (payload) => cb({ payload }));
const $ = (s) => document.querySelector(s);
const UNAUTHORIZED = 'UNAUTHORIZED';

function fmt(sec) {
  if (!isFinite(sec) || sec < 0) sec = 0;
  const m = Math.floor(sec / 60), s = Math.floor(sec % 60);
  return `${m}:${String(s).padStart(2, '0')}`;
}
const artistsOf = (t) => (t.artists && t.artists.length ? t.artists.join(', ') : 'Неизвестный исполнитель');
const feedbackId = (t) => (t.albumId ? `${t.id}:${t.albumId}` : t.id);

function errorText(e) {
  return String(e && e.message ? e.message : e);
}

// ---------------------------------------------------------------- sign in

const Auth = {
  init() {
    $('#btn-login').onclick = () => this.start();
    $('#btn-login-cancel').onclick = () => this.cancel();
    $('#btn-open-device').onclick = () => invoke('open_url');
    const copy = () => {
      navigator.clipboard.writeText(this.code || '').then(() => {
        $('#btn-copy-code').textContent = 'Скопировано';
        setTimeout(() => ($('#btn-copy-code').textContent = 'Скопировать код'), 1500);
      });
    };
    $('#btn-copy-code').onclick = copy;
    $('#user-code').onclick = copy;
    $('#btn-logout').onclick = () => this.logout();

    listen('auth:done', (e) => App.signedIn(e.payload));
    listen('auth:error', (e) => {
      this.showStart();
      this.error(e.payload);
    });
  },

  show() {
    $('#app').hidden = true;
    $('#login').hidden = false;
    this.showStart();
  },

  showStart() {
    $('#login-start').hidden = false;
    $('#login-code').hidden = true;
    $('#btn-login').disabled = false;
  },

  error(msg) {
    $('#login-error').hidden = !msg;
    $('#login-error').textContent = msg || '';
  },

  async start() {
    this.error('');
    $('#btn-login').disabled = true;
    try {
      const r = await invoke('auth_start');
      this.code = r.userCode;
      this.url = r.verificationUrl;
      $('#user-code').textContent = r.userCode;
      $('#btn-open-device').textContent = 'Открыть ' + r.verificationUrl.replace(/^https?:\/\//, '').replace(/\/$/, '');
      $('#login-start').hidden = true;
      $('#login-code').hidden = false;
    } catch (e) {
      this.showStart();
      this.error(errorText(e));
    }
  },

  cancel() {
    invoke('auth_cancel');
    this.showStart();
  },

  async logout() {
    Player.stop();
    await invoke('logout');
    this.show();
  },
};

// ---------------------------------------------------------------- wave queue + player

const audio = new Audio();
audio.preload = 'auto';

const Player = {
  queue: [],
  index: -1,
  batchId: null,
  started: false, // radioStarted was sent
  played: 0, // seconds actually listened for the current track
  lastTime: 0,
  loadingMore: false,
  switching: 0, // generation of the current track switch
  seeking: false,

  get current() {
    return this.queue[this.index] || null;
  },

  init() {
    $('#wave-play').onclick = () => this.toggle();
    $('#btn-play').onclick = () => this.toggle();
    $('#btn-next').onclick = () => this.next();
    $('#btn-prev').onclick = () => this.prev();
    $('#btn-like').onclick = () => this.like();
    $('#btn-dislike').onclick = () => this.dislike();

    const seek = $('#seek');
    seek.addEventListener('input', () => {
      this.seeking = true;
      setFill(seek);
      $('#t-cur').textContent = fmt((seek.value / 1000) * (audio.duration || 0));
    });
    seek.addEventListener('change', () => {
      if (audio.duration) audio.currentTime = (seek.value / 1000) * audio.duration;
      this.lastTime = audio.currentTime;
      this.seeking = false;
    });

    const vol = $('#volume');
    // the sandbox has no localStorage: settings live in the module's data file on the host
    this.setVolume(80);
    vol.addEventListener('input', () => {
      audio.volume = vol.value / 100;
      audio.muted = false;
      setFill(vol);
      clearTimeout(this.saveTimer);
      this.saveTimer = setTimeout(() => window.parent.postMessage({ type: 'save', data: { volume: Number(vol.value) } }, '*'), 400);
      this.renderMute();
    });
    $('#btn-mute').onclick = () => {
      audio.muted = !audio.muted;
      this.renderMute();
    };

    audio.addEventListener('timeupdate', () => {
      const d = audio.currentTime - this.lastTime;
      if (d > 0 && d < 2) this.played += d; // count only real listening, not seeks
      this.lastTime = audio.currentTime;
      this.renderProgress();
    });
    audio.addEventListener('loadedmetadata', () => this.renderProgress());
    audio.addEventListener('play', () => this.renderState());
    audio.addEventListener('pause', () => this.renderState());
    audio.addEventListener('ended', () => this.onEnded());
    audio.addEventListener('error', () => this.onAudioError());

    document.addEventListener('keydown', (e) => {
      if (e.target.closest('input, textarea') && e.target.type !== 'range') return;
      if ($('#app').hidden) return;
      if (e.code === 'Space') {
        e.preventDefault();
        this.toggle();
      } else if (e.code === 'ArrowRight' && e.ctrlKey) this.next();
      else if (e.code === 'ArrowLeft' && e.ctrlKey) this.prev();
    });
  },

  // Feedback for the recommender; failures must not break playback.
  feedback(kind, track, played) {
    invoke('wave_feedback', {
      kind,
      trackId: track ? feedbackId(track) : null,
      batchId: this.batchId,
      played: played ?? null,
    }).catch((e) => handleError(e, true));
  },

  async loadTracks(queueId) {
    const r = await invoke('wave_tracks', { queue: queueId || null });
    if (r.batchId) this.batchId = r.batchId;
    const known = new Set(this.queue.map((t) => t.id));
    const fresh = r.tracks.filter((t) => !known.has(t.id));
    this.queue.push(...fresh);
    return fresh.length;
  },

  async loadMore() {
    if (this.loadingMore || !this.current) return;
    this.loadingMore = true;
    try {
      await this.loadTracks(this.current.id);
      renderUpNext();
    } catch (e) {
      handleError(e, true);
    } finally {
      this.loadingMore = false;
    }
  },

  async toggle(forcePlay) {
    if (!this.current) return this.startWave();
    if (audio.paused || forcePlay) {
      try {
        await audio.play();
      } catch {
        // the direct link expires after a while: get a fresh one and continue from the same spot
        await this.reload(audio.currentTime);
      }
    } else audio.pause();
  },

  async startWave() {
    $('#wave').classList.add('loading');
    try {
      if (!this.queue.length) await this.loadTracks();
      if (!this.queue.length) throw new Error('Моя волна не вернула треков, попробуйте позже');
      if (!this.started) {
        this.started = true;
        this.feedback('radioStarted');
      }
      await this.play(0);
    } catch (e) {
      handleError(e);
    } finally {
      $('#wave').classList.remove('loading');
    }
  },

  // Leaves the current track (skip or finish) and starts track i.
  async play(i, how = 'skip') {
    const prev = this.current;
    if (prev && i !== this.index && how === 'skip' && !audio.ended) this.feedback('skip', prev, this.played);
    if (i < 0 || i >= this.queue.length) return;
    const gen = ++this.switching;
    this.index = i;
    this.played = 0;
    this.lastTime = 0;
    audio.pause();
    renderTrack();
    renderUpNext();
    if (this.index >= this.queue.length - 2) this.loadMore();
    try {
      const url = await invoke('track_url', { trackId: this.current.id });
      if (gen !== this.switching) return; // user switched again meanwhile
      audio.src = url;
      await audio.play();
      this.feedback('trackStarted', this.current);
      hideError();
    } catch (e) {
      if (gen !== this.switching) return;
      if (errorText(e) === UNAUTHORIZED) return handleError(e);
      // unavailable track: show why and move on
      showError(`${this.current.title}: ${errorText(e)}`);
      setTimeout(() => gen === this.switching && this.play(this.index + 1, 'error'), 1500);
    }
  },

  async reload(at) {
    const t = this.current;
    if (!t) return;
    const gen = ++this.switching;
    try {
      const url = await invoke('track_url', { trackId: t.id });
      if (gen !== this.switching) return;
      audio.src = url;
      audio.addEventListener('loadedmetadata', () => {
        if (at) audio.currentTime = at;
        this.lastTime = audio.currentTime;
      }, { once: true });
      await audio.play();
    } catch (e) {
      handleError(e);
    }
  },

  async next() {
    if (!this.current) return this.startWave();
    if (this.index + 1 >= this.queue.length) {
      await this.loadMore();
      if (this.index + 1 >= this.queue.length) return;
    }
    this.play(this.index + 1);
  },

  prev() {
    if (!this.current) return;
    if (audio.currentTime > 5 || this.index === 0) {
      audio.currentTime = 0;
      this.lastTime = 0;
      return;
    }
    this.play(this.index - 1);
  },

  onEnded() {
    const t = this.current;
    if (t) this.feedback('trackFinished', t, this.played || audio.duration);
    this.next();
  },

  onAudioError() {
    // expired link during playback: refresh it; otherwise skip the broken track
    if (!this.current || !audio.src) return;
    const at = audio.currentTime;
    if (!this.retried) {
      this.retried = true;
      this.reload(at).finally(() => setTimeout(() => (this.retried = false), 5000));
    } else this.next();
  },

  async like() {
    const t = this.current;
    if (!t) return;
    const was = t.liked;
    t.liked = !was;
    renderLike();
    try {
      await invoke('track_rate', { trackId: feedbackId(t), action: was ? 'unlike' : 'like' });
    } catch (e) {
      t.liked = was;
      renderLike();
      handleError(e);
    }
  },

  async dislike() {
    const t = this.current;
    if (!t) return;
    invoke('track_rate', { trackId: feedbackId(t), action: 'dislike' }).catch((e) => handleError(e, true));
    this.next(); // sends "skip" for the disliked track
  },

  stop() {
    this.switching++;
    audio.pause();
    audio.removeAttribute('src');
    audio.load();
    this.queue = [];
    this.index = -1;
    this.batchId = null;
    this.started = false;
    renderTrack();
    renderUpNext();
  },

  setVolume(v) {
    const vol = $('#volume');
    vol.value = Math.max(0, Math.min(100, Number(v)));
    audio.volume = vol.value / 100;
    setFill(vol);
  },

  // commands from the host's mini player
  command(cmd, value) {
    if (cmd === 'toggle') this.toggle();
    else if (cmd === 'play') this.toggle(true);
    else if (cmd === 'pause') audio.pause();
    else if (cmd === 'next') this.next();
    else if (cmd === 'prev') this.prev();
    else if (cmd === 'like') this.like();
    else if (cmd === 'dislike') this.dislike();
    else if (cmd === 'seek' && audio.duration && Number.isFinite(value)) audio.currentTime = Math.max(0, Math.min(audio.duration, value));
  },

  renderState() {
    const playing = !audio.paused && !!this.current;
    $('#wave').classList.toggle('playing', playing);
    $('#player').classList.toggle('playing', playing);
    $('#btn-play').title = playing ? 'Пауза' : 'Играть';
    $('#wave-play').setAttribute('aria-label', playing ? 'Пауза' : 'Слушать Мою волну');
    Wave.setActive(playing);
    report();
  },

  renderProgress() {
    const d = audio.duration || (this.current ? this.current.durationMs / 1000 : 0);
    $('#t-dur').textContent = fmt(d);
    if (this.seeking) return;
    $('#t-cur').textContent = fmt(audio.currentTime);
    const seek = $('#seek');
    seek.value = d ? Math.round((audio.currentTime / d) * 1000) : 0;
    setFill(seek);
  },

  renderMute() {
    $('#btn-mute use').setAttribute('href', audio.muted || audio.volume === 0 ? '#i-muted' : '#i-volume');
  },
};

function setFill(range) {
  const pct = ((range.value - range.min) / (range.max - range.min)) * 100;
  range.style.setProperty('--fill', pct + '%');
}

function renderLike() {
  const t = Player.current;
  const on = !!(t && t.liked);
  $('#btn-like').classList.toggle('on', on);
  $('#btn-like use').setAttribute('href', on ? '#i-heart-fill' : '#i-heart');
  $('#btn-like').title = on ? 'Убрать из понравившихся' : 'Нравится';
  report();
}

// Playback state for the host's mini player
function report() {
  const t = Player.current;
  window.parent.postMessage({
    type: 'player',
    state: t ? {
      track: { title: t.title, artists: artistsOf(t), cover: t.cover || '', liked: !!t.liked },
      playing: !audio.paused,
      position: audio.currentTime || 0,
      duration: audio.duration || t.durationMs / 1000 || 0,
    } : null,
  }, '*');
}
let lastReport = 0;
audio.addEventListener('timeupdate', () => {
  const now = Date.now();
  if (now - lastReport > 2000) {
    lastReport = now;
    report();
  }
});
audio.addEventListener('seeked', () => report());

function renderTrack() {
  const t = Player.current;
  $('#player').classList.toggle('empty', !t);
  $('#p-title').textContent = t ? t.title : 'Ничего не играет';
  $('#p-artist').textContent = t ? artistsOf(t) : 'Включите Мою волну';
  const img = $('#p-cover');
  if (t && t.cover) img.src = t.cover;
  else img.removeAttribute('src');
  $('#btn-prev').disabled = !t;

  const now = $('#wave-now');
  if (t) {
    const title = document.createElement('span');
    title.className = 't';
    title.textContent = t.title;
    const artist = document.createElement('span');
    artist.className = 'a';
    artist.textContent = artistsOf(t);
    now.replaceChildren(title, artist);
  } else {
    const hint = document.createElement('span');
    hint.className = 'hint';
    hint.textContent = 'Бесконечный поток музыки, подобранной для вас';
    now.replaceChildren(hint);
  }
  document.title = t ? `${t.title} · ${artistsOf(t)}` : 'Волна';
  renderLike();
  Player.renderProgress();
  Player.renderState();

}

function renderUpNext() {
  const items = Player.queue.slice(Player.index + 1, Player.index + 7);
  $('#up-next').hidden = !items.length;
  $('#up-next-list').replaceChildren(...items.map((t, k) => {
    const li = document.createElement('li');
    li.title = `${t.title} · ${artistsOf(t)}`;
    let cover;
    if (t.cover) {
      cover = document.createElement('img');
      cover.src = t.cover.replace('400x400', '100x100');
      cover.alt = '';
      cover.loading = 'lazy';
    } else {
      cover = document.createElement('div');
      cover.className = 'cover-ph';
    }
    const meta = document.createElement('div');
    meta.className = 'un-meta';
    const ti = document.createElement('div');
    ti.textContent = t.title;
    const ar = document.createElement('div');
    ar.className = 'a';
    ar.textContent = artistsOf(t);
    meta.append(ti, ar);
    li.append(cover, meta);
    li.onclick = () => Player.play(Player.index + 1 + k);
    return li;
  }));
}

function showError(msg) {
  $('#app-error').hidden = false;
  $('#app-error').textContent = msg;
}
function hideError() {
  $('#app-error').hidden = true;
}

function handleError(e, quiet) {
  const msg = errorText(e);
  if (msg === UNAUTHORIZED) {
    Player.stop();
    Auth.show();
    Auth.error('Сессия истекла, войдите снова');
    return;
  }
  if (!quiet) showError(msg);
  else console.warn(msg);
}

// ---------------------------------------------------------------- wave animation

const Wave = {
  canvas: null,
  ctx: null,
  energy: 0.25, // eased towards target
  target: 0.25,
  t: 0,
  reduced: window.matchMedia('(prefers-reduced-motion: reduce)').matches,

  init() {
    this.canvas = $('#wave-canvas');
    this.ctx = this.canvas.getContext('2d');
    new ResizeObserver(() => this.resize()).observe(this.canvas);
    this.resize();
    const loop = (ts) => {
      this.frame(ts);
      requestAnimationFrame(loop);
    };
    requestAnimationFrame(loop);
  },

  resize() {
    const r = this.canvas.getBoundingClientRect();
    const dpr = window.devicePixelRatio || 1;
    this.canvas.width = Math.max(1, Math.round(r.width * dpr));
    this.canvas.height = Math.max(1, Math.round(r.height * dpr));
    this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    this.w = r.width;
    this.h = r.height;
    if (this.reduced) this.frame(0, true);
  },

  setActive(on) {
    this.target = on ? 1 : 0.25;
  },

  frame(ts, force) {
    if (!this.w || (document.hidden && !force) || $('#app').hidden) return;
    if (this.reduced && !force) return;
    const dt = this.last ? Math.min(0.05, (ts - this.last) / 1000) : 0.016;
    this.last = ts;
    this.energy += (this.target - this.energy) * Math.min(1, dt * 2.5);
    this.t += dt * (0.35 + this.energy * 0.9);

    const { ctx, w, h } = this;
    ctx.clearRect(0, 0, w, h);
    ctx.globalCompositeOperation = 'lighter';

    // soft glowing blobs
    const blobs = [
      [0.30, 0.62, 0.55, [255, 196, 64], 0.0],
      [0.68, 0.55, 0.60, [255, 120, 90], 2.1],
      [0.50, 0.80, 0.70, [190, 110, 255], 4.2],
    ];
    for (const [bx, by, br, [r, g, b], ph] of blobs) {
      const x = w * (bx + 0.08 * Math.sin(this.t * 0.7 + ph));
      const y = h * (by + 0.06 * Math.cos(this.t * 0.9 + ph));
      const rad = Math.max(w, h) * br * (0.55 + 0.25 * this.energy + 0.05 * Math.sin(this.t * 1.7 + ph));
      const grad = ctx.createRadialGradient(x, y, 0, x, y, rad);
      const a = 0.16 + 0.16 * this.energy;
      grad.addColorStop(0, `rgba(${r},${g},${b},${a})`);
      grad.addColorStop(1, `rgba(${r},${g},${b},0)`);
      ctx.fillStyle = grad;
      ctx.fillRect(0, 0, w, h);
    }

    // flowing lines
    ctx.globalCompositeOperation = 'source-over';
    const lines = [[255, 196, 64], [255, 120, 90], [190, 110, 255]];
    lines.forEach(([r, g, b], k) => {
      ctx.beginPath();
      const base = h * (0.66 + k * 0.07);
      const amp = h * (0.03 + 0.07 * this.energy) * (1 - k * 0.18);
      for (let x = 0; x <= w; x += 6) {
        const u = x / w;
        const y = base
          + amp * Math.sin(u * Math.PI * 2 * (1.2 + k * 0.35) + this.t * (1.4 + k * 0.3) + k)
          + amp * 0.5 * Math.sin(u * Math.PI * 5 - this.t * (0.9 + k * 0.2));
        if (x === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      }
      ctx.strokeStyle = `rgba(${r},${g},${b},${0.35 + 0.35 * this.energy})`;
      ctx.lineWidth = 2;
      ctx.stroke();
    });
  },
};

// ---------------------------------------------------------------- app

const App = {
  async init() {
    Bridge.init();
    Auth.init();
    Player.init();
    Wave.init();
    try {
      const account = await invoke('auth_state');
      if (account) this.signedIn(account);
      else Auth.show();
    } catch (e) {
      Auth.show();
      Auth.error(errorText(e));
    }
  },

  signedIn(account) {
    Auth.error('');
    $('#login').hidden = true;
    $('#app').hidden = false;
    $('#user-name').textContent = account.name;
    $('#avatar').textContent = (account.name || '?').trim().charAt(0).toUpperCase();
    $('#user-plus').hidden = !account.hasPlus;
    if (!account.hasPlus) showError('Без подписки Плюс Яндекс Музыка может отдавать только фрагменты треков');
    renderTrack();
    Wave.resize();
  },
};

App.init();

// Ctrl+Alt+1..9 belongs to SSHC's app switcher (the host can't see keys pressed in this frame)
document.addEventListener('keydown', (e) => {
  if (e.ctrlKey && e.altKey && /^Digit[1-9]$/.test(e.code) && window.parent !== window) {
    e.preventDefault();
    window.parent.postMessage({ type: 'key', key: e.code.slice(5) }, '*');
  }
}, true);
