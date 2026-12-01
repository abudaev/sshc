// Injected into every site page (main frame) before its own scripts.
// Routes Web Notifications to the SSHC notification center and forwards Ctrl+Alt+1..9.
// The page can reach only the "sitebridge" commands (see capabilities/sites.json).
(() => {
  if (window.__sshcShim) return;
  window.__sshcShim = true;
  const call = (cmd, args) => {
    try {
      const t = window.__TAURI_INTERNALS__;
      if (t && t.invoke) t.invoke('plugin:sitebridge|' + cmd, args).catch(() => {});
    } catch (_) { /* ignore */ }
  };

  const live = new Map();
  let seq = 0;

  class SshcNotification extends EventTarget {
    constructor(title, options) {
      super();
      const o = options || {};
      this.title = String(title ?? '');
      this.body = String(o.body ?? '');
      this.tag = String(o.tag ?? '');
      this.icon = String(o.icon ?? '');
      this.data = o.data ?? null;
      this.silent = !!o.silent;
      this.onclick = this.onshow = this.onclose = this.onerror = null;
      this._id = ++seq;
      live.set(this._id, this);
      if (live.size > 200) live.delete(live.keys().next().value);
      call('notify', { n: { id: this._id, title: this.title, body: this.body, tag: this.tag } });
      setTimeout(() => this._fire('show'), 0);
    }
    _fire(type) {
      const ev = new Event(type, { cancelable: true });
      const h = this['on' + type];
      try { if (typeof h === 'function') h.call(this, ev); } catch (e) { setTimeout(() => { throw e; }); }
      this.dispatchEvent(ev);
    }
    close() {
      if (live.delete(this._id)) this._fire('close');
    }
    static get permission() { return 'granted'; }
    static requestPermission(cb) {
      if (typeof cb === 'function') cb('granted');
      return Promise.resolve('granted');
    }
    static get maxActions() { return 0; }
  }
  Object.defineProperty(window, 'Notification', { value: SshcNotification, writable: true, configurable: true });

  if (window.ServiceWorkerRegistration) {
    window.ServiceWorkerRegistration.prototype.showNotification = function (title, options) {
      new SshcNotification(title, options);
      return Promise.resolve();
    };
    window.ServiceWorkerRegistration.prototype.getNotifications = function () { return Promise.resolve([]); };
  }

  const perms = navigator.permissions;
  if (perms && perms.query) {
    const query = perms.query.bind(perms);
    perms.query = (d) => (d && d.name === 'notifications'
      ? Promise.resolve(Object.assign(new EventTarget(), { name: 'notifications', state: 'granted', status: 'granted', onchange: null }))
      : query(d));
  }

  // called by SSHC when the notification is clicked in its notification center
  Object.defineProperty(window, '__sshcNotificationClick', {
    value: (id) => {
      const n = live.get(id);
      if (!n) return;
      try { window.focus(); } catch (_) { /* ignore */ }
      n._fire('click');
    },
  });

  // shortcuts that belong to SSHC (app switching, tabs)
  window.addEventListener('keydown', (e) => {
    let key = null;
    if (e.ctrlKey && e.altKey && !e.shiftKey && /^Digit[1-9]$/.test(e.code)) key = e.code.slice(5);
    else if (e.ctrlKey && !e.altKey && !e.metaKey) {
      if (e.code === 'Tab') key = e.shiftKey ? 'shift-tab' : 'tab';
      else if (!e.shiftKey && e.code === 'KeyT') key = 't';
      else if (!e.shiftKey && e.code === 'KeyW') key = 'w';
      else if (!e.shiftKey && e.code === 'KeyL') key = 'l';
    }
    if (!key) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    call('hotkey', { key });
  }, true);
})();
