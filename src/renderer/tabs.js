'use strict';
// Terminal tabs: one xterm.js instance + one SSH connection per tab.

const TERM_THEMES = {
  dark: {
    background: '#141416', foreground: '#dcdce0', cursor: '#a898f2', cursorAccent: '#141416',
    selectionBackground: 'rgba(124, 102, 220, 0.38)',
    black: '#1e1f22', red: '#e5534b', green: '#57ab5a', yellow: '#c69026', blue: '#539bf5', magenta: '#b083f0', cyan: '#39c5cf', white: '#c8ccd2',
    brightBlack: '#636e7b', brightRed: '#ff7b72', brightGreen: '#6bc46d', brightYellow: '#daaa3f', brightBlue: '#6cb6ff', brightMagenta: '#dcbdfb', brightCyan: '#56d4dd', brightWhite: '#f0f3f6',
  },
  light: {
    background: '#ffffff', foreground: '#24292f', cursor: '#6e56cf', cursorAccent: '#ffffff',
    selectionBackground: 'rgba(110, 86, 207, 0.22)',
    black: '#24292f', red: '#cf222e', green: '#116329', yellow: '#9a6700', blue: '#0550ae', magenta: '#8250df', cyan: '#1b7c83', white: '#6e7781',
    brightBlack: '#57606a', brightRed: '#a40e26', brightGreen: '#1a7f37', brightYellow: '#bf8700', brightBlue: '#218bff', brightMagenta: '#a475f9', brightCyan: '#3192aa', brightWhite: '#8c959f',
  },
  // Nord, from https://github.com/nordtheme/gnome-terminal (MIT, Sven Greb)
  nord: {
    background: '#2e3440', foreground: '#d8dee9', cursor: '#d8dee9', cursorAccent: '#3b4252',
    selectionBackground: '#88c0d0', selectionForeground: '#2e3440',
    black: '#3b4252', red: '#bf616a', green: '#a3be8c', yellow: '#ebcb8b', blue: '#81a1c1', magenta: '#b48ead', cyan: '#88c0d0', white: '#e5e9f0',
    brightBlack: '#4c566a', brightRed: '#bf616a', brightGreen: '#a3be8c', brightYellow: '#ebcb8b', brightBlue: '#81a1c1', brightMagenta: '#b48ead', brightCyan: '#8fbcbb', brightWhite: '#eceff4',
  },
};

const STATUS_COLORS = { info: '38;5;245', warn: '33', error: '31', ok: '32' };

let tabSeq = 0;

const Tabs = {
  tabs: [],
  activeId: null,

  get active() {
    return this.tabs.find((t) => t.id === this.activeId) || null;
  },
  byId(id) {
    return this.tabs.find((t) => t.id === id);
  },

  init() {
    api.ssh.onData((id, data) => this.byId(id)?.term.write(data));
    api.ssh.onStatus((id, { level, message }) => {
      const t = this.byId(id);
      if (!t) return;
      t.term.write(`\r\n\x1b[${STATUS_COLORS[level] || '37'}m● ${message.replace(/\n/g, '\r\n  ')}\x1b[0m\r\n`);
      if (level === 'error') t.lastError = message;
      if (t.id === this.activeId) App.setStatus(message);
    });
    api.ssh.onReady((id, info) => {
      const t = this.byId(id);
      if (!t) return;
      t.info = info;
      this.setState(t, 'connected');
      t.connectedAt = Date.now();
      // send current size, in case it changed while connecting
      api.ssh.resize(t.id, t.term.cols, t.term.rows);
      if (t.id === this.activeId) {
        App.updateStatus();
        Sftp.onTabChanged();
      }
    });
    api.ssh.onClosed((id) => {
      const t = this.byId(id);
      if (!t) return;
      this.setState(t, 'closed');
      t.term.write('\r\n\x1b[90mНажмите \x1b[1mR\x1b[22m, чтобы переподключиться, или закройте вкладку.\x1b[0m\r\n');
      if (t.id === this.activeId) {
        App.updateStatus();
        Sftp.onTabChanged();
      }
    });

    // Drag reordering with mouse events (HTML5 drag-and-drop is taken by OS file drops in Tauri)
    const bar = $('#tabs');
    const clearMarks = () => bar.querySelectorAll('.drop-before').forEach((x) => x.classList.remove('drop-before'));
    const targetAt = (x, y) => {
      const el = document.elementFromPoint(x, y);
      return el && bar.contains(el) ? el.closest('.tab') : null;
    };
    document.addEventListener('mousemove', (e) => {
      const d = this.drag;
      if (!d) return;
      if (!d.active && Math.abs(e.clientX - d.x) < 5) return;
      d.active = true;
      document.body.classList.add('tab-dragging');
      clearMarks();
      const target = targetAt(e.clientX, e.clientY);
      if (target && target.dataset.id !== d.id) target.classList.add('drop-before');
    });
    document.addEventListener('mouseup', (e) => {
      const d = this.drag;
      this.drag = null;
      if (!d || !d.active) return;
      document.body.classList.remove('tab-dragging');
      clearMarks();
      const inBar = bar.contains(document.elementFromPoint(e.clientX, e.clientY));
      if (!inBar) return;
      const target = targetAt(e.clientX, e.clientY);
      if (target && target.dataset.id === d.id) return;
      const from = this.tabs.findIndex((t) => t.id === d.id);
      if (from < 0) return;
      const [moved] = this.tabs.splice(from, 1);
      const to = target ? this.tabs.findIndex((t) => t.id === target.dataset.id) : this.tabs.length;
      this.tabs.splice(to < 0 ? this.tabs.length : to, 0, moved);
      this.renderBar();
    });
    bar.addEventListener('wheel', (e) => {
      if (e.deltaY) bar.scrollLeft += e.deltaY;
    }, { passive: true });

    window.addEventListener('resize', () => this.fitActive());
    new ResizeObserver(() => this.fitActive()).observe($('#terminals'));
  },

  // target: { sessionId } | { quick: {...} }
  open(target, title, color) {
    const id = 't' + ++tabSeq + '-' + Date.now().toString(36);
    const s = App.settings;
    const term = new Terminal({
      fontFamily: s.fontFamily,
      fontSize: s.fontSize,
      scrollback: s.scrollback,
      cursorBlink: s.cursorBlink,
      theme: TERM_THEMES[s.terminalTheme] || TERM_THEMES.dark,
      allowProposedApi: true,
      macOptionIsMeta: true,
      rightClickSelectsWord: false,
      windowsMode: false,
    });
    const fit = new FitAddon.FitAddon();
    const search = new SearchAddon.SearchAddon();
    term.loadAddon(fit);
    term.loadAddon(search);
    term.loadAddon(new WebLinksAddon.WebLinksAddon((ev, uri) => {
      if (ev.ctrlKey || ev.metaKey) api.openExternal(uri);
    }));

    const host = h('div', { class: 'term-host', dataset: { id } });
    $('#terminals').append(host);
    const tab = { id, title, target, color, term, fit, search, host, state: 'connecting', sftpPath: null };
    this.tabs.push(tab);

    term.open(host);
    term.attachCustomKeyEventHandler((e) => App.handleTerminalKey(e, tab));
    term.onData((d) => {
      if (tab.state === 'connected') api.ssh.write(tab.id, d);
      else if (tab.state === 'closed' && (d === 'r' || d === 'R' || d === '\r')) this.reconnect(tab);
    });
    term.onBinary((d) => {
      if (tab.state === 'connected') api.ssh.write(tab.id, d);
    });
    term.onResize(({ cols, rows }) => {
      if (tab.state === 'connected') api.ssh.resize(tab.id, cols, rows);
      if (tab.id === this.activeId) App.updateStatus();
    });
    term.onSelectionChange(() => {
      if (App.settings.copyOnSelect && term.hasSelection()) api.clipboard.write(term.getSelection());
    });
    term.onTitleChange((t) => {
      tab.remoteTitle = t;
    });
    host.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      if (App.settings.rightClickPaste && !e.ctrlKey) {
        this.paste(tab);
        return;
      }
      Menu.show(e.clientX, e.clientY, [
        { label: 'Копировать', icon: 'copy', keys: ['Ctrl', 'Shift', 'C'], disabled: !term.hasSelection(), action: () => this.copy(tab) },
        { label: 'Вставить', icon: 'paste', keys: ['Ctrl', 'Shift', 'V'], action: () => this.paste(tab) },
        { label: 'Выделить всё', icon: 'type', action: () => term.selectAll() },
        '-',
        { label: 'Найти', icon: 'search', keys: ['Ctrl', 'Shift', 'F'], action: () => App.openSearch() },
        { label: 'Очистить экран', icon: 'eraser', action: () => term.clear() },
        '-',
        { label: 'Переподключить', icon: 'refresh', action: () => this.reconnect(tab) },
      ]);
    });
    // Middle-click paste (like PuTTY/MobaXterm)
    host.addEventListener('auxclick', (e) => {
      if (e.button === 1) {
        e.preventDefault();
        this.paste(tab);
      }
    });

    this.activate(id);
    this.connect(tab);
    return tab;
  },

  connect(tab) {
    this.setState(tab, 'connecting');
    tab.lastError = null;
    tab.fit.fit();
    api.ssh.connect(tab.id, tab.target, { cols: tab.term.cols, rows: tab.term.rows });
  },

  reconnect(tab) {
    api.ssh.disconnect(tab.id);
    tab.term.write('\r\n');
    this.connect(tab);
    tab.term.focus();
  },

  duplicate(tab) {
    this.open(tab.target, tab.baseTitle || tab.title, tab.color);
  },

  setState(tab, state) {
    tab.state = state;
    this.renderBar();
  },

  copy(tab) {
    if (tab.term.hasSelection()) api.clipboard.write(tab.term.getSelection());
  },

  async paste(tab) {
    const text = await api.clipboard.read();
    if (!text) return;
    if (text.includes('\n') && App.settings.confirmMultilinePaste) {
      const n = text.split('\n').length;
      if (!(await confirmDialog('Вставить несколько строк', `В буфере ${n} строк, каждая может выполниться как команда`, 'Вставить'))) return;
    }
    tab.term.paste(text);
    tab.term.focus();
  },

  activate(id) {
    const tab = this.byId(id);
    if (!tab) return;
    this.activeId = id;
    for (const t of this.tabs) t.host.classList.toggle('active', t.id === id);
    document.body.classList.add('has-tabs');
    this.renderBar();
    requestAnimationFrame(() => {
      this.fitActive();
      tab.term.focus();
    });
    $(`#tabs .tab[data-id="${id}"]`)?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    App.updateStatus();
    Sftp.onTabChanged();
  },

  async close(tab, force = false) {
    if (!force && tab.state === 'connected' && App.settings.confirmCloseTab) {
      if (!(await confirmDialog('Закрыть вкладку', `Соединение «${tab.title}» будет разорвано`, 'Закрыть'))) return;
    }
    api.ssh.disconnect(tab.id);
    const idx = this.tabs.indexOf(tab);
    if (idx < 0) return;
    this.tabs.splice(idx, 1);
    tab.term.dispose();
    tab.host.remove();
    if (this.activeId === tab.id) {
      const next = this.tabs[idx] || this.tabs[idx - 1];
      if (next) this.activate(next.id);
      else {
        this.activeId = null;
        document.body.classList.remove('has-tabs');
        App.renderWelcome();
        App.updateStatus();
        Sftp.onTabChanged();
      }
    }
    this.renderBar();
  },

  async closeOthers(tab) {
    for (const t of [...this.tabs]) if (t !== tab) await this.close(t, true);
  },

  async rename(tab) {
    const el = $(`#tabs .tab[data-id="${tab.id}"] .t-title`);
    if (!el) return;
    const input = h('input', { class: 'c-input t-rename', value: tab.title });
    el.replaceChildren(input);
    input.focus();
    input.select();
    const finish = (ok) => {
      if (ok && input.value.trim()) tab.title = input.value.trim();
      this.renderBar();
      tab.term.focus();
    };
    input.addEventListener('keydown', (e) => {
      e.stopPropagation();
      if (e.key === 'Enter') finish(true);
      if (e.key === 'Escape') finish(false);
    });
    input.addEventListener('blur', () => finish(true));
  },

  next(dir = 1) {
    if (this.tabs.length < 2) return;
    const i = this.tabs.findIndex((t) => t.id === this.activeId);
    this.activate(this.tabs[(i + dir + this.tabs.length) % this.tabs.length].id);
  },

  fitActive() {
    const t = this.active;
    if (!t) return;
    try {
      t.fit.fit();
    } catch { /* not visible */ }
  },

  applySettings() {
    const s = App.settings;
    for (const t of this.tabs) {
      t.term.options.fontFamily = s.fontFamily;
      t.term.options.fontSize = s.fontSize;
      t.term.options.scrollback = s.scrollback;
      t.term.options.cursorBlink = s.cursorBlink;
      t.term.options.theme = TERM_THEMES[s.terminalTheme] || TERM_THEMES.dark;
    }
    $('#terminals').classList.toggle('light', s.terminalTheme === 'light');
    // themes other than the default dark one paint the whole terminal card
    $('#terminals').style.background = TERM_THEMES[s.terminalTheme] && s.terminalTheme !== 'dark' ? TERM_THEMES[s.terminalTheme].background : '';
    this.fitActive();
  },

  renderBar() {
    const dotState = { connecting: 'warn', connected: 'ok', closed: 'err' };
    $('#tabs').replaceChildren(...this.tabs.map((t) => h('div', {
      class: 'tab' + (t.id === this.activeId ? ' active' : ''),
      dataset: { id: t.id },
      title: t.info ? `${t.info.username}@${t.info.host}:${t.info.port}` : t.title,
      onmousedown: (e) => {
        if (e.button === 0 && !e.target.closest('.c-icon-btn')) {
          this.drag = { id: t.id, x: e.clientX, active: false };
          this.activate(t.id);
        }
      },
      onauxclick: (e) => {
        if (e.button === 1) this.close(t);
      },
      ondblclick: (e) => {
        if (!e.target.closest('.c-icon-btn')) this.rename(t);
      },
      oncontextmenu: (e) => {
        e.preventDefault();
        Menu.show(e.clientX, e.clientY, [
          { label: 'Переподключить', icon: 'refresh', keys: ['Ctrl', 'Shift', 'R'], action: () => this.reconnect(t) },
          { label: 'Дублировать', icon: 'duplicate', keys: ['Ctrl', 'Shift', 'D'], action: () => this.duplicate(t) },
          { label: 'Переименовать', icon: 'edit', hint: 'двойной клик', action: () => this.rename(t) },
          t.target.sessionId ? { label: 'Изменить сессию', icon: 'gear', action: () => Sessions.edit(t.target.sessionId) } : null,
          '-',
          { label: 'Закрыть', icon: 'x', keys: ['Ctrl', 'Shift', 'W'], action: () => this.close(t) },
          { label: 'Закрыть остальные', disabled: this.tabs.length < 2, action: () => this.closeOthers(t) },
        ]);
      },
    },
    Dot(dotState[t.state]),
    h('span', { class: 't-title' }, t.title),
    IconButton({ icon: 'x', size: 'sm', title: 'Закрыть', onClick: () => this.close(t) }))));
  },
};
