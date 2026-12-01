'use strict';
// SFTP browser in the sidebar, bound to the active terminal tab.

const Sftp = {
  entries: [],
  path: null,
  tabId: null,
  selected: new Set(),
  anchor: null,
  cursor: null,
  loading: false,
  transfers: new Map(),

  init() {
    $('#sftp-up').onclick = () => this.goUp();
    $('#sftp-home').onclick = () => this.go('.');
    $('#sftp-refresh').onclick = () => this.refresh();
    $('#sftp-mkdir').onclick = () => this.mkdir();
    $('#sftp-upload').onclick = () => this.upload();
    $('#sftp-download').onclick = () => this.download();
    $('#sftp-path-form').onsubmit = (e) => {
      e.preventDefault();
      this.go($('#sftp-path').value.trim() || '.');
    };

    const list = $('#sftp-list');
    list.addEventListener('keydown', (e) => {
      if (e.altKey) return;
      const page = Math.max(1, Math.floor(list.clientHeight / 30) - 1);
      if (e.key === 'ArrowDown') this.moveCursor(1, e);
      else if (e.key === 'ArrowUp') this.moveCursor(-1, e);
      else if (e.key === 'PageDown') this.moveCursor(page, e);
      else if (e.key === 'PageUp') this.moveCursor(-page, e);
      else if (e.key === 'Home') this.moveCursor(-Infinity, e);
      else if (e.key === 'End') this.moveCursor(Infinity, e);
      else if (e.key === 'ArrowRight') {
        const it = this.cursorItem();
        if (it && it !== '..' && (it.type === 'dir' || it.linkDir)) this.openItem(it);
      } else if (e.key === 'ArrowLeft' || e.key === 'Backspace') this.goUp();
      else if (e.key === 'Delete') this.remove();
      else if (e.key === 'F2') this.rename();
      else if (e.key === 'F5') this.refresh();
      else if (e.key === 'Enter') {
        const it = this.cursorItem();
        if (it === '..') this.goUp();
        else if (it) this.openItem(it);
      } else if (e.key === ' ' && (e.ctrlKey || e.metaKey)) {
        const it = this.cursorItem();
        if (it && it !== '..') {
          if (this.selected.has(it.name)) this.selected.delete(it.name);
          else this.selected.add(it.name);
          this.anchor = it.name;
          this.syncSelection();
        }
      } else if ((e.key === 'a' || e.key === 'ф') && (e.ctrlKey || e.metaKey)) {
        this.entries.forEach((x) => this.selected.add(x.name));
        this.syncSelection();
      } else if (e.key.length === 1 && !e.ctrlKey && !e.metaKey && e.key !== ' ') this.typeahead(e.key);
      else return;
      e.preventDefault();
    });
    // Delegated mouse handling: rows are not re-created on click, so dblclick works
    list.addEventListener('mousedown', (e) => {
      const row = e.target.closest('.sftp-row');
      if (!row) return;
      if (e.button === 0) {
        e.preventDefault(); // keep text from being selected on double click
        this.clickRow(e, row.dataset.name);
      }
      list.focus();
    });
    list.addEventListener('dblclick', (e) => {
      const row = e.target.closest('.sftp-row');
      if (!row) return;
      const name = row.dataset.name;
      if (name === '..') return this.goUp();
      const it = this.entries.find((x) => x.name === name);
      if (it) this.openItem(it);
    });
    list.addEventListener('contextmenu', (e) => {
      if (e.target === list) {
        e.preventDefault();
        this.selected.clear();
        this.render();
        this.menu(e);
      }
    });

    // Drop files from Explorer to upload (the OS drag-drop event carries real paths)
    const body = $('#sftp-body');
    const inside = (pos) => {
      if (!pos || !this.visible()) return false;
      const r = body.getBoundingClientRect();
      return pos.x >= r.left && pos.x <= r.right && pos.y >= r.top && pos.y <= r.bottom;
    };
    api.onFileDrop((type, paths, pos) => {
      const hit = this.canUse() && inside(pos);
      body.classList.toggle('dragover', type === 'over' && hit);
      if (type === 'drop' && hit && paths.length) this.upload(paths);
    });

    api.sftp.onTransfer((id, info) => this.onTransfer(id, info));
    api.sftp.onProgress((id, done, total) => {
      const t = this.transfers.get(id);
      if (!t) return;
      const pct = total ? Math.floor((done / total) * 100) : 0;
      t.bar.set(pct);
      t.pct.textContent = `${pct}% · ${formatSize(total)}`;
    });
    this.onTabChanged();
  },

  visible() {
    return $('#panel-sftp').classList.contains('active') && !document.body.classList.contains('sidebar-hidden');
  },

  canUse() {
    const t = Tabs.active;
    return !!t && t.state === 'connected';
  },

  onTabChanged() {
    const t = Tabs.active;
    const ok = this.canUse();
    $('#sftp-empty').hidden = ok;
    $('#sftp-list').hidden = !ok;
    $('#sftp-path').disabled = !ok;
    document.querySelectorAll('.sftp-tools .c-icon-btn').forEach((b) => (b.disabled = !ok));
    if (!ok) {
      const text = t ? (t.state === 'connecting' ? 'Подключение к серверу' : 'Сессия отключена, переподключитесь, чтобы открыть файлы') : 'Файлы сервера появятся здесь, когда откроете SSH-вкладку';
      $('#sftp-empty').replaceChildren(EmptyState({ icon: t ? 'unplug' : 'folder', text }));
      this.tabId = null;
      $('#sftp-path').value = '';
      return;
    }
    if (!this.visible()) return; // loaded lazily when the panel is shown
    if (this.tabId !== t.id) {
      this.tabId = t.id;
      this.selected.clear();
      this.go(t.sftpPath || '.');
    }
  },

  onPanelShown() {
    this.tabId = null;
    this.onTabChanged();
  },

  parent(p) {
    if (!p || p === '/') return '/';
    const i = p.replace(/\/+$/, '').lastIndexOf('/');
    return i <= 0 ? '/' : p.slice(0, i);
  },

  join(name) {
    return this.path.endsWith('/') ? this.path + name : this.path + '/' + name;
  },

  async go(p, focusName) {
    const t = Tabs.active;
    if (!t || !this.canUse()) return;
    this.loading = true;
    const r = await api.sftp.list(t.id, p);
    this.loading = false;
    if (Tabs.activeId !== t.id) return;
    if (!r.ok) {
      toast(`SFTP: ${r.error}`, 'error');
      if (this.path == null) $('#sftp-list').replaceChildren(EmptyState({ icon: 'alert', text: `SFTP недоступен: ${r.error}` }));
      return;
    }
    this.tabId = t.id;
    if (r.result.path !== this.path) {
      this.selected.clear();
      this.anchor = null;
      this.cursor = null;
    }
    this.path = r.result.path;
    t.sftpPath = this.path;
    this.entries = r.result.entries.filter((e) => e.name !== '.' && e.name !== '..');
    $('#sftp-path').value = this.path;
    if (focusName && this.entries.some((x) => x.name === focusName)) {
      this.cursor = focusName;
      this.selected = new Set([focusName]);
      this.anchor = focusName;
    }
    this.render();
  },

  refresh() {
    if (this.path) this.go(this.path);
  },

  render() {
    const rows = [];
    if (this.path !== '/') {
      const up = Row({ icon: 'folder', label: '..', title: 'Вверх' });
      up.classList.add('sftp-row');
      up.firstChild.classList.add('dir');
      up.dataset.name = '..';
      rows.push(up);
    }
    for (const e of this.entries) {
      const isDir = e.type === 'dir' || e.linkDir;
      const row = Row({
        icon: isDir ? 'folder' : e.type === 'link' ? 'link' : 'file',
        label: e.name,
        meta: isDir ? '' : formatSize(e.size),
        title: e.longname || e.name,
        oncontextmenu: (ev) => {
          ev.preventDefault();
          if (!this.selected.has(e.name)) {
            this.selected = new Set([e.name]);
            this.anchor = e.name;
          }
          this.cursor = e.name;
          this.syncSelection();
          this.menu(ev);
        },
      });
      row.classList.add('sftp-row');
      row.dataset.name = e.name;
      if (isDir) row.firstChild.classList.add('dir');
      if (e.name.startsWith('.')) row.classList.add('hidden-file');
      rows.push(row);
    }
    if (this.entries.length === 0) rows.push(EmptyState({ icon: 'folder-open', text: 'Папка пуста' }));
    $('#sftp-list').replaceChildren(...rows);
    this.syncSelection();
  },

  // Names of rows in display order ('..' included)
  rowNames() {
    const names = this.entries.map((x) => x.name);
    return this.path !== '/' ? ['..', ...names] : names;
  },

  // Update selection/cursor classes in place, without re-creating rows
  syncSelection(scroll = true) {
    const names = this.rowNames();
    if (!names.includes(this.cursor)) this.cursor = names[0] ?? null;
    let cur = null;
    for (const row of $('#sftp-list').querySelectorAll('.sftp-row')) {
      const n = row.dataset.name;
      row.classList.toggle('selected', this.selected.has(n));
      row.classList.toggle('cursor', n === this.cursor);
      if (n === this.cursor) cur = row;
    }
    if (scroll && cur) cur.scrollIntoView({ block: 'nearest' });
  },

  cursorItem() {
    if (this.cursor === '..') return '..';
    return this.entries.find((x) => x.name === this.cursor) || null;
  },

  moveCursor(delta, ev) {
    const names = this.rowNames();
    if (!names.length) return;
    let i = names.indexOf(this.cursor);
    if (i < 0) i = delta > 0 ? -1 : names.length;
    i = Math.max(0, Math.min(names.length - 1, i + (Number.isFinite(delta) ? delta : delta > 0 ? names.length : -names.length)));
    const name = names[i];
    this.cursor = name;
    if (ev && ev.shiftKey) {
      const real = this.entries.map((x) => x.name);
      if (!this.anchor || !real.includes(this.anchor)) this.anchor = name === '..' ? real[0] : name;
      const a = real.indexOf(this.anchor);
      const b = name === '..' ? 0 : real.indexOf(name);
      const [lo, hi] = [a, b].sort((x, y) => x - y);
      this.selected = new Set(real.slice(lo, hi + 1));
    } else if (!(ev && (ev.ctrlKey || ev.metaKey))) {
      this.selected = name === '..' ? new Set() : new Set([name]);
      this.anchor = name === '..' ? null : name;
    }
    this.syncSelection();
  },

  typeahead(ch) {
    const now = Date.now();
    this.typed = now - (this.typedAt || 0) < 800 ? (this.typed || '') + ch.toLowerCase() : ch.toLowerCase();
    this.typedAt = now;
    const names = this.entries.map((x) => x.name);
    const start = Math.max(0, names.indexOf(this.cursor) + (this.typed.length === 1 ? 1 : 0));
    const order = [...names.slice(start), ...names.slice(0, start)];
    const hit = order.find((n) => n.toLowerCase().startsWith(this.typed));
    if (!hit) return;
    this.cursor = hit;
    this.selected = new Set([hit]);
    this.anchor = hit;
    this.syncSelection();
  },

  goUp() {
    if (!this.path || this.path === '/') return;
    const from = this.path.replace(/\/+$/, '');
    this.go(this.parent(this.path), from.slice(from.lastIndexOf('/') + 1));
  },

  clickRow(ev, name) {
    const names = this.entries.map((x) => x.name);
    this.cursor = name;
    if (name === '..') {
      this.selected.clear();
      this.anchor = null;
    } else if (ev.shiftKey && this.anchor && names.includes(this.anchor)) {
      const [a, b] = [names.indexOf(this.anchor), names.indexOf(name)].sort((x, y) => x - y);
      this.selected = new Set(names.slice(a, b + 1));
    } else if (ev.ctrlKey || ev.metaKey) {
      if (this.selected.has(name)) this.selected.delete(name);
      else this.selected.add(name);
      this.anchor = name;
    } else {
      this.selected = new Set([name]);
      this.anchor = name;
    }
    this.syncSelection(false);
  },

  selectedItems() {
    return this.entries.filter((e) => this.selected.has(e.name));
  },

  openItem(e) {
    if (e.type === 'dir' || e.linkDir) this.go(this.join(e.name));
    else {
      this.selected = new Set([e.name]);
      this.download();
    }
  },

  menu(ev) {
    const items = this.selectedItems();
    const one = items.length === 1 ? items[0] : null;
    Menu.show(ev.clientX, ev.clientY, [
      one && (one.type === 'dir' || one.linkDir) ? { label: 'Открыть', icon: 'folder-open', keys: ['Enter'], action: () => this.openItem(one) } : null,
      items.length ? { label: items.length > 1 ? `Скачать ${items.length}` : 'Скачать', icon: 'download', action: () => this.download() } : null,
      { label: 'Загрузить файлы', icon: 'upload', action: () => this.upload() },
      { label: 'Загрузить папку', icon: 'upload', action: () => this.upload(null, true) },
      { label: 'Новая папка', icon: 'folder-plus', action: () => this.mkdir() },
      '-',
      one ? { label: 'Переименовать', icon: 'edit', keys: ['F2'], action: () => this.rename() } : null,
      one ? { label: 'Копировать путь', icon: 'copy', action: () => api.clipboard.write(this.join(one.name)) } : null,
      { label: 'Открыть в терминале', icon: 'terminal', action: () => this.cdInTerminal(one && one.type === 'dir' ? this.join(one.name) : this.path) },
      { label: 'Обновить', icon: 'refresh', keys: ['F5'], action: () => this.refresh() },
      '-',
      items.length ? { label: 'Удалить', icon: 'trash', danger: true, keys: ['Del'], action: () => this.remove() } : null,
    ]);
  },

  cdInTerminal(p) {
    const t = Tabs.active;
    if (!t || t.state !== 'connected') return;
    api.ssh.write(t.id, `cd '${p.replace(/'/g, "'\\''")}'\r`);
    t.term.focus();
  },

  async download() {
    const items = this.selectedItems();
    if (!items.length || !this.canUse()) return;
    const r = await api.sftp.download(Tabs.activeId, this.path, items.map((e) => ({ name: e.name, type: e.type === 'dir' || e.linkDir ? 'dir' : 'file' })));
    if (!r.ok) toast(`Ошибка скачивания: ${r.error}`, 'error');
    else if (r.result) toast(`Скачано файлов: ${r.result}`, 'ok');
  },

  async upload(paths, pickDirs = false) {
    if (!this.canUse() || !this.path) return;
    const tabId = Tabs.activeId;
    const dir = this.path;
    const r = await api.sftp.upload(tabId, dir, paths || null, pickDirs);
    if (!r.ok) toast(`Ошибка загрузки: ${r.error}`, 'error');
    else if (r.result) toast(`Загружено файлов: ${r.result}`, 'ok');
    if (Tabs.activeId === tabId && this.path === dir) this.refresh();
  },

  async mkdir() {
    if (!this.canUse()) return;
    const r = await promptDialog({ title: 'Новая папка', message: this.path, fields: [{ name: 'name', label: 'Имя' }], okLabel: 'Создать' });
    if (!r || !r.name.trim()) return;
    const res = await api.sftp.mkdir(Tabs.activeId, this.join(r.name.trim()));
    if (!res.ok) toast(res.error, 'error');
    this.refresh();
  },

  async rename() {
    const [e] = this.selectedItems();
    if (!e) return;
    const r = await promptDialog({ title: 'Переименовать', fields: [{ name: 'name', label: 'Новое имя', value: e.name }], okLabel: 'Переименовать' });
    if (!r || !r.name.trim() || r.name === e.name) return;
    const target = r.name.startsWith('/') ? r.name : this.join(r.name.trim());
    const res = await api.sftp.rename(Tabs.activeId, this.join(e.name), target);
    if (!res.ok) toast(res.error, 'error');
    this.refresh();
  },

  async remove() {
    const items = this.selectedItems();
    if (!items.length) return;
    const hasDir = items.some((e) => e.type === 'dir');
    const what = items.length === 1 ? `«${items[0].name}»` : `${items.length} объектов`;
    if (!(await confirmDialog('Удалить с сервера', `${what[0].toUpperCase() + what.slice(1)} будет удалено без возможности восстановления${hasDir ? ', папки вместе с содержимым' : ''}`, 'Удалить', true))) return;
    for (const e of items) {
      const res = await api.sftp.remove(Tabs.activeId, this.join(e.name), e.type === 'dir');
      if (!res.ok) {
        toast(`${e.name}: ${res.error}`, 'error');
        break;
      }
    }
    this.selected.clear();
    this.refresh();
  },

  onTransfer(id, info) {
    let t = this.transfers.get(id);
    if (!t) {
      const bar = Progress({ thin: true });
      const pct = h('span', { class: 't-pct' }, '0%');
      const el = h('div', { class: 'transfer' },
        h('div', { class: 't-head' }, Icon(info.kind === 'download' ? 'download' : 'upload', 'sm'), h('span', { class: 't-name', title: info.name }, info.name), pct),
        bar.el);
      t = { el, bar, pct };
      this.transfers.set(id, t);
      $('#transfers').prepend(el);
    }
    if (info.state === 'done') {
      t.bar.set(100);
      t.bar.state('ok');
      t.pct.textContent = 'готово';
    } else if (info.state === 'error') {
      t.el.classList.add('error');
      t.bar.set(100);
      t.bar.state('err');
      t.pct.textContent = 'ошибка';
      t.el.title = info.error;
    }
    if (info.state !== 'start') {
      setTimeout(() => {
        t.el.remove();
        this.transfers.delete(id);
      }, info.state === 'error' ? 15000 : 5000);
    }
  },
};
