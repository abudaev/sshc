'use strict';
// VLESS VPN settings and the tray indicator. One connection config for the whole app;
// it is applied to everything ("all") or to chosen modules (src-tauri/src/vpn.rs).

const VPN_MODULES = [
  { id: 'ssh', label: 'Терминал', hint: 'SSH и SFTP' },
  { id: 'web', label: 'Веб-модули', hint: 'сайты, браузер, Bitwarden' },
  { id: 'volna', label: 'Волна', hint: 'музыка' },
];

const Vpn = {
  state: null,

  init() {
    this.icon = h('span', { class: 'tray-vpn-icon' });
    this.btn = h('button', { class: 'tray-btn tray-vpn', title: 'VPN', 'aria-label': 'VPN', onclick: () => this.menu() }, this.icon, h('span', { class: 'tray-vpn-text' }));
    $('#tray').insertBefore(this.btn, $('#tray .tray-btn'));
    api.vpn.onStatus((s) => this.update(s));
    api.vpn.onProgress((text) => this.progressText && (this.progressText.textContent = text));
    api.vpn.get().then((s) => this.update(s)).catch(() => {});
  },

  // tray menu: connect / disconnect at hand, settings and the log behind it
  menu() {
    const s = this.state || {};
    const r = this.btn.getBoundingClientRect();
    const ready = s.configured && s.coreInstalled;
    Menu.show(r.left, r.top, [
      s.enabled
        ? { label: 'Отключить VPN', icon: 'vpn-off', action: () => this.connect(false) }
        : { label: ready ? 'Подключить VPN' : 'Подключить VPN (нужна настройка)', icon: 'vpn', action: () => (ready ? this.connect(true) : this.dialog()) },
      s.active && s.status === 'on' ? { label: 'Проверить соединение', icon: 'refresh', action: () => this.test() } : null,
      '-',
      { label: 'Настройки VPN…', icon: 'gear', action: () => this.dialog() },
      { label: 'Журнал ошибок', icon: 'file', action: () => Logs.show() },
    ]);
    // above the tray button, right-aligned with it
    const m = Menu.el.getBoundingClientRect();
    Menu.el.style.top = Math.max(4, r.top - m.height - 8) + 'px';
    Menu.el.style.left = Math.max(4, Math.min(r.right - m.width, window.innerWidth - m.width - 8)) + 'px';
  },

  // which sites go through the tunnel on their own (site settings → "Через VPN")
  sitesLine(allWeb) {
    const list = Sites.list.filter((x) => x.vpn);
    if (allWeb) return h('p', { class: 'vpn-sub' }, 'Все сайты и браузер идут через VPN. Чтобы пустить через VPN только отдельные сайты, снимите «Веб-модули» и включите «Через VPN» в настройках нужных сайтов.');
    return h('p', { class: 'vpn-sub' }, list.length
      ? ['Отдельные сайты через VPN: ', h('b', null, list.map((x) => x.name).join(', ')), '. Они сами открывают общий туннель, даже когда VPN для модулей отключён. Остальные сайты и браузер — напрямую.']
      : 'Отдельный сайт можно пустить через VPN: правый клик по его значку → «Через VPN», или в его настройках.');
  },

  refresh() {
    api.vpn.get().then((s) => this.update(s)).catch(() => {});
  },

  async connect(on) {
    try {
      this.update(await api.vpn.connect(on));
      if (!on) toast('VPN отключён', 'ok');
    } catch (e) {
      toast(String(e), 'error', 6000);
    }
  },

  async test() {
    try {
      const r = await api.vpn.test();
      toast(`VPN работает: ${r.ip}${r.country ? ' (' + r.country + ')' : ''} · ${r.ms} мс`, 'ok', 5000);
    } catch (e) {
      toast('VPN: ' + e, 'error', 6000);
    }
  },

  update(s) {
    const prev = this.state;
    this.state = s;
    // one tunnel: up for the modules (enabled) or only for the sites marked "через VPN"
    const on = s.active && s.status === 'on';
    const err = s.active && s.status === 'error';
    // tunnel confirmed after connecting
    if (on && s.tunnel && !(prev && prev.tunnel) && prev && prev.active !== undefined) toast(`VPN подключён: ${s.tunnel.ip}${s.tunnel.country ? ' (' + s.tunnel.country + ')' : ''} · ${s.tunnel.ms} мс`, 'ok', 4500);
    if (err && !(prev && prev.status === 'error' && prev.error === s.error)) toast('VPN: ' + (s.error || 'ошибка'), 'error', 7000);
    this.btn.classList.toggle('vpn-on', on);
    this.btn.classList.toggle('vpn-err', err);
    this.btn.classList.toggle('vpn-wait', !!(s.active && (s.status === 'starting' || s.checking)));
    this.icon.replaceChildren(Icon(err ? 'vpn-alert' : on ? 'vpn' : 'vpn-off'));
    this.btn.querySelector('.tray-vpn-text').textContent = !s.active ? '' : err ? 'VPN · ошибка' : s.status === 'starting' || s.checking ? 'VPN…' : !s.enabled ? 'VPN · сайты' : s.mode === 'all' ? 'VPN' : 'VPN · модули';
    this.btn.title = err ? `VPN: ошибка — ${s.error || ''}` : on ? `VPN подключён${s.server ? ': ' + s.server : ''}${s.tunnel ? `\nВыход: ${s.tunnel.ip} (${s.tunnel.country}) · ${s.tunnel.ms} мс` : ''}` : 'VPN отключён';
    this.renderDialog?.();
  },

  statusText(s) {
    if (!s.coreInstalled) return ['idle', 'Ядро sing-box не установлено'];
    if (!s.configured) return ['idle', 'Ссылка подключения не задана'];
    if (!s.active) return ['idle', 'Отключён'];
    if (s.status === 'error') return ['err', 'Ошибка: ' + (s.error || 'sing-box не запустился')];
    if (s.status === 'starting') return ['idle', 'Запуск sing-box…'];
    if (s.checking) return ['idle', 'Проверка туннеля…'];
    const who = s.enabled ? 'Подключён' : `Туннель открыт для отмеченных сайтов (${(s.sites || []).length})`;
    if (s.status === 'on' && s.tunnel) return ['ok', `${who} · выход ${s.tunnel.ip}${s.tunnel.country ? ' (' + s.tunnel.country + ')' : ''} · ${s.tunnel.ms} мс`];
    if (s.status === 'on') return ['ok', who];
    return ['idle', 'Отключён'];
  },

  async dialog() {
    let s = await api.vpn.get().catch(() => this.state);
    if (!s) return;
    let mode = s.mode === 'modules' ? 'modules' : 'all';
    let modules = new Set(s.modules || []);
    let replacing = !s.configured;

    const body = h('div', { class: 'vpn-dialog' });
    const linkInput = h('textarea', { class: 'c-textarea mono', rows: 3, spellcheck: 'false', placeholder: 'vless://uuid@server:443?security=reality&sni=…&pbk=…#Мой сервер' });
    const segs = Segmented({
      items: [{ value: 'all', label: 'Всё приложение' }, { value: 'modules', label: 'Выбранные модули' }],
      value: mode,
      block: true,
      onChange: (v) => {
        mode = v;
        render();
      },
    });
    const checks = VPN_MODULES.map((m) => {
      const c = Checkbox({ label: h('span', null, m.label, h('span', { class: 'vpn-hint' }, ' · ' + m.hint)), checked: modules.has(m.id), onChange: (e) => {
        if (e.target.checked) modules.add(m.id);
        else modules.delete(m.id);
        render();
      } });
      return c;
    });
    this.progressText = h('span', { class: 'vpn-progress' });
    const testOut = h('div', { class: 'vpn-test' });

    const render = () => {
      const st = this.state || s;
      const [dot, text] = this.statusText(st);
      const affectsWebviews = mode === 'all' || (mode === 'modules' && (modules.has('web') || modules.has('volna')));
      body.replaceChildren(...[
        // core
        h('div', { class: 'vpn-row' },
          h('div', { class: 'vpn-row-main' }, h('b', null, 'Ядро sing-box'),
            h('span', { class: 'vpn-sub' }, st.coreInstalled ? 'установлено' : 'нужно для VLESS: будет загружено из релизов SagerNet/sing-box на GitHub (~35 МБ)')),
          Button({ label: st.coreInstalled ? 'Обновить' : 'Установить', icon: 'download', variant: st.coreInstalled ? 'secondary' : 'primary', size: 'sm', onClick: async (e) => {
            const b = e.currentTarget;
            b.disabled = true;
            this.progressText.textContent = 'Поиск последней версии…';
            try {
              const v = await api.vpn.installCore();
              toast(`sing-box ${v} установлен`, 'ok');
              this.progressText.textContent = '';
              this.update(await api.vpn.get());
            } catch (err) {
              this.progressText.textContent = 'Ошибка: ' + err;
            } finally {
              b.disabled = false;
            }
          } })),
        this.progressText,
        // link
        h('div', { class: 'c-form-section' }, 'Подключение'),
        replacing
          ? h('div', { class: 'vpn-link' }, linkInput, h('p', { class: 'vpn-sub' }, 'Одна ссылка для всего приложения. Поддерживаются TCP, WebSocket, gRPC, HTTP/2, HTTPUpgrade; TLS и Reality; flow xtls-rprx-vision. Ссылка хранится зашифрованной (DPAPI).'))
          : h('div', { class: 'vpn-row' }, h('div', { class: 'vpn-row-main' }, Icon('vpn'), h('span', { class: 'c-mono' }, st.server || 'задано')),
            Button({ label: 'Заменить', variant: 'secondary', size: 'sm', onClick: () => {
              replacing = true;
              render();
              linkInput.focus();
            } })),
        // routing
        h('div', { class: 'c-form-section' }, 'Через VPN'),
        segs.el,
        mode === 'modules' ? h('div', { class: 'vpn-modules' }, ...checks.map((c) => c.el)) : null,
        mode === 'modules' ? this.sitesLine(modules.has('web')) : null,
        mode === 'all' ? h('p', { class: 'vpn-sub' }, 'Весь трафик Workspace: SSH, сайты и браузер, Bitwarden, Волна, загрузки обновлений.') : null,
        affectsWebviews && st.webviewsBound === false ? h('p', { class: 'vpn-warn' }, Icon('alert'), 'Сайты, браузер и звук Волны подключатся к VPN после перезапуска Workspace: их окна получают прокси при создании. Терминал переключится сразу.') : null,
        // status
        h('div', { class: 'vpn-status' }, Dot(dot), h('span', { class: 'vpn-status-text' }, text), h('div', { class: 'grow' }),
          st.active && st.status === 'on' ? Button({ label: 'Проверить', variant: 'secondary', size: 'sm', onClick: async () => {
            testOut.textContent = 'Проверка…';
            try {
              const r = await api.vpn.test();
              testOut.textContent = `Выход в интернет: ${r.ip}${r.country ? ' (' + r.country + ')' : ''} · ${r.ms} мс`;
            } catch (err) {
              testOut.textContent = String(err);
            }
          } }) : null,
          st.enabled
            ? Button({ label: 'Отключить', icon: 'vpn-off', variant: 'secondary', size: 'sm', onClick: () => this.connect(false) })
            : Button({ label: 'Подключить', icon: 'vpn', variant: 'primary', size: 'sm', onClick: async () => {
              // unsaved changes in the dialog are applied first
              if (replacing && linkInput.value.trim() || mode !== (st.mode === 'modules' ? 'modules' : 'all') || mode === 'modules') {
                if (!(await apply(true))) return;
              }
              this.connect(true);
            } })),
        st.status === 'error' && st.active ? h('button', { class: 'vpn-loglink', onclick: () => Logs.show() }, 'Открыть журнал ошибок') : null,
        testOut].filter(Boolean));
    };
    const apply = async (quiet) => {
      const link = replacing ? linkInput.value.trim() : null;
      if (mode === 'modules' && !modules.size && !Sites.list.some((x) => x.vpn)) {
        toast('Выберите хотя бы один модуль', 'error');
        return false;
      }
      try {
        const next = await api.vpn.set({ link: replacing && link ? link : null, mode, modules: [...modules] });
        this.update(next);
        s = next;
        replacing = !next.configured;
        linkInput.value = '';
        if (!quiet) toast('Настройки VPN сохранены', 'ok');
        render();
        return true;
      } catch (err) {
        toast(String(err), 'error', 6000);
        return false;
      }
    };
    this.renderDialog = render;
    render();

    const close = openModal({
      title: 'VPN (VLESS)',
      body,
      foot: [
        Button({ label: 'Закрыть', variant: 'secondary', onClick: () => close(null) }),
        Button({ label: 'Сохранить', variant: 'primary', onClick: () => apply(false) }),
      ],
      onClose: () => {
        this.renderDialog = null;
        this.progressText = null;
      },
    });
  },
};

// ---------------------------------------------------------------- error log viewer

const Logs = {
  async show(file = 'errors') {
    let info = { dir: '' };
    try {
      info = await api.logs.info();
    } catch { /* shown empty */ }
    const pre = h('pre', { class: 'log-view c-scroll', tabindex: '0' });
    const empty = { errors: 'Ошибок не записано', debug: 'Отладочный журнал пуст', vpn: 'sing-box ещё ничего не писал' };
    const load = async () => {
      const lines = await api.logs.tail(file === 'errors' ? 300 : 1000, file).catch(() => []);
      pre.textContent = lines.length ? lines.join('\n') : empty[file];
      pre.scrollTop = pre.scrollHeight;
    };
    const which = Segmented({ value: file, items: [{ value: 'errors', label: 'Ошибки' }, { value: 'debug', label: 'Отладка' }, { value: 'vpn', label: 'sing-box' }], onChange: (v) => { file = v; load(); } });
    const dbg = Switch({ label: 'Подробный отладочный журнал (debug.log)', checked: !!info.debug });
    dbg.input.addEventListener('change', async () => {
      try {
        await api.logs.setDebug(dbg.input.checked);
        toast(dbg.input.checked ? 'Отладочный журнал включён' : 'Отладочный журнал выключен', 'ok');
      } catch (e) {
        toast(String(e), 'error');
      }
    });
    await load();
    const close = openModal({
      title: 'Журналы',
      wide: true,
      body: h('div', { class: 'log-dialog' },
        h('p', { class: 'vpn-sub' }, 'Папка: ', h('span', { class: 'c-mono log-path' }, info.dir || '%APPDATA%\\Workspace\\logs'),
          h('br'), 'errors.log — ошибки; debug.log — все действия сайтов, окон, навигации и VPN по шагам; vpn.log — вывод sing-box. Время в UTC.'),
        h('div', { class: 'log-bar' }, which.el, h('div', { class: 'grow' }), dbg.el),
        pre),
      foot: [
        Button({ label: 'Очистить', icon: 'trash', variant: 'secondary', onClick: async () => {
          if (!(await confirmDialog('Очистить журналы', 'Файлы errors.log и debug.log будут удалены.', 'Очистить', true))) return;
          await api.logs.clear();
          load();
        } }),
        Button({ label: 'Обновить', icon: 'refresh', variant: 'secondary', onClick: load }),
        Button({ label: 'Открыть папку', icon: 'folder-open', variant: 'primary', onClick: () => api.logs.open().catch((e) => toast(String(e), 'error')) }),
      ],
    });
    return close;
  },
};
