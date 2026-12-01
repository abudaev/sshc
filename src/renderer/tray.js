'use strict';
// Bottom-right tray (clock, notification bell) and the notification center flyout with a
// mini calendar, in the manner of Windows 11. Notifications come from the web sites in the rail.

const Tray = {
  items: [], // [{ key, source, label, nid, title, body, at, read }]
  dnd: false,
  open: false,

  init() {
    try {
      this.items = JSON.parse(localStorage.getItem('notifications') || '[]').filter((n) => n && n.key);
    } catch {
      this.items = [];
    }
    this.dnd = localStorage.getItem('dnd') === '1';

    this.timeEl = h('span', { class: 'tray-time' });
    this.dateEl = h('span', { class: 'tray-date' });
    this.countEl = h('span', { class: 'tray-count', hidden: true });
    this.bellIcon = h('span', { class: 'tray-bell' });
    this.ticker = h('div', { class: 'tray-ticker', role: 'status', 'aria-live': 'polite' });
    this.button = h('button', {
      class: 'tray-btn',
      title: 'Уведомления и календарь (Win+N)',
      'aria-label': 'Уведомления и календарь',
      'aria-expanded': 'false',
      onclick: () => this.toggle(),
    }, this.bellIcon, this.countEl, h('span', { class: 'tray-clock' }, this.timeEl, this.dateEl));
    $('#tray').append(this.ticker, this.button);

    // flyout: notifications on top, calendar below
    this.listEl = h('div', { class: 'nc-list c-scroll' });
    this.dndBtn = IconButton({ icon: 'bell', size: 'sm', onClick: () => this.setDnd(!this.dnd) });
    this.clearBtn = h('button', { class: 'nc-clear', onclick: () => this.clearAll() }, 'Очистить все');
    this.calTitle = h('button', { class: 'cal-title', title: 'К сегодняшнему дню', onclick: () => this.calGo(0, true) });
    this.calGrid = h('div', { class: 'cal-grid', role: 'grid' });
    this.calDay = h('div', { class: 'cal-day' });
    this.flyout = h('div', { id: 'flyout', role: 'dialog', 'aria-label': 'Центр уведомлений', hidden: true },
      h('section', { class: 'nc c-card' },
        h('header', { class: 'nc-head' }, h('h2', null, 'Уведомления'), h('div', { class: 'grow' }), this.dndBtn, this.clearBtn),
        this.listEl),
      h('section', { class: 'cal c-card' },
        h('header', { class: 'cal-head' }, this.calDay),
        h('div', { class: 'cal-nav' },
          this.calTitle,
          h('div', { class: 'grow' }),
          IconButton({ icon: 'chevron-up', size: 'sm', title: 'Предыдущий месяц', onClick: () => this.calGo(-1) }),
          IconButton({ icon: 'chevron-down', size: 'sm', title: 'Следующий месяц', onClick: () => this.calGo(1) })),
        this.calGrid));
    this.toasts = h('div', { id: 'nc-toasts', 'aria-live': 'polite' });
    document.body.append(this.flyout, this.toasts);

    document.addEventListener('mousedown', (e) => {
      if (this.open && !this.flyout.contains(e.target) && !this.button.contains(e.target)) this.toggle(false);
    });
    document.addEventListener('keydown', (e) => {
      if (this.open && e.key === 'Escape') {
        e.stopPropagation();
        this.toggle(false);
      }
      // Win+N is taken by Windows itself; Ctrl+Alt+N works inside SSHC
      if (e.ctrlKey && e.altKey && e.code === 'KeyN') {
        e.preventDefault();
        this.toggle();
      }
    }, true);

    this.calMonth = this.monthStart(new Date());
    this.tickClock();
    this.render();
  },

  // ---------- clock ----------

  tickClock() {
    const now = new Date();
    this.timeEl.textContent = now.toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' });
    this.dateEl.textContent = now.toLocaleDateString('ru-RU', { day: '2-digit', month: '2-digit', year: 'numeric' });
    this.button.title = now.toLocaleDateString('ru-RU', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' }) + '\nУведомления и календарь (Ctrl+Alt+N)';
    if (this.open && this.lastDay !== now.toDateString()) this.renderCalendar();
    this.lastDay = now.toDateString();
    clearTimeout(this.clockTimer);
    this.clockTimer = setTimeout(() => this.tickClock(), 60000 - (now.getSeconds() * 1000 + now.getMilliseconds()) + 50);
  },

  // ---------- flyout ----------

  toggle(force) {
    const open = force ?? !this.open;
    if (open === this.open) return;
    this.open = open;
    api.logs.debug('tray', open ? 'центр уведомлений открыт' : 'центр уведомлений закрыт');
    this.flyout.hidden = !open;
    this.button.classList.toggle('active', open);
    this.button.setAttribute('aria-expanded', String(open));
    document.body.classList.toggle('flyout-open', open);
    if (open) {
      this.calMonth = this.monthStart(new Date());
      this.renderCalendar();
      // opening the center marks everything as seen
      let changed = false;
      for (const n of this.items) if (!n.read) (n.read = true), (changed = true);
      if (changed) this.persist();
      this.render();
      requestAnimationFrame(() => this.flyout.classList.add('open'));
    } else {
      this.flyout.classList.remove('open');
    }
    // the active site narrows to make room (native webviews can't be covered)
    requestAnimationFrame(() => {
      Sites.syncBounds();
      Bitwarden.sync();
    });
    // once more after the layout has settled: the final size and a fresh paint of the site
    clearTimeout(this.resyncTimer);
    this.resyncTimer = setTimeout(() => Sites.refresh(), 300);
  },

  setDnd(v) {
    this.dnd = v;
    localStorage.setItem('dnd', v ? '1' : '');
    this.render();
  },

  // ---------- notifications ----------

  push(n) {
    const item = {
      key: Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
      source: n.source,
      label: n.label || null,
      nid: Number.isFinite(n.nid) ? n.nid : null,
      title: String(n.title || '').slice(0, 200),
      body: String(n.body || '').slice(0, 600),
      at: Date.now(),
      read: false,
    };
    // in front of the user already: keep it in the center, but quietly
    const inFront = Modules.active === n.source && document.hasFocus();
    if (inFront || this.open) item.read = true;
    this.items.unshift(item);
    if (this.items.length > 100) this.items.length = 100;
    this.persist();
    this.render();
    if (!item.read && !this.dnd) this.toast(item);
  },

  persist() {
    // labels belong to the current run (webviews are recreated on restart)
    localStorage.setItem('notifications', JSON.stringify(this.items.map((n) => ({ ...n, label: null, nid: null }))));
  },

  unread(source) {
    return this.items.filter((n) => !n.read && (!source || n.source === source)).length;
  },

  dismiss(key) {
    this.items = this.items.filter((n) => n.key !== key);
    this.persist();
    this.render();
  },

  clearAll() {
    this.items = [];
    this.persist();
    this.render();
  },

  clearSource(source) {
    this.items = this.items.filter((n) => n.source !== source);
    this.persist();
    this.render();
  },

  markRead(source) {
    let changed = false;
    for (const n of this.items) if (n.source === source && !n.read) (n.read = true), (changed = true);
    if (changed) {
      this.persist();
      this.render();
    }
  },

  activate(n) {
    this.toggle(false);
    if (Modules.exists(n.source)) Modules.show(n.source);
    if (n.label && n.nid != null) api.sites.notificationClick(n.label, n.nid).catch(() => {});
    this.dismiss(n.key);
  },

  sourceInfo(source) {
    const site = source && source.startsWith('site:') ? Sites.get(source.slice(5)) : null;
    return site ? { name: site.name, icon: SiteIcon(site, 16) } : { name: 'Workspace', icon: h('span', { class: 'site-icon letter', style: { width: '16px', height: '16px', fontSize: '9px', background: 'var(--accent)' } }, 'W') };
  },

  when(at) {
    const d = new Date(at);
    const diff = Date.now() - at;
    if (diff < 60000) return 'сейчас';
    if (diff < 3600000) return `${Math.floor(diff / 60000)} мин назад`;
    if (new Date().toDateString() === d.toDateString()) return d.toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' });
    return d.toLocaleDateString('ru-RU', { day: 'numeric', month: 'short' }) + ', ' + d.toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' });
  },

  card(n, toast = false) {
    const close = h('button', {
      class: 'nc-x',
      title: toast ? 'Скрыть' : 'Удалить уведомление',
      'aria-label': 'Закрыть',
      onclick: (e) => {
        e.stopPropagation();
        if (toast) this.hideToast(e.currentTarget.closest('.nc-card'));
        else this.dismiss(n.key);
      },
    }, Icon('x'));
    return h('div', {
      class: cx('nc-card', !n.read && 'unread', toast && 'toast'),
      role: 'button',
      tabindex: '0',
      onclick: () => this.activate(n),
      onkeydown: (e) => {
        if (e.key === 'Enter') this.activate(n);
        if (e.key === 'Delete') this.dismiss(n.key);
      },
    },
    h('div', { class: 'nc-title' }, n.title),
    n.body ? h('div', { class: 'nc-body' }, n.body) : null,
    h('div', { class: 'nc-time' }, this.when(n.at)),
    close);
  },

  render() {
    const unread = this.unread();
    this.countEl.hidden = unread === 0;
    this.countEl.textContent = unread > 99 ? '99+' : String(unread);
    this.bellIcon.replaceChildren(Icon(this.dnd ? 'bell-off' : 'bell'));
    this.button.classList.toggle('has-unread', unread > 0);
    this.dndBtn.replaceChildren(Icon(this.dnd ? 'bell-off' : 'bell'));
    this.dndBtn.title = this.dnd ? 'Не беспокоить: включено (всплывающие уведомления скрыты)' : 'Не беспокоить: выключено';
    this.dndBtn.classList.toggle('on', this.dnd);
    this.clearBtn.hidden = !this.items.length;
    Modules.renderBadges?.();
    if (!this.open) return;

    if (!this.items.length) {
      this.listEl.replaceChildren(h('div', { class: 'nc-empty' }, Icon('bell'), h('span', null, 'Новых уведомлений нет')));
      return;
    }
    // grouped by source, most recent group first
    const groups = new Map();
    for (const n of this.items) {
      if (!groups.has(n.source)) groups.set(n.source, []);
      groups.get(n.source).push(n);
    }
    this.listEl.replaceChildren(...[...groups].map(([source, list]) => {
      const info = this.sourceInfo(source);
      return h('div', { class: 'nc-group' },
        h('div', { class: 'nc-group-head' }, info.icon, h('span', null, info.name), h('div', { class: 'grow' }),
          h('button', { class: 'nc-x', title: 'Очистить группу', 'aria-label': 'Очистить группу', onclick: () => this.clearSource(source) }, Icon('x'))),
        ...list.slice(0, 20).map((n) => this.card(n)));
    }));
  },

  // ---------- toasts ----------

  toast(n) {
    // over a site the native webview would cover the toast: use the taskbar ticker instead
    if (document.body.dataset.app === 'site') {
      const info = this.sourceInfo(n.source);
      this.ticker.replaceChildren(...[info.icon, h('b', null, n.title), n.body ? h('span', null, n.body) : null].filter(Boolean));
      this.ticker.onclick = () => this.activate(n);
      this.ticker.classList.add('show');
      clearTimeout(this.tickerTimer);
      this.tickerTimer = setTimeout(() => this.ticker.classList.remove('show'), 7000);
      return;
    }
    const info = this.sourceInfo(n.source);
    const card = this.card(n, true);
    card.prepend(h('div', { class: 'nc-group-head' }, info.icon, h('span', null, info.name)));
    this.toasts.prepend(card);
    while (this.toasts.childElementCount > 3) this.toasts.lastElementChild.remove();
    requestAnimationFrame(() => card.classList.add('open'));
    let timer = setTimeout(() => this.hideToast(card), 6000);
    card.addEventListener('mouseenter', () => clearTimeout(timer));
    card.addEventListener('mouseleave', () => (timer = setTimeout(() => this.hideToast(card), 2500)));
  },

  hideToast(card) {
    if (!card || !card.isConnected) return;
    card.classList.remove('open');
    setTimeout(() => card.remove(), 200);
  },

  // ---------- calendar ----------

  monthStart(d) {
    return new Date(d.getFullYear(), d.getMonth(), 1);
  },

  calGo(delta, today = false) {
    this.calMonth = today ? this.monthStart(new Date()) : new Date(this.calMonth.getFullYear(), this.calMonth.getMonth() + delta, 1);
    this.renderCalendar();
  },

  renderCalendar() {
    const now = new Date();
    const day = now.toLocaleDateString('ru-RU', { weekday: 'long', day: 'numeric', month: 'long' });
    this.calDay.textContent = day.charAt(0).toUpperCase() + day.slice(1);
    const m = this.calMonth;
    const title = m.toLocaleDateString('ru-RU', { month: 'long', year: 'numeric' }).replace(/\s*г\.?$/, '');
    this.calTitle.textContent = title.charAt(0).toUpperCase() + title.slice(1);
    // Monday-first grid of 6 weeks
    const offset = (m.getDay() + 6) % 7;
    const start = new Date(m.getFullYear(), m.getMonth(), 1 - offset);
    const cells = ['Пн', 'Вт', 'Ср', 'Чт', 'Пт', 'Сб', 'Вс'].map((d, i) => h('span', { class: cx('cal-wd', i > 4 && 'weekend'), role: 'columnheader' }, d));
    for (let i = 0; i < 42; i++) {
      const d = new Date(start.getFullYear(), start.getMonth(), start.getDate() + i);
      const isToday = d.toDateString() === now.toDateString();
      cells.push(h('span', {
        class: cx('cal-d', d.getMonth() !== m.getMonth() && 'other', isToday && 'today', (d.getDay() === 0 || d.getDay() === 6) && 'weekend'),
        role: 'gridcell',
        'aria-current': isToday ? 'date' : null,
        title: d.toLocaleDateString('ru-RU', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' }),
      }, String(d.getDate())));
    }
    this.calGrid.replaceChildren(...cells);
  },
};
