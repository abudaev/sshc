'use strict';
// Application bootstrap: toolbar, shortcuts, settings, prompts from the main process.

const App = {
  settings: {},

  async init() {
    hydrateIcons();
    Menu.init();
    this.settings = await api.settings.get();
    this.applyTheme();
    // xterm measures glyphs on open, so the bundled mono font must be ready first
    try {
      await Promise.all([document.fonts.load('14px "Geist Mono Variable"'), document.fonts.load('14px "Geist Variable"')]);
    } catch { /* fall back to system fonts */ }
    this.knownHostCount = (await api.knownHosts.list()).length;
    this.sideSwitch = Segmented({
      block: true,
      value: 'sessions',
      onChange: (v) => this.showPanel(v),
      items: [{ value: 'sessions', label: 'Сессии', icon: 'server' }, { value: 'sftp', label: 'Файлы', icon: 'folder' }],
    });
    $('#side-switch').append(this.sideSwitch.el);
    Tabs.init();
    Sftp.init();
    await Sessions.load();
    this.bindUi();
    this.bindPrompts();
    this.restoreLayout();
    Tabs.applySettings();
    this.updateStatus();
    Modules.init();
    if (!this.settings.encryptionAvailable) {
      toast('Хранилище ключей ОС недоступно, пароли будут сохраняться без шифрования', 'error', 8000);
    }
  },

  applyTheme() {
    const dark = this.settings.theme === 'dark';
    document.documentElement.dataset.theme = dark ? 'dark' : 'light';
    if (typeof Modules !== 'undefined') Modules.broadcastTheme();
    const btn = $('#btn-theme');
    if (btn) btn.replaceChildren(Icon(dark ? 'sun' : 'moon'));
  },

  async toggleTheme() {
    this.settings = await api.settings.set({ theme: this.settings.theme === 'dark' ? 'light' : 'dark' });
    this.applyTheme();
  },

  // ---------- connecting ----------
  openSession(id) {
    const s = Sessions.get(id);
    if (!s) return;
    Tabs.open({ sessionId: id }, s.name, s.color);
    this.pushRecent(id);
  },

  // Accepts: host | user@host | user@host:port | ssh user@host -p 2222 | [ipv6]:port
  parseQuick(text) {
    let str = text.trim();
    if (!str) return null;
    let port;
    let username;
    str = str.replace(/^ssh\s+/, '');
    const pm = str.match(/(?:^|\s)-p\s*(\d+)/);
    if (pm) {
      port = Number(pm[1]);
      str = str.replace(pm[0], ' ');
    }
    const lm = str.match(/(?:^|\s)-l\s*(\S+)/);
    if (lm) {
      username = lm[1];
      str = str.replace(lm[0], ' ');
    }
    str = str.trim().split(/\s+/)[0] || '';
    str = str.replace(/^ssh:\/\//, '').replace(/\/$/, '');
    const at = str.lastIndexOf('@');
    if (at >= 0) {
      username = str.slice(0, at);
      str = str.slice(at + 1);
    }
    let host = str;
    const v6 = str.match(/^\[(.+)\](?::(\d+))?$/);
    if (v6) {
      host = v6[1];
      if (v6[2]) port = Number(v6[2]);
    } else if ((str.match(/:/g) || []).length === 1) {
      const [hh, pp] = str.split(':');
      host = hh;
      if (/^\d+$/.test(pp)) port = Number(pp);
    }
    if (!host) return null;
    return { host, port: port || 22, username: username || '' };
  },

  quickConnect(text) {
    const q = this.parseQuick(text);
    if (!q) {
      toast('Введите адрес в формате user@host:port', 'error');
      return;
    }
    // If it matches a saved session, use it (with its saved credentials)
    const saved = Sessions.list.find((s) => s.host === q.host && Number(s.port) === q.port && (!q.username || s.username === q.username));
    if (saved) {
      this.openSession(saved.id);
    } else {
      Tabs.open({ quick: q }, q.username ? `${q.username}@${q.host}` : q.host);
    }
    const hist = JSON.parse(localStorage.getItem('quickHistory') || '[]').filter((x) => x !== text);
    hist.unshift(text);
    localStorage.setItem('quickHistory', JSON.stringify(hist.slice(0, 20)));
  },

  pushRecent(id) {
    const r = JSON.parse(localStorage.getItem('recent') || '[]').filter((x) => x !== id);
    r.unshift(id);
    localStorage.setItem('recent', JSON.stringify(r.slice(0, 8)));
    this.renderWelcome();
  },

  renderWelcome() {
    api.knownHosts.list().then((l) => {
      if (l.length !== this.knownHostCount) {
        this.knownHostCount = l.length;
        this.renderWelcome();
      }
    });
    const list = Sessions.list;
    const ids = JSON.parse(localStorage.getItem('recent') || '[]');
    let recent = ids.map((id) => Sessions.get(id)).filter(Boolean);
    if (recent.length < 7) recent = recent.concat(list.filter((s) => !recent.includes(s)));
    recent = recent.slice(0, 7);
    const plural = (n, one, few, many) => (n % 10 === 1 && n % 100 !== 11 ? one : n % 10 >= 2 && n % 10 <= 4 && (n % 100 < 10 || n % 100 >= 20) ? few : many);

    const recentCard = Card({
      className: 'w-card w-recent',
      title: !list.length ? 'Начало работы' : ids.length ? 'Недавние' : 'Сохранённые',
      action: IconButton({ icon: 'plus', variant: 'surface', title: 'Новая сессия', onClick: () => Sessions.edit() }),
      children: recent.length
        ? h('div', { class: 'c-list' }, recent.map((s) => Row({
          lead: Dot(null, s.color || SESSION_COLORS[0]),
          label: s.name,
          meta: Sessions.address(s),
          ondblclick: () => this.openSession(s.id),
          oncontextmenu: (e) => { e.preventDefault(); Sessions.sessionMenu(e, s); },
        })))
        : EmptyState({
          icon: 'server',
          text: 'Добавьте первый сервер: адрес, логин и пароль или ключ сохранятся для следующих подключений',
          action: h('div', { class: 'w-actions' },
            Button({ label: 'Новая сессия', icon: 'plus', variant: 'primary', onClick: () => Sessions.edit() }),
            Button({ label: 'Быстрое подключение', icon: 'bolt', variant: 'secondary', onClick: () => $('#quick-input').focus() })),
        }),
    });
    // Recent rows get their connect button appended after the meta
    recentCard.querySelectorAll('.c-row').forEach((row, i) => row.append(IconButton({ icon: 'arrow-up-right', title: 'Подключить', onClick: () => this.openSession(recent[i].id) })));

    const keys = [
      [['Ctrl', 'Shift', 'N'], 'Новая сессия'],
      [['Ctrl', 'Shift', 'T'], 'Быстрое подключение'],
      [['Ctrl', 'Tab'], 'Следующая вкладка'],
      [['Ctrl', 'Shift', 'D'], 'Дублировать вкладку'],
      [['Ctrl', 'Shift', 'C'], 'Копировать'],
      [['Ctrl', 'Shift', 'V'], 'Вставить'],
      [['Ctrl', 'Shift', 'F'], 'Поиск в терминале'],
    ];
    const keysCard = Card({
      className: 'w-card console',
      title: 'Клавиши',
      children: h('div', { class: 'w-keys' }, keys.map(([k, label]) => h('div', { class: 'k-row' }, h('span', null, label), Keycap(...k)))),
    });

    const folders = Sessions.folders().filter((f) => !f.includes('/')).length;
    $('#welcome').replaceChildren(
      h('div', { class: 'w-head' },
        h('div', { class: 'w-title' }, h('h1', null, 'Серверы'), h('p', null, 'Двойной клик по сессии открывает её в новой вкладке')),
        h('div', { class: 'w-stats' },
          Stat({ icon: 'server', value: list.length, label: plural(list.length, 'сессия', 'сессии', 'сессий') }),
          Stat({ icon: 'folder', value: folders, label: plural(folders, 'папка', 'папки', 'папок') }),
          Stat({ icon: 'shield', value: this.knownHostCount || 0, label: 'известных хостов' }))),
      h('div', { class: 'w-grid' }, recentCard, keysCard));
  },

  // ---------- UI wiring ----------
  bindUi() {
    $('#btn-new-session').onclick = () => Sessions.edit();
    $('#btn-tab-new').onclick = () => Sessions.edit();
    $('#btn-theme').onclick = () => this.toggleTheme();
    $('#btn-settings').onclick = () => this.openSettings();
    $('#btn-toggle-sidebar').onclick = () => this.toggleSidebar();
    $('#quick-connect').onsubmit = (e) => {
      e.preventDefault();
      const v = $('#quick-input').value;
      if (!v.trim()) return;
      this.quickConnect(v);
      $('#quick-input').value = '';
    };
    $('#quick-input').addEventListener('keydown', (e) => {
      if (e.key !== 'ArrowDown') return;
      const hist = JSON.parse(localStorage.getItem('quickHistory') || '[]');
      if (!hist.length) return;
      e.preventDefault();
      const r = e.target.getBoundingClientRect();
      Menu.show(r.left, r.bottom + 4, hist.map((x) => ({ label: x, icon: 'history', action: () => this.quickConnect(x) })));
    });
    $('#session-search').addEventListener('input', (e) => {
      Sessions.filter = e.target.value.trim();
      Sessions.render();
    });
    $('#session-search').addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        const first = $('#session-tree .tree-row.session');
        if (first) this.openSession(first.dataset.id);
      }
    });
    $('#session-tree').addEventListener('keydown', (e) => {
      const id = Sessions.selectedId;
      const rows = [...document.querySelectorAll('#session-tree .tree-row.session')].filter((r) => r.offsetParent);
      const i = rows.findIndex((r) => r.dataset.id === id);
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        const next = rows[Math.max(0, Math.min(rows.length - 1, i + (e.key === 'ArrowDown' ? 1 : -1)))];
        if (next) {
          Sessions.select(next.dataset.id);
          next.scrollIntoView({ block: 'nearest' });
        }
      }
      if (!id) return;
      if (e.key === 'Enter') this.openSession(id);
      if (e.key === 'F2') Sessions.edit(id);
      if (e.key === 'Delete') Sessions.remove(id);
    });
    $('#btn-session-menu').onclick = (e) => {
      const r = e.currentTarget.getBoundingClientRect();
      Menu.show(r.left, r.bottom + 4, [
        { label: 'Новая сессия', icon: 'plus', keys: ['Ctrl', 'Shift', 'N'], action: () => Sessions.edit() },
        '-',
        { label: 'Импорт сессий', icon: 'import', action: () => this.importSessions() },
        { label: 'Экспорт без паролей', icon: 'export', action: () => this.exportSessions() },
        '-',
        { label: 'Развернуть папки', icon: 'folder-open', action: () => { Sessions.folders().forEach((f) => Sessions.openFolders.add(f)); Sessions.saveOpenFolders(); Sessions.render(); } },
        { label: 'Свернуть папки', icon: 'folder', action: () => { Sessions.openFolders.clear(); Sessions.saveOpenFolders(); Sessions.render(); } },
      ]);
    };


    // Sidebar splitter
    const splitter = $('#splitter');
    splitter.addEventListener('mousedown', (e) => {
      e.preventDefault();
      splitter.classList.add('drag');
      const onMove = (ev) => {
        const w = Math.max(220, Math.min(window.innerWidth * 0.5, ev.clientX - 12));
        $('#sidebar').style.width = w + 'px';
        Tabs.fitActive();
      };
      const onUp = () => {
        splitter.classList.remove('drag');
        localStorage.setItem('sidebarWidth', $('#sidebar').style.width);
        window.removeEventListener('mousemove', onMove);
        window.removeEventListener('mouseup', onUp);
      };
      window.addEventListener('mousemove', onMove);
      window.addEventListener('mouseup', onUp);
    });

    // Terminal search
    const si = $('#term-search-input');
    const doSearch = (back) => {
      const t = Tabs.active;
      if (!t || !si.value) return;
      if (back) t.search.findPrevious(si.value);
      else t.search.findNext(si.value);
    };
    si.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        doSearch(e.shiftKey);
      } else if (e.key === 'Escape') this.closeSearch();
    });
    si.addEventListener('input', () => doSearch(false));
    $('#term-search-next').onclick = () => doSearch(false);
    $('#term-search-prev').onclick = () => doSearch(true);
    $('#term-search-close').onclick = () => this.closeSearch();

    // Global shortcuts (when focus is outside the terminal)
    document.addEventListener('keydown', (e) => {
      if (e.defaultPrevented) return;
      if (this.handleGlobalKey(e)) {
        e.preventDefault();
        e.stopPropagation();
      }
    });

    window.addEventListener('beforeunload', (e) => {
      if (this.settings.confirmCloseTab && Tabs.tabs.some((t) => t.state === 'connected')) {
        // Electron ignores the returned message but cancels close; ask explicitly
        e.preventDefault();
        e.returnValue = '';
        this.confirmQuit();
      }
    });
  },

  async confirmQuit() {
    if (this.quitting) return;
    this.quitting = true;
    const n = Tabs.tabs.filter((t) => t.state === 'connected').length;
    const ok = await confirmDialog('Выйти из Workspace', `Активных соединений: ${n}, все они будут разорваны`, 'Выйти', true);
    this.quitting = false;
    if (ok) {
      this.settings.confirmCloseTab = false;
      window.close();
    }
  },

  showPanel(name) {
    this.sideSwitch.set(name);
    document.querySelectorAll('.side-panel').forEach((p) => p.classList.toggle('active', p.id === 'panel-' + name));
    localStorage.setItem('sidePanel', name);
    if (name === 'sftp') Sftp.onPanelShown();
  },

  toggleSidebar() {
    document.body.classList.toggle('sidebar-hidden');
    localStorage.setItem('sidebarHidden', document.body.classList.contains('sidebar-hidden') ? '1' : '');
    requestAnimationFrame(() => Tabs.fitActive());
    if (!document.body.classList.contains('sidebar-hidden')) Sftp.onPanelShown();
  },

  restoreLayout() {
    const w = localStorage.getItem('sidebarWidth');
    if (w) $('#sidebar').style.width = w;
    if (localStorage.getItem('sidebarHidden')) document.body.classList.add('sidebar-hidden');
    const p = localStorage.getItem('sidePanel');
    if (p) this.showPanel(p);
  },

  // Key handling inside xterm. Return false to stop xterm from processing the key.
  handleTerminalKey(e, tab) {
    if (e.type !== 'keydown') return true;
    const k = e.key.toLowerCase();
    if (e.ctrlKey && e.shiftKey && !e.altKey) {
      if (k === 'c') {
        Tabs.copy(tab);
        e.preventDefault();
        return false;
      }
      if (k === 'v') {
        Tabs.paste(tab);
        e.preventDefault();
        return false;
      }
    }
    // Ctrl+Insert / Shift+Insert (classic Windows)
    if (e.key === 'Insert' && e.ctrlKey && !e.shiftKey) {
      Tabs.copy(tab);
      return false;
    }
    if (e.key === 'Insert' && e.shiftKey && !e.ctrlKey) {
      Tabs.paste(tab);
      e.preventDefault();
      return false;
    }
    if (this.isAppShortcut(e)) return false; // handled by document listener
    return true;
  },

  isAppShortcut(e) {
    const k = e.key.toLowerCase();
    if (e.ctrlKey && e.key === 'Tab') return true;
    if (e.ctrlKey && (e.key === 'PageDown' || e.key === 'PageUp')) return true;
    if (e.ctrlKey && e.shiftKey && !e.altKey && ['n', 'w', 'd', 'f', 'r', 't', 'b'].includes(k)) return true;
    if (e.altKey && !e.ctrlKey && /^[1-9]$/.test(e.key)) return true;
    return false;
  },

  handleGlobalKey(e) {
    if (Modules.active !== 'ssh') return false; // the SSH client is hidden behind a module
    if (!this.isAppShortcut(e)) return false;
    if (hasOpenModal()) return false;
    const k = e.key.toLowerCase();
    const t = Tabs.active;
    if (e.ctrlKey && e.key === 'Tab') Tabs.next(e.shiftKey ? -1 : 1);
    else if (e.ctrlKey && e.key === 'PageDown') Tabs.next(1);
    else if (e.ctrlKey && e.key === 'PageUp') Tabs.next(-1);
    else if (e.altKey && /^[1-9]$/.test(e.key)) {
      const tab = e.key === '9' ? Tabs.tabs[Tabs.tabs.length - 1] : Tabs.tabs[Number(e.key) - 1];
      if (tab) Tabs.activate(tab.id);
    } else if (k === 'n') Sessions.edit();
    else if (k === 't') $('#quick-input').focus();
    else if (k === 'w' && t) Tabs.close(t);
    else if (k === 'd' && t) Tabs.duplicate(t);
    else if (k === 'r' && t) Tabs.reconnect(t);
    else if (k === 'f' && t) this.openSearch();
    else if (k === 'b') this.toggleSidebar();
    return true;
  },

  openSearch() {
    if (!Tabs.active) return;
    $('#term-search').hidden = false;
    const sel = Tabs.active.term.getSelection();
    if (sel && !sel.includes('\n')) $('#term-search-input').value = sel;
    $('#term-search-input').focus();
    $('#term-search-input').select();
  },

  closeSearch() {
    $('#term-search').hidden = true;
    Tabs.active?.search.clearDecorations();
    this.focusActiveTerminal();
  },

  focusActiveTerminal() {
    Tabs.active?.term.focus();
  },

  setStatus(text) {
    $('#status-left').textContent = text;
  },

  updateStatus() {
    const t = Tabs.active;
    const states = { connecting: 'Подключение', connected: 'Подключено', closed: 'Отключено' };
    const dot = $('#status-dot');
    dot.className = 'c-dot ' + (t ? { connecting: 'warn', connected: 'ok', closed: 'err' }[t.state] : 'idle');
    if (!t) {
      this.setStatus('Нет открытых вкладок');
      $('#status-right').textContent = '';
      return;
    }
    this.setStatus(t.state === 'closed' && t.lastError ? `Отключено: ${t.lastError}` : states[t.state]);
    const info = t.info ? `${t.info.username}@${t.info.host}:${t.info.port}` : '';
    $('#status-right').textContent = [info, `${t.term.cols}×${t.term.rows}`].filter(Boolean).join('  ·  ');
  },

  // ---------- prompts requested by the main process ----------
  bindPrompts() {
    const queue = [];
    let busy = false;
    const pump = async () => {
      if (busy || !queue.length) return;
      busy = true;
      const { id, spec } = queue.shift();
      const r = await promptDialog(spec);
      api.replyPrompt(id, r);
      busy = false;
      pump();
    };
    api.onPrompt((id, spec) => {
      queue.push({ id, spec });
      pump();
    });
  },

  // ---------- import/export ----------
  async exportSessions() {
    const p = await api.sessions.exportAll();
    if (p) toast(`Сессии сохранены в ${p}, без паролей и ключей`, 'ok', 5000);
  },

  async importSessions() {
    const r = await api.sessions.importFile();
    if (!r.ok) return toast(`Ошибка импорта: ${r.error}`, 'error');
    if (r.result != null) {
      toast(`Импортировано сессий: ${r.result}`, 'ok');
      Sessions.load();
    }
  },

  // ---------- settings ----------
  async openSettings() {
    const s = this.settings;
    const f = {
      fontFamily: Input({ value: s.fontFamily, mono: true }),
      fontSize: Input({ type: 'number', min: '8', max: '32', value: s.fontSize, mono: true, style: { width: '88px' } }),
      scrollback: Input({ type: 'number', min: '100', max: '200000', step: '1000', value: s.scrollback, mono: true, style: { width: '120px' } }),
      keepAliveInterval: Input({ type: 'number', min: '0', max: '600', value: s.keepAliveInterval, mono: true, style: { width: '88px' } }),
      remoteLang: Input({ value: s.remoteLang || '', placeholder: 'Не передавать', mono: true, style: { width: '160px' } }),
      cursorBlink: Switch({ label: 'Мигающий курсор', checked: s.cursorBlink }),
      copyOnSelect: Switch({ label: 'Копировать при выделении', checked: s.copyOnSelect }),
      rightClickPaste: Switch({ label: 'Вставка правой кнопкой, меню по Ctrl и правой кнопке', checked: s.rightClickPaste }),
      confirmMultilinePaste: Switch({ label: 'Спрашивать перед вставкой нескольких строк', checked: s.confirmMultilinePaste }),
      confirmCloseTab: Switch({ label: 'Спрашивать перед закрытием активной сессии', checked: s.confirmCloseTab }),
    };
    const theme = Segmented({ value: s.theme === 'dark' ? 'dark' : 'light', items: [{ value: 'light', label: 'Светлая', icon: 'sun' }, { value: 'dark', label: 'Тёмная', icon: 'moon' }] });
    const termTheme = Segmented({ value: TERM_THEMES[s.terminalTheme] ? s.terminalTheme : 'dark', items: [{ value: 'dark', label: 'Тёмный' }, { value: 'light', label: 'Светлый' }, { value: 'nord', label: 'Nord' }] });

    const khList = h('div', { class: 'kh-list' });
    const renderKh = async () => {
      const list = await api.knownHosts.list();
      this.knownHostCount = list.length;
      khList.replaceChildren(...(list.length ? list.map((k) => {
        const row = Row({ label: h('span', { class: 'kh-id c-mono' }, k.id), meta: `${k.type} ${k.fingerprint}`, title: `${k.type} ${k.fingerprint}` });
        row.append(IconButton({ icon: 'trash', size: 'sm', title: 'Забыть ключ', onClick: async () => { await api.knownHosts.remove(k.id); renderKh(); } }));
        return row;
      }) : [h('div', { class: 'c-hint' }, 'Пока нет, ключи добавляются при первом подключении')]));
    };
    renderKh();

    const body = Form([
      { section: 'Оформление' },
      ['Интерфейс', h('div', null, theme.el)],
      ['Терминал', h('div', null, termTheme.el)],
      ['Шрифт', f.fontFamily],
      ['Размер шрифта', f.fontSize],
      ['Прокрутка', h('div', { class: 'c-inline' }, f.scrollback, h('span', { class: 'c-hint' }, 'строк в буфере'))],
      [null, f.cursorBlink.el],
      { section: 'Буфер обмена' },
      [null, f.copyOnSelect.el],
      [null, f.rightClickPaste.el],
      [null, f.confirmMultilinePaste.el],
      { section: 'Соединение' },
      ['Keep-alive', h('div', { class: 'c-inline' }, f.keepAliveInterval, h('span', { class: 'c-hint' }, 'секунд, 0 отключает'))],
      ['LANG на сервере', h('div', { class: 'c-inline' }, f.remoteLang, h('span', { class: 'c-hint' }, 'кодировка удалённой оболочки'))],
      [null, f.confirmCloseTab.el],
      { section: 'Безопасность' },
      h('div', { class: 'full' }, s.encryptionAvailable
        ? h('div', { class: 'c-notice' }, 'Пароли, парольные фразы и вставленные ключи шифруются средствами ОС (DPAPI в Windows) и расшифровываются только под вашей учётной записью')
        : h('div', { class: 'c-notice warn' }, 'Хранилище ключей ОС недоступно, секреты сохраняются в открытом виде. Не сохраняйте пароли на этом компьютере')),
      ['Известные хосты', h('span')],
      h('div', { class: 'full' }, khList),
      { section: 'Диагностика' },
      ['Журналы', h('div', { class: 'c-inline' },
        Button({ label: 'Показать', icon: 'file', variant: 'secondary', size: 'sm', onClick: () => Logs.show() }),
        Button({ label: 'Открыть папку', icon: 'folder-open', variant: 'secondary', size: 'sm', onClick: () => api.logs.open().catch((e) => toast(String(e), 'error')) }),
        h('span', { class: 'c-hint' }, 'ошибки и отладка: %APPDATA%\\Workspace\\logs'))],
    ]);

    const close = openModal({
      title: 'Настройки',
      wide: true,
      body,
      onClose: () => this.renderWelcome(),
      foot: [
        Button({ label: 'Отмена', variant: 'ghost', onClick: () => close() }),
        Button({
          label: 'Сохранить',
          variant: 'primary',
          onClick: async () => {
            const patch = {
              fontFamily: f.fontFamily.value.trim() || '"Geist Mono Variable", Consolas, monospace',
              fontSize: Math.max(8, Math.min(32, Number(f.fontSize.value) || 14)),
              scrollback: Math.max(100, Math.min(200000, Number(f.scrollback.value) || 10000)),
              theme: theme.value,
              terminalTheme: termTheme.value,
              keepAliveInterval: Math.max(0, Math.min(600, Number(f.keepAliveInterval.value) || 0)),
              remoteLang: f.remoteLang.value.trim(),
            };
            for (const k of ['copyOnSelect', 'rightClickPaste', 'cursorBlink', 'confirmCloseTab', 'confirmMultilinePaste']) patch[k] = f[k].input.checked;
            this.settings = await api.settings.set(patch);
            this.applyTheme();
            Tabs.applySettings();
            close();
          },
        }),
      ],
    });
  },
};

window.addEventListener('DOMContentLoaded', () => App.init());
