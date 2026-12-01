'use strict';
// Web sites as rail modules (Jira, Confluence, Slack, ...).
//
// A site is shown in native child webviews laid over the #module-host area (src-tauri/src/sites.rs);
// each tab of the site is one webview, and all tabs share the site's own browser profile.
// Native webviews are drawn above this page, so while a dialog or menu of SSHC is open the
// site is hidden, and the notification flyout narrows it instead of covering it.

const Sites = {
  list: [], // [{ id, name, url, icon, background }]
  views: new Map(), // site id -> view
  activeId: null, // site shown now (null when another app is active)
  // tab labels stay unique even next to webviews of a previous page load that are still closing
  seq: Date.now() % 100000000,
  suspended: false,
  boundsSent: new Map(), // label -> last bounds sent to the webview
  // built-in web browser module: same machinery, no home domain, address bar, restored tabs
  browser: { id: 'browser', name: 'Браузер', url: 'about:blank', browser: true },
  icons: new Map(), // origin -> data: URL | null (browser tab icons)
  SEARCH: 'https://yandex.ru/search/?text=',

  async init() {
    await api.sites.reset().catch(() => {});
    // F5 / Ctrl+R over the Workspace interface would reload all of it (and drop the terminal tabs):
    // reload the open site instead, or do nothing
    window.addEventListener('keydown', (e) => {
      const reload = e.key === 'F5' || ((e.ctrlKey || e.metaKey) && !e.altKey && e.code === 'KeyR');
      if (!reload) return;
      // the terminal handles its own keys (Ctrl+R is reverse search in bash), Ctrl+Shift+R reconnects
      if (e.target instanceof Element && e.target.closest('.xterm')) return;
      if (e.shiftKey && Modules.active === 'ssh') return;
      e.preventDefault();
      const v = this.activeId && Modules.active.startsWith('site:') && this.views.get(this.activeId);
      if (v && v.active) api.sites.nav(v.active, 'reload').catch(() => {});
    }, true);
    try {
      this.list = (await api.sites.list()) || [];
    } catch {
      this.list = [];
    }
    // the webview's browser process died: replace the tab with a fresh one at the same address
    api.sites.onCrashed(async ({ label }) => {
      const id = this.siteOfLabel(label);
      const v = id && this.views.get(id);
      const t = v && v.tabs.find((x) => x.label === label);
      if (!t) return;
      api.logs.debug('sites', `вкладка ${label} упала, открываю заново ${t.url}`);
      const wasActive = v.active === label;
      const url = /^https?:/.test(t.url || '') ? t.url : this.get(id).url;
      v.tabs = v.tabs.filter((x) => x !== t);
      await api.sites.close(label).catch(() => {});
      this.boundsSent.delete(label);
      this.openTab(id, url, wasActive);
    });
    api.sites.onNewTab(({ label, url }) => {
      const id = this.siteOfLabel(label);
      if (id) this.openTab(id, url, true);
    });
    api.sites.onTitle(({ label, title }) => {
      const t = this.tab(label);
      if (!t) return;
      t.title = title;
      this.renderTabs(this.siteOfLabel(label));
      Modules.renderBadges();
    });
    api.sites.onLoad(({ label, url, state }) => {
      const t = this.tab(label);
      if (!t) return;
      const id = this.siteOfLabel(label);
      t.url = url;
      t.loading = state === 'loading';
      this.renderTabs(id);
      this.updateOmnibox(id);
      if (id === 'browser' && state === 'done') this.saveBrowserTabs();
    });
    api.sites.onNotify((n) => {
      const site = this.get(n.siteId);
      if (!site) return;
      Tray.push({
        source: 'site:' + site.id,
        label: n.label,
        nid: n.id,
        title: n.title || site.name,
        body: n.body,
      });
    });
    api.sites.onDownload(({ label, file, success }) => {
      const id = this.siteOfLabel(label);
      const site = id && this.get(id);
      if (!site) return;
      Tray.push({ source: 'site:' + id, title: success ? 'Файл загружен' : 'Загрузка не удалась', body: file || '' });
    });
    api.sites.onHotkey(({ label, key }) => this.hotkey(this.siteOfLabel(label), key));
    // the same tab shortcuts while focus is in SSHC's own tab strip / address bar
    document.addEventListener('keydown', (e) => {
      if (!this.activeId || hasOpenModal() || !e.ctrlKey || e.altKey || e.metaKey) return;
      const key = e.code === 'Tab' ? (e.shiftKey ? 'shift-tab' : 'tab') : !e.shiftKey && { KeyT: 't', KeyW: 'w', KeyL: 'l' }[e.code];
      if (!key) return;
      e.preventDefault();
      this.hotkey(this.activeId, key);
    });

    this.watchOverlays();
    window.addEventListener('resize', () => this.syncBounds());

    // sites marked "background" start right away so their notifications arrive
    setTimeout(() => {
      for (const s of this.list) if (s.background !== false) this.ensure(s.id);
    }, 1200);
  },

  get(id) {
    if (id === 'browser') return this.browser;
    return this.list.find((s) => s.id === id) || null;
  },

  hotkey(id, key) {
    if (/^[1-9]$/.test(key)) return Modules.showIndex(Number(key) - 1);
    const v = id && this.views.get(id);
    if (!v) return;
    const site = this.get(id);
    const i = v.tabs.findIndex((t) => t.label === v.active);
    if (key === 't') this.openTab(id, site.url, true);
    else if (key === 'w' && v.active) this.closeTab(id, v.active);
    else if ((key === 'tab' || key === 'shift-tab') && v.tabs.length > 1) {
      const next = v.tabs[(i + (key === 'tab' ? 1 : -1) + v.tabs.length) % v.tabs.length];
      this.activateTab(id, next.label);
    } else if (key === 'l') this.focusOmnibox(v);
  },

  focusOmnibox(v) {
    if (!v.omni) return;
    api.sites.focusMain().catch(() => {});
    setTimeout(() => {
      v.omni.focus();
      v.omni.select();
    }, 30);
  },

  // address bar text: a URL, a host, or a search query
  toUrl(text) {
    const s = String(text || '').trim();
    if (!s) return null;
    if (/^https?:\/\//i.test(s)) return s;
    if (!/\s/.test(s) && (/^[\w-]+(\.[\w-]+)+(:\d+)?([/?#].*)?$/.test(s) || /^localhost(:\d+)?([/?#].*)?$/i.test(s) || /^\d{1,3}(\.\d{1,3}){3}(:\d+)?([/?#].*)?$/.test(s))) {
      return (/^(localhost|\d)/i.test(s) ? 'http://' : 'https://') + s;
    }
    return this.SEARCH + encodeURIComponent(s);
  },

  saveBrowserTabs() {
    const v = this.views.get('browser');
    if (!v) return;
    const urls = v.tabs.map((t) => t.url).filter((u) => /^https?:/.test(u || ''));
    localStorage.setItem('browserTabs', JSON.stringify(urls.slice(0, 30)));
  },

  // favicon of a browser tab's site, fetched once per origin
  tabIcon(t) {
    let origin = null;
    try {
      const u = new URL(t.url);
      if (/^https?:$/.test(u.protocol)) origin = u.origin;
    } catch { /* about:blank */ }
    if (!origin) return null;
    if (!this.icons.has(origin)) {
      this.icons.set(origin, null);
      api.sites.favicon(origin).then((icon) => {
        if (!icon) return;
        this.icons.set(origin, icon);
        this.renderTabs('browser');
      }).catch(() => {});
    }
    return this.icons.get(origin);
  },

  siteOfLabel(label) {
    const m = /^site-([a-z0-9]+)-\d+$/.exec(label || '');
    return m && this.views.has(m[1]) ? m[1] : null;
  },

  tab(label) {
    const id = this.siteOfLabel(label);
    return id ? this.views.get(id).tabs.find((t) => t.label === label) || null : null;
  },

  // Unread hint taken from page titles: "(3) Slack", "[2] Jira", "* Slack"
  titleBadge(id) {
    const v = this.views.get(id);
    if (!v) return 0;
    let n = 0;
    for (const t of v.tabs) {
      const m = /^\s*[([](\d+)\+?[)\]]/.exec(t.title || '');
      if (m) n = Math.max(n, Number(m[1]));
      else if (/^\s*[*!•]\s/.test(t.title || '')) n = Math.max(n, -1);
    }
    return n; // -1: "something new" without a number
  },

  // ---------- list ----------

  async save() {
    try {
      await api.sites.save(this.list);
    } catch (e) {
      toast(String(e), 'error');
    }
    Modules.renderRail();
    Vpn.refresh();
  },

  async toggleVpn(site) {
    site.vpn = !site.vpn;
    await this.save();
    const st = Vpn.state || {};
    if (!site.vpn) toast(`${site.name}: напрямую`, 'ok');
    else if (!st.configured || !st.coreInstalled) toast(`${site.name}: VPN ещё не настроен — щит в трее → «Настройки VPN»`, 'info', 6000);
    else if (st.routes && st.routes.web) toast('Сейчас через VPN и так идут все сайты: см. настройки VPN', 'info', 5000);
    else toast(`${site.name}: через VPN (общий туннель)`, 'ok');
  },

  newId() {
    const a = 'abcdefghijklmnopqrstuvwxyz0123456789';
    let id;
    do id = Array.from(crypto.getRandomValues(new Uint8Array(8)), (b) => a[b % 36]).join('');
    while (this.get(id));
    return id;
  },

  normalizeUrl(raw) {
    let s = String(raw || '').trim();
    if (!s) return null;
    if (!/^https?:\/\//i.test(s)) s = 'https://' + s;
    try {
      const u = new URL(s);
      return u.hostname ? u.href : null;
    } catch {
      return null;
    }
  },

  editor(site) {
    const isNew = !site;
    const name = Input({ value: site?.name || '', placeholder: 'Jira' });
    const url = Input({ value: site?.url || '', placeholder: 'https://company.atlassian.net', mono: true });
    const bg = Switch({ label: 'Запускать при старте Workspace, чтобы приходили уведомления', checked: site ? site.background !== false : true });
    const vpn = Switch({ label: 'Через VPN', checked: !!site?.vpn });
    const domains = Input({ value: (site?.vpnDomains || []).join(', '), placeholder: 'например telegram.org, t.me', mono: true });
    const domainsRow = h('div', { class: 'site-vpn-domains', hidden: !site?.vpn }, domains,
      h('p', { class: 'site-form-hint' }, 'Домен самого сайта и его поддомены идут через VPN всегда. Здесь можно добавить другие домены, с которых сайт загружает данные.'));
    vpn.input.addEventListener('change', () => { domainsRow.hidden = !vpn.input.checked; });
    const err = h('p', { class: 'site-form-err', hidden: true });
    const form = h('form', {
      onsubmit: async (e) => {
        e.preventDefault();
        const href = this.normalizeUrl(url.value);
        if (!href) {
          err.textContent = 'Введите адрес сайта, например https://company.atlassian.net';
          err.hidden = false;
          url.focus();
          return;
        }
        const extra = domains.value.split(/[\s,;]+/).map((d) => d.trim().toLowerCase().replace(/^https?:\/\//, '').replace(/^\*\./, '').replace(/\/.*$/, '')).filter(Boolean);
        const bad = extra.find((d) => !/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(d));
        if (vpn.input.checked && bad) {
          err.textContent = `Неверный домен: ${bad}`;
          err.hidden = false;
          domains.focus();
          return;
        }
        const vpnFields = { vpn: vpn.input.checked, vpnDomains: vpn.input.checked ? [...new Set(extra)] : [] };
        const host = new URL(href).hostname.replace(/^www\./, '');
        const title = name.value.trim() || host.split('.')[0].replace(/^./, (c) => c.toUpperCase());
        close(true);
        if (isNew) {
          const s = { id: this.newId(), name: title, url: href, icon: null, background: bg.input.checked, ...vpnFields };
          this.list.push(s);
          await this.save();
          Modules.show('site:' + s.id);
          this.fetchIcon(s);
        } else {
          const urlChanged = site.url !== href;
          Object.assign(site, { name: title, url: href, background: bg.input.checked, ...vpnFields });
          if (urlChanged) site.icon = null;
          await this.save();
          if (urlChanged) {
            this.fetchIcon(site);
            const v = this.views.get(site.id);
            if (v) api.sites.nav(v.active, 'home:' + href).catch(() => {});
          }
        }
      },
    },
    Form([
      ['Адрес', url],
      ['Название', name],
      [null, bg.el],
      [null, vpn.el],
      [null, domainsRow],
    ]),
    h('p', { class: 'site-form-hint' }, 'Ссылки на страницы того же домена открываются вкладками внутри модуля, остальные — в браузере.'),
    err,
    h('button', { type: 'submit', hidden: true }));
    const close = openModal({
      title: isNew ? 'Добавить сайт' : 'Изменить сайт',
      body: form,
      foot: [
        Button({ label: 'Отмена', variant: 'secondary', onClick: () => close(null) }),
        Button({ label: isNew ? 'Добавить' : 'Сохранить', variant: 'primary', onClick: () => form.requestSubmit() }),
      ],
      initialFocus: 'input',
    });
    // address first: it's what people paste
    setTimeout(() => url.focus(), 0);
  },

  async fetchIcon(site) {
    try {
      const icon = await api.sites.favicon(site.url);
      if (icon && this.get(site.id)) {
        site.icon = icon;
        await this.save();
      }
    } catch { /* letter avatar stays */ }
  },

  async remove(site) {
    const ok = await confirmDialog('Удалить сайт', `«${site.name}» исчезнет из боковой панели. Вход на сайт сохранится в общем профиле веб-модулей.`, 'Удалить', true);
    if (!ok) return;
    const v = this.views.get(site.id);
    if (v) {
      for (const t of v.tabs) await api.sites.close(t.label).catch(() => {});
      v.el.remove();
      this.views.delete(site.id);
    }
    this.list = this.list.filter((s) => s !== site);
    Tray.clearSource('site:' + site.id);
    if (Modules.active === 'site:' + site.id) Modules.show('ssh');
    await this.save();
  },

  railMenu(site, x, y) {
    const v = this.views.get(site.id);
    Menu.show(x, y, [
      { label: 'Открыть', icon: 'globe', action: () => Modules.show('site:' + site.id) },
      v && { label: 'Обновить', icon: 'refresh', action: () => api.sites.nav(v.active, 'reload').catch(() => {}) },
      { label: 'Открыть в браузере', icon: 'external', action: () => (v ? api.sites.nav(v.active, 'external') : api.openExternal(site.url)) },
      '-',
      { label: site.vpn ? 'Через VPN ✓' : 'Через VPN', icon: site.vpn ? 'vpn' : 'vpn-off', action: () => this.toggleVpn(site) },
      { label: 'Изменить…', icon: 'edit', action: () => this.editor(site) },
      { label: 'Удалить', icon: 'trash', danger: true, action: () => this.remove(site) },
    ]);
  },

  // ---------- views and tabs ----------

  ensure(id) {
    let v = this.views.get(id);
    if (v) return v;
    const site = this.get(id);
    if (!site) return null;
    const tabsEl = h('div', { class: 'site-tabs', role: 'tablist' });
    const viewport = h('div', { class: 'site-viewport' },
      h('div', { class: 'site-placeholder' }, SiteIcon(site, 40), h('span', null, site.browser ? 'Введите адрес или поисковый запрос в строке выше' : site.name)));
    const nav = (action) => () => api.sites.nav(v.active, action).catch((e) => toast(String(e), 'error'));
    const bar = h('div', { class: 'site-bar' },
      tabsEl,
      IconButton({ icon: 'plus', size: 'sm', title: 'Новая вкладка', onClick: () => this.openTab(id, site.url, true) }),
      h('div', { class: 'grow' }),
      IconButton({ icon: 'back', size: 'sm', title: 'Назад', onClick: nav('back') }),
      IconButton({ icon: 'forward', size: 'sm', title: 'Вперёд', onClick: nav('forward') }),
      IconButton({ icon: 'refresh', size: 'sm', title: 'Обновить', onClick: nav('reload') }),
      IconButton({ icon: 'home', size: 'sm', title: 'Домашняя страница', onClick: () => api.sites.nav(v.active, 'home:' + site.url).catch(() => {}) }),
      bwButton(),
      IconButton({ icon: 'external', size: 'sm', title: 'Открыть в браузере', onClick: nav('external') }));
    let el, omni = null;
    if (site.browser) {
      // Chrome-like: tabs on top, then navigation buttons and the address bar
      omni = h('input', {
        class: 'c-input omnibox', type: 'text', spellcheck: 'false', autocomplete: 'off',
        placeholder: 'Введите адрес или поисковый запрос', 'aria-label': 'Адресная строка',
        onkeydown: (e) => {
          if (e.key === 'Escape') {
            this.updateOmnibox(id, true);
            api.sites.visible(v.active, true, true).catch(() => {});
          }
          if (e.key !== 'Enter') return;
          const url = this.toUrl(omni.value);
          if (!url || !v.active) return;
          const t = v.tabs.find((x) => x.label === v.active);
          if (t) t.url = url;
          this.sync(false);
          api.sites.nav(v.active, 'home:' + url).then(() => api.sites.visible(v.active, true, true)).catch((err) => toast(String(err), 'error'));
        },
        onfocus: () => omni.select(),
      });
      const tabsRow = h('div', { class: 'site-bar browser-tabs' },
        tabsEl,
        IconButton({ icon: 'plus', size: 'sm', title: 'Новая вкладка (Ctrl+T)', onClick: () => this.openTab(id, site.url, true) }));
      const toolbar = h('div', { class: 'site-bar browser-toolbar' },
        IconButton({ icon: 'back', size: 'sm', title: 'Назад (Alt+←)', onClick: nav('back') }),
        IconButton({ icon: 'forward', size: 'sm', title: 'Вперёд (Alt+→)', onClick: nav('forward') }),
        IconButton({ icon: 'refresh', size: 'sm', title: 'Обновить (F5)', onClick: nav('reload') }),
        h('div', { class: 'omnibox-wrap' }, Icon('search'), omni),
        bwButton(),
        IconButton({ icon: 'external', size: 'sm', title: 'Открыть в системном браузере', onClick: nav('external') }));
      el = h('div', { class: 'site-view browser', hidden: true }, tabsRow, toolbar, viewport);
    } else {
      el = h('div', { class: 'site-view', hidden: true }, bar, viewport);
    }
    $('#module-host').append(el);
    v = { id, el, tabsEl, viewport, omni, tabs: [], active: null };
    this.views.set(id, v);
    new ResizeObserver(() => this.syncBounds()).observe(viewport);
    let restore = [];
    if (site.browser) {
      try {
        restore = JSON.parse(localStorage.getItem('browserTabs') || '[]').filter((u) => /^https?:\/\//.test(u));
      } catch { /* none */ }
    }
    if (restore.length) restore.forEach((u, i) => this.openTab(id, u, i === restore.length - 1));
    else this.openTab(id, site.url, true);
    return v;
  },

  updateOmnibox(id, force = false) {
    const v = this.views.get(id);
    if (!v || !v.omni || (!force && document.activeElement === v.omni)) return;
    const t = v.tabs.find((x) => x.label === v.active);
    v.omni.value = t && /^https?:/.test(t.url || '') ? t.url : '';
  },

  rect(v) {
    // the hidden view has no layout yet: use the host area instead
    const r = (v.el.hidden ? $('#module-host') : v.viewport).getBoundingClientRect();
    return { x: Math.round(r.left), y: Math.round(r.top + (v.el.hidden ? 40 : 0)), w: Math.max(1, Math.round(r.width)), h: Math.max(1, Math.round(r.height - (v.el.hidden ? 40 : 0))) };
  },

  async openTab(id, url, activate) {
    const v = this.ensure(id);
    const site = this.get(id);
    if (!v || !site) return;
    if (v.tabs.length >= (site.browser ? 30 : 12)) return toast('Слишком много вкладок', 'error');
    const blank = url === 'about:blank';
    api.logs.debug('sites', `новая вкладка ${id}: ${url}${activate ? ' (активная)' : ''}`);
    const tab = { label: `site-${id}-${++this.seq}`, title: blank ? 'Новая вкладка' : site.browser ? '' : site.name, url, loading: !blank, shown: false };
    v.tabs.push(tab);
    if (activate || !v.active) v.active = tab.label;
    this.renderTabs(id);
    try {
      await api.sites.open({ siteId: id, label: tab.label, url, home: site.browser ? url : site.url, browser: !!site.browser, ...this.rect(v), visible: false });
      tab.ready = true;
    } catch (e) {
      api.logs.debug('sites', `вкладка ${tab.label} не открылась: ${e}`);
      v.tabs = v.tabs.filter((t) => t !== tab);
      if (v.active === tab.label) v.active = v.tabs[0]?.label || null;
      this.renderTabs(id);
      toast(`${site.name}: ${e}`, 'error');
      return;
    }
    this.sync(true);
    this.updateOmnibox(id, true);
    if (blank && tab.label === v.active) this.focusOmnibox(v);
  },

  async closeTab(id, label) {
    const v = this.views.get(id);
    if (!v) return;
    const i = v.tabs.findIndex((t) => t.label === label);
    if (i < 0) return;
    v.tabs.splice(i, 1);
    await api.sites.close(label).catch(() => {});
    if (v.active === label) v.active = (v.tabs[i] || v.tabs[i - 1])?.label || null;
    if (id === 'browser') this.saveBrowserTabs();
    if (!v.tabs.length) return this.openTab(id, this.get(id).url, true);
    this.renderTabs(id);
    this.sync(true);
    this.updateOmnibox(id, true);
  },

  activateTab(id, label) {
    const v = this.views.get(id);
    if (!v || v.active === label) return;
    v.active = label;
    this.renderTabs(id);
    this.sync(true);
    this.updateOmnibox(id, true);
  },

  renderTabs(id) {
    const v = this.views.get(id);
    const site = this.get(id);
    if (!v || !site) return;
    v.tabsEl.replaceChildren(...v.tabs.map((t) => {
      const title = (t.title || '').trim() || (site.browser ? (t.url && t.url !== 'about:blank' ? t.url.replace(/^https?:\/\//, '') : 'Новая вкладка') : site.name);
      const icon = site.browser ? this.tabIcon(t) : null;
      return h('div', {
        class: cx('site-tab', t.label === v.active && 'active', t.loading && 'loading'),
        role: 'tab',
        'aria-selected': String(t.label === v.active),
        title: t.url ? `${title}\n${t.url}` : title,
        onmousedown: (e) => {
          if (e.button === 1) {
            e.preventDefault();
            this.closeTab(id, t.label);
          }
        },
        onclick: () => this.activateTab(id, t.label),
      },
      t.loading ? h('span', { class: 'site-spinner' }) : site.browser ? (icon ? h('img', { class: 'site-icon', src: icon, alt: '', width: 16, height: 16 }) : Icon('globe')) : SiteIcon(site, 14),
      h('span', { class: 'site-tab-title' }, title),
      h('button', {
        class: 'site-tab-close',
        title: 'Закрыть вкладку',
        'aria-label': 'Закрыть вкладку',
        onclick: (e) => {
          e.stopPropagation();
          this.closeTab(id, t.label);
        },
      }, Icon('x')));
    }));
  },

  // Called by Modules.show: the site to display, or null.
  show(id) {
    this.activeId = id;
    for (const [vid, v] of this.views) v.el.hidden = vid !== id;
    if (id) this.ensure(id).el.hidden = false;
    this.sync(true);
  },

  // Shows exactly the active tab of the active site (unless an overlay is open).
  sync(focus = false) {
    for (const [id, v] of this.views) {
      for (const t of v.tabs) {
        if (!t.ready) continue;
        // an empty browser tab shows SSHC's own placeholder instead of a white page
        const want = !this.suspended && id === this.activeId && t.label === v.active && t.url !== 'about:blank';
        if (want) this.setBounds(t.label, this.rect(v));
        if (want !== t.shown || (want && focus)) {
          if (want !== t.shown) api.logs.debug('sites', `${want ? 'показать' : 'скрыть'} ${t.label} (${t.url || ''})${this.suspended ? ' — открыт диалог/меню' : ''}`);
          t.shown = want;
          api.sites.visible(t.label, want, want && focus).catch(() => {});
        }
      }
    }
  },

  // re-applies bounds and visibility of the shown tab (and the Bitwarden panel) from scratch
  refresh() {
    const v = this.activeId && this.views.get(this.activeId);
    api.logs.debug('sites', `refresh ${this.activeId || '-'} ${v ? v.active : ''}${this.suspended ? ' (скрыты)' : ''}`);
    if (v && !this.suspended) {
      const t = v.tabs.find((x) => x.label === v.active);
      if (t && t.ready && t.shown) {
        this.setBounds(t.label, this.rect(v), true);
        api.sites.visible(t.label, true, false).catch(() => {});
      }
    }
    Bitwarden.sync();
  },

  // sends the bounds only when they changed
  setBounds(label, r, force = false) {
    const key = `${r.x},${r.y},${r.w},${r.h}`;
    if (!force && this.boundsSent.get(label) === key) return;
    this.boundsSent.set(label, key);
    api.sites.bounds(label, r).catch(() => this.boundsSent.delete(label));
  },

  syncBounds() {
    const v = this.activeId && this.views.get(this.activeId);
    if (v && !this.suspended) {
      const t = v.tabs.find((x) => x.label === v.active);
      if (t && t.ready) this.setBounds(t.label, this.rect(v));
    }
    Bitwarden.placePanel();
  },

  // Dialogs and menus of SSHC would be drawn under the native webview: hide the site meanwhile.
  watchOverlays() {
    const check = () => {
      const menuOpen = !!(Menu.el && !Menu.el.hidden);
      const s = hasOpenModal() || menuOpen;
      if (s === this.suspended) return;
      api.logs.debug('sites', s ? 'диалог или меню открыт: сайты скрыты' : 'диалог закрыт: сайты снова видны');
      this.suspended = s;
      this.sync(false);
      Bitwarden.sync();
      if (!s && this.activeId) api.sites.focusMain().catch(() => {});
    };
    const watched = new WeakSet();
    const attach = () => {
      for (const el of [$('#modal-root'), Menu.el]) {
        if (!el || watched.has(el)) continue;
        watched.add(el);
        new MutationObserver(check).observe(el, { childList: true, attributes: true, attributeFilter: ['hidden'] });
      }
    };
    new MutationObserver(() => {
      attach();
      check();
    }).observe(document.body, { childList: true });
    attach();
  },
};

function bwButton() {
  const b = IconButton({ icon: 'vault', size: 'sm', title: 'Bitwarden (боковая панель)', onClick: () => Bitwarden.togglePanel() });
  b.classList.add('bw-toggle');
  b.classList.toggle('on', Bitwarden.panelOpen && Bitwarden.status.installed);
  return b;
}

// Site avatar: its favicon, or the first letter on a color derived from the name.
function SiteIcon(site, size = 20) {
  if (site.browser) return Icon('globe', size);
  if (site.icon && /^data:image\//.test(site.icon)) {
    return h('img', { class: 'site-icon', src: site.icon, alt: '', width: size, height: size, style: { width: size + 'px', height: size + 'px' } });
  }
  let hash = 0;
  for (const ch of site.name || '?') hash = (hash * 31 + ch.codePointAt(0)) >>> 0;
  return h('span', {
    class: 'site-icon letter',
    style: { width: size + 'px', height: size + 'px', fontSize: Math.round(size * 0.55) + 'px', background: `hsl(${hash % 360} 55% 48%)` },
  }, (site.name || '?').trim().charAt(0).toUpperCase());
}
