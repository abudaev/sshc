'use strict';
// Bitwarden for the web modules: the extension's window as a module in the rail ("bw-main")
// and as a side panel next to any site or the browser ("bw-panel"). Both are native webviews
// on the shared web profile, so the vault is the same one the sites' autofill uses.

const Bitwarden = {
  status: { installed: false, version: null },
  panelOpen: false,
  opened: new Set(), // labels whose webview exists
  shown: new Map(), // label -> visible
  busy: false,
  failed: null, // error text after the extension couldn't be opened; no retries until "Повторить"
  pending: new Set(),
  rects: new Map(), // label -> last bounds sent

  async init() {
    this.panelOpen = localStorage.getItem('bwPanel') === '1';
    api.bw.onProgress(({ stage, pct }) => this.renderProgress(stage, pct));
    // the extension's page process died (both windows share it): drop the window, open a new one
    api.bwEvents.onCrashed(async ({ label }) => {
      api.logs.debug('bitwarden', `${label} упал, пересоздаю`);
      this.opened.delete(label);
      this.shown.delete(label);
      this.rects.delete(label);
      await api.sites.close(label).catch(() => {});
      clearTimeout(this.crashTimer);
      this.crashTimer = setTimeout(() => this.sync(), 800);
    });
    // Bitwarden wants its own window (unlock, passkey…): show the side panel instead
    api.bwEvents.onPopout(() => {
      if (!this.status.installed) return;
      if (!Modules.active.startsWith('site:')) return Modules.show('bitwarden');
      if (!this.panelOpen) this.togglePanel();
      else this.sync(true);
    });
    this.view = h('div', { class: 'bw-view', hidden: true });
    $('#module-host').append(this.view);
    new ResizeObserver(() => this.sync()).observe(this.view);
    window.addEventListener('resize', () => this.sync());
    await this.refresh();
  },

  async refresh() {
    try {
      this.status = await api.bw.status();
    } catch {
      this.status = { installed: false };
    }
    this.renderView();
    for (const b of document.querySelectorAll('.bw-toggle')) b.classList.toggle('on', this.panelOpen && this.status.installed);
  },

  // ---------- module page (install / about) ----------

  renderView() {
    const st = this.status;
    this.bar = Progress({ value: 0, thin: true });
    this.progress = h('div', { class: 'bw-progress', hidden: true }, h('div', { class: 'bw-progress-text' }), this.bar.el);
    if (st.installed) {
      // shown under the extension's own window while it loads (or instead of it after an error)
      this.view.replaceChildren(h('div', { class: 'site-placeholder' }, Icon('vault'), h('span', null, `Bitwarden ${st.version || ''}`),
        this.failed ? h('div', { class: 'bw-error' }, 'Не удалось открыть расширение: ' + this.failed, h('br'), 'Подробности в журнале ошибок') : null,
        h('div', { class: 'bw-actions' },
          this.failed ? Button({ label: 'Повторить', icon: 'refresh', variant: 'primary', size: 'sm', onClick: () => { this.failed = null; this.renderView(); this.sync(true); } }) : null,
          this.failed ? Button({ label: 'Журнал', icon: 'file', variant: 'secondary', size: 'sm', onClick: () => Logs.show() }) : null,
          Button({ label: 'Обновить', icon: 'refresh', variant: 'secondary', size: 'sm', onClick: () => this.install() }),
          Button({ label: 'Удалить', icon: 'trash', variant: 'secondary', size: 'sm', onClick: () => this.uninstall() }))));
      return;
    }
    this.view.replaceChildren(h('div', { class: 'bw-install c-card' },
      h('div', { class: 'bw-logo' }, Icon('vault')),
      h('h2', null, 'Bitwarden для сайтов'),
      h('p', null, 'Менеджер паролей работает во всех веб-модулях: подставляет логины на сайтах и открывается боковой панелью кнопкой ', h('b', null, 'Bitwarden'), ' на панели любого сайта или браузера.'),
      h('p', { class: 'bw-note' }, 'Будет загружена официальная сборка расширения для Chrome из релизов bitwarden/clients на GitHub (около 35 МБ). Хранилище открывается один раз для всех сайтов.'),
      this.progress,
      Button({ label: 'Установить Bitwarden', icon: 'download', variant: 'primary', onClick: () => this.install() })));
  },

  renderProgress(stage, pct) {
    if (!this.progress) return;
    this.progress.hidden = false;
    this.progress.querySelector('.bw-progress-text').textContent = pct > 0 && pct < 1 ? `${stage} · ${Math.round(pct * 100)}%` : stage;
    this.bar.set(pct * 100);
  },

  async install() {
    if (this.busy) return;
    this.busy = true;
    const btn = this.view.querySelector('.c-btn.primary');
    if (btn) btn.disabled = true;
    try {
      const version = await api.bw.install();
      toast(`Bitwarden ${version} установлен. Обновите открытые сайты, чтобы на них заработало автозаполнение.`, 'ok', 6000);
      await this.refresh();
      this.sync();
    } catch (e) {
      toast('Bitwarden: ' + e, 'error', 6000);
      if (btn) btn.disabled = false;
      this.renderProgress('Ошибка: ' + e, 0);
    } finally {
      this.busy = false;
    }
  },

  async uninstall() {
    if (!(await confirmDialog('Удалить Bitwarden', 'Расширение будет удалено из Workspace. Данные хранилища остаются на сервере Bitwarden.', 'Удалить', true))) return;
    for (const l of [...this.opened]) await api.sites.close(l).catch(() => {});
    this.opened.clear();
    this.shown.clear();
    this.rects.clear();
    await api.bw.remove().catch((e) => toast(String(e), 'error'));
    await this.refresh();
  },

  // ---------- side panel ----------

  togglePanel() {
    if (!this.status.installed) {
      Modules.show('bitwarden');
      return;
    }
    this.panelOpen = !this.panelOpen;
    localStorage.setItem('bwPanel', this.panelOpen ? '1' : '');
    for (const b of document.querySelectorAll('.bw-toggle')) b.classList.toggle('on', this.panelOpen);
    this.sync(true);
  },

  // the panel sits right of the active site's viewport (which narrows for it, see styles.css)
  panelVisible() {
    return this.panelOpen && this.status.installed && Modules.active.startsWith('site:') && !Tray.open;
  },

  rect(el) {
    const r = el.getBoundingClientRect();
    return { x: Math.round(r.left), y: Math.round(r.top), w: Math.max(1, Math.round(r.width)), h: Math.max(1, Math.round(r.height)) };
  },

  async show(label, rect, focus) {
    if (this.failed || (this.pending.has(label) && !this.opened.has(label))) return;
    // nothing changed: no call at all (every move/resize makes the extension lay out again)
    const key = `${rect.x},${rect.y},${rect.w},${rect.h}`;
    if (this.opened.has(label) && this.shown.get(label) && this.rects.get(label) === key && !focus) return;
    this.rects.set(label, key);
    this.pending.add(label);
    try {
      await api.bw.open(label, rect); // creates or moves + shows
      this.opened.add(label);
      this.shown.set(label, true);
      if (focus) api.sites.visible(label, true, true).catch(() => {});
    } catch (e) {
      this.opened.delete(label);
      this.rects.delete(label);
      this.failed = String(e);
      toast('Bitwarden: ' + e, 'error', 7000);
      this.renderView();
    } finally {
      this.pending.delete(label);
    }
  },

  hide(label) {
    if (!this.opened.has(label) || this.shown.get(label) === false) return;
    api.logs.debug('bitwarden', 'скрыть ' + label);
    this.shown.set(label, false);
    api.sites.visible(label, false).catch(() => {});
  },

  sync(focus = false) {
    document.body.classList.toggle('bw-panel', this.panelVisible());
    const suspended = Sites.suspended;
    // module page
    if (Modules.active === 'bitwarden' && this.status.installed && !suspended) {
      this.show('bw-main', this.rect(this.view), focus);
    } else this.hide('bw-main');
    // side panel: placed right of the site's viewport. The viewport narrows for it through the
    // body class; its ResizeObserver then calls Sites.syncBounds -> placePanel. No call back into
    // Sites from here (that was a loop re-laying both webviews every frame).
    if (this.panelVisible() && !suspended) {
      requestAnimationFrame(() => this.placePanel(focus));
    } else this.hide('bw-panel');
  },

  placePanel(focus = false) {
    if (!this.panelVisible() || Sites.suspended) return;
    const vp = Sites.activeId && Sites.views.get(Sites.activeId)?.viewport;
    if (!vp) return;
    const r = vp.getBoundingClientRect();
    if (r.width < 2) return;
    this.show('bw-panel', { x: Math.round(r.right + 12), y: Math.round(r.top), w: 380, h: Math.max(1, Math.round(r.height)) }, focus);
  },
};
