'use strict';
// Saved sessions: sidebar tree and editor dialog.

const SESSION_COLORS = ['#6e56cf', '#16a34a', '#0e7490', '#b7791f', '#dc2626', '#db2777', '#52525b'];

const Sessions = {
  list: [],
  selectedId: null,
  filter: '',
  openFolders: new Set(JSON.parse(localStorage.getItem('openFolders') || '[]')),

  async load() {
    this.list = await api.sessions.list();
    this.render();
    App.renderWelcome();
    App.updateStatus();
  },

  get(id) {
    return this.list.find((s) => s.id === id);
  },

  address(s) {
    return `${s.username ? s.username + '@' : ''}${s.host}${Number(s.port) !== 22 ? ':' + s.port : ''}`;
  },

  folders() {
    const set = new Set();
    for (const s of this.list) {
      const parts = (s.folder || '').split('/').filter(Boolean);
      for (let i = 1; i <= parts.length; i++) set.add(parts.slice(0, i).join('/'));
    }
    return [...set].sort((a, b) => a.localeCompare(b));
  },

  saveOpenFolders() {
    localStorage.setItem('openFolders', JSON.stringify([...this.openFolders]));
  },

  matches(s) {
    if (!this.filter) return true;
    const q = this.filter.toLowerCase();
    return [s.name, s.host, s.username, s.folder].some((v) => (v || '').toLowerCase().includes(q));
  },

  render() {
    const tree = $('#session-tree');
    const items = this.list.filter((s) => this.matches(s));
    if (this.list.length === 0) {
      tree.replaceChildren(EmptyState({
        icon: 'server',
        text: 'Сохранённых серверов пока нет',
        action: Button({ label: 'Добавить сервер', icon: 'plus', variant: 'secondary', size: 'sm', onClick: () => this.edit() }),
      }));
      return;
    }
    if (items.length === 0) {
      tree.replaceChildren(EmptyState({ icon: 'search', text: `Ничего не найдено по запросу «${this.filter}»` }));
      return;
    }

    const root = { folders: new Map(), sessions: [] };
    for (const s of items) {
      let node = root;
      let acc = '';
      for (const part of (s.folder || '').split('/').filter(Boolean)) {
        acc = acc ? acc + '/' + part : part;
        if (!node.folders.has(part)) node.folders.set(part, { path: acc, folders: new Map(), sessions: [] });
        node = node.folders.get(part);
      }
      node.sessions.push(s);
    }
    const countAll = (n) => n.sessions.length + [...n.folders.values()].reduce((a, f) => a + countAll(f), 0);
    const indent = (d) => ({ paddingLeft: 8 + d * 16 + 'px' });

    const renderNode = (node, depth) => {
      const out = [];
      for (const [name, f] of [...node.folders.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
        const open = this.filter ? true : this.openFolders.has(f.path);
        const group = h('div', { class: 'tree-group' + (open ? ' open' : '') },
          Row({
            class: 'c-row tree-row folder',
            lead: [Icon('chevron', 'sm chev'), Icon(open ? 'folder-open' : 'folder')],
            label: name,
            meta: countAll(f),
            style: indent(depth),
            onclick: () => {
              group.classList.toggle('open');
              if (group.classList.contains('open')) this.openFolders.add(f.path);
              else this.openFolders.delete(f.path);
              this.saveOpenFolders();
            },
            oncontextmenu: (e) => {
              e.preventDefault();
              this.folderMenu(e, f.path);
            },
          }),
          h('div', { class: 'tree-children' }, renderNode(f, depth + 1)));
        out.push(group);
      }
      for (const s of node.sessions.sort((a, b) => a.name.localeCompare(b.name))) {
        const row = Row({
          lead: Dot(null, s.color || SESSION_COLORS[0]),
          label: s.name,
          meta: s.username ? `${s.username}@${s.host}` : s.host,
          selected: s.id === this.selectedId,
          dataset: { id: s.id },
          title: this.address(s),
          style: indent(depth + (node === root ? 0 : 1)),
          onclick: () => this.select(s.id),
          ondblclick: () => App.openSession(s.id),
          oncontextmenu: (e) => {
            e.preventDefault();
            this.select(s.id);
            this.sessionMenu(e, s);
          },
        });
        row.classList.add('tree-row', 'session');
        out.push(row);
      }
      return out;
    };
    tree.replaceChildren(h('div', { class: 'tree-children' }, renderNode(root, 0)));
  },

  select(id) {
    this.selectedId = id;
    document.querySelectorAll('#session-tree .tree-row.session').forEach((r) => r.classList.toggle('selected', r.dataset.id === id));
  },

  sessionMenu(e, s) {
    Menu.show(e.clientX, e.clientY, [
      { label: 'Подключить', icon: 'terminal', keys: ['Enter'], action: () => App.openSession(s.id) },
      '-',
      { label: 'Изменить', icon: 'edit', keys: ['F2'], action: () => this.edit(s.id) },
      { label: 'Дублировать', icon: 'duplicate', action: async () => { await api.sessions.duplicate(s.id); this.load(); } },
      { label: 'Копировать адрес', icon: 'copy', action: () => api.clipboard.write(this.address(s)) },
      '-',
      { label: 'Удалить', icon: 'trash', danger: true, keys: ['Del'], action: () => this.remove(s.id) },
    ]);
  },

  folderMenu(e, folder) {
    const inFolder = this.list.filter((s) => s.folder === folder || (s.folder || '').startsWith(folder + '/'));
    Menu.show(e.clientX, e.clientY, [
      { label: 'Новая сессия здесь', icon: 'plus', action: () => this.edit(null, { folder }) },
      { label: `Подключить все (${inFolder.length})`, icon: 'terminal', action: () => inFolder.forEach((s) => App.openSession(s.id)) },
      { label: 'Переименовать папку', icon: 'edit', action: () => this.renameFolder(folder) },
    ]);
  },

  async renameFolder(folder) {
    const r = await promptDialog({ title: 'Переименовать папку', fields: [{ name: 'name', label: 'Новое имя', value: folder }], okLabel: 'Переименовать' });
    const newName = r?.name.trim().replace(/^\/+|\/+$/g, '');
    if (!newName || newName === folder) return;
    for (const s of this.list) {
      if (s.folder === folder) await api.sessions.save({ id: s.id, folder: newName });
      else if ((s.folder || '').startsWith(folder + '/')) await api.sessions.save({ id: s.id, folder: newName + s.folder.slice(folder.length) });
    }
    if (this.openFolders.delete(folder)) this.openFolders.add(newName);
    this.saveOpenFolders();
    this.load();
  },

  async remove(id) {
    const s = this.get(id);
    if (!s) return;
    if (!(await confirmDialog('Удалить сессию', `«${s.name}» будет удалена вместе с сохранённым паролем и ключом`, 'Удалить', true))) return;
    await api.sessions.remove(id);
    if (this.selectedId === id) this.selectedId = null;
    this.load();
  },

  // ---------- editor ----------
  edit(id, preset = {}) {
    const s = id ? this.get(id) : { port: 22, authType: 'password', savePassword: true, color: SESSION_COLORS[0], ...preset };
    if (!s) return;
    const isWin = api.platform === 'win32';

    const f = {
      host: Input({ value: s.host, placeholder: 'example.com или 192.168.1.10', mono: true }),
      port: Input({ type: 'number', min: '1', max: '65535', value: s.port || 22, mono: true, style: { width: '88px', flex: 'none' } }),
      username: Input({ value: s.username, placeholder: 'root', mono: true }),
      password: Input({ type: 'password', placeholder: s.has_password ? 'Сохранён, оставьте пустым' : '' }),
      savePassword: Checkbox({ label: 'Сохранить пароль', checked: s.savePassword !== false }),
      keyPath: Input({ value: s.keyPath, placeholder: isWin ? 'C:\\Users\\me\\.ssh\\id_ed25519' : '~/.ssh/id_ed25519', mono: true }),
      keyData: Textarea({ rows: 5, placeholder: s.has_keyData ? 'Ключ сохранён, вставьте новый, чтобы заменить' : '-----BEGIN OPENSSH PRIVATE KEY-----' }),
      passphrase: Input({ type: 'password', placeholder: s.has_passphrase ? 'Сохранена, оставьте пустым' : 'Если ключ зашифрован' }),
      agent: Select({ value: s.agent === 'openssh' ? 'openssh' : 'pageant', options: [{ value: 'pageant', label: 'Pageant (PuTTY)' }, { value: 'openssh', label: 'OpenSSH Agent' }] }),
      name: Input({ value: s.name, placeholder: 'По умолчанию user@host' }),
      folder: Input({ value: s.folder, list: 'folder-list', placeholder: 'Например, Работа/Прод' }),
      jump: Select({ value: s.jumpSessionId || '', options: [{ value: '', label: 'Без jump-хоста' }, ...this.list.filter((x) => x.id !== id).map((x) => ({ value: x.id, label: `${x.name} · ${x.host}` }))] }),
      initialCommand: Input({ value: s.initialCommand, placeholder: 'cd /var/log && tail -f syslog', mono: true }),
      term: Input({ value: s.term || 'xterm-256color', mono: true }),
    };
    const colors = Swatches(SESSION_COLORS, s.color || SESSION_COLORS[0]);

    const sync = () => {
      const auth = authSeg.value;
      pwBlock.style.display = auth === 'password' ? 'contents' : 'none';
      keyBlock.style.display = auth === 'key' ? 'contents' : 'none';
      agentBlock.style.display = auth === 'agent' ? 'contents' : 'none';
      const src = keySeg.value;
      keyFile.forEach((x) => (x.style.display = src === 'file' ? '' : 'none'));
      keyInline.forEach((x) => (x.style.display = src === 'inline' ? '' : 'none'));
      f.password.disabled = !f.savePassword.input.checked;
    };
    const authSeg = Segmented({
      value: s.authType,
      onChange: sync,
      items: [{ value: 'password', label: 'Пароль', icon: 'lock' }, { value: 'key', label: 'Ключ', icon: 'key' }, { value: 'agent', label: 'Агент', icon: 'agent' }],
    });
    const keySeg = Segmented({ value: s.has_keyData ? 'inline' : 'file', onChange: sync, items: [{ value: 'file', label: 'Файл' }, { value: 'inline', label: 'Текст ключа' }] });
    f.savePassword.input.addEventListener('change', sync);

    const keyFile = [h('label', { class: 'c-label' }, 'Файл ключа'),
      h('div', { class: 'key-path' }, f.keyPath, Button({ label: 'Обзор', variant: 'secondary', onClick: async () => { const p = await api.pickKeyFile(); if (p) f.keyPath.value = p; } }))];
    const keyInline = [h('label', { class: 'c-label' }, 'Закрытый ключ'), f.keyData];
    const pwBlock = h('div', { class: 'auth-block' }, h('label', { class: 'c-label' }, 'Пароль'), f.password, h('span'), f.savePassword.el);
    const keyBlock = h('div', { class: 'auth-block' },
      h('label', { class: 'c-label' }, 'Источник'), h('div', null, keySeg.el),
      ...keyFile, ...keyInline,
      h('label', { class: 'c-label' }, 'Парольная фраза'), f.passphrase,
      h('span'), h('div', { class: 'c-hint' }, 'OpenSSH (ed25519, ecdsa, rsa), PEM и PuTTY .ppk'));
    const agentBlock = h('div', { class: 'auth-block' }, isWin
      ? [h('label', { class: 'c-label' }, 'Агент'), f.agent]
      : [h('span'), h('div', { class: 'c-hint' }, 'Агент из переменной SSH_AUTH_SOCK')]);

    const grid = Form([
      { section: 'Подключение' },
      ['Хост', h('div', { class: 'c-inline' }, f.host, f.port)],
      ['Логин', f.username],
      ['Вход', h('div', null, authSeg.el)],
      pwBlock, keyBlock, agentBlock,
      { section: 'Отображение' },
      ['Название', f.name],
      ['Папка', f.folder],
      ['Цвет', colors.el],
      { section: 'Дополнительно' },
      ['Jump-хост', f.jump],
      ['Команда при входе', f.initialCommand],
      ['Тип терминала', f.term],
      h('datalist', { id: 'folder-list' }, this.folders().map((x) => h('option', { value: x }))),
    ]);
    sync();

    const fail = (el, msg) => {
      el.focus();
      toast(msg, 'error');
      return null;
    };
    const collect = () => {
      const host = f.host.value.trim();
      if (!host) return fail(f.host, 'Укажите адрес хоста');
      const port = Number(f.port.value);
      if (!(port >= 1 && port <= 65535)) return fail(f.port, 'Порт должен быть от 1 до 65535');
      const authType = authSeg.value;
      const src = keySeg.value;
      const out = {
        id: id || undefined,
        name: f.name.value.trim(),
        folder: f.folder.value.trim().replace(/^\/+|\/+$/g, ''),
        host,
        port,
        username: f.username.value.trim(),
        authType,
        savePassword: f.savePassword.input.checked,
        keyPath: src === 'file' ? f.keyPath.value.trim() : '',
        agent: f.agent.value,
        jumpSessionId: f.jump.value || null,
        initialCommand: f.initialCommand.value,
        term: f.term.value.trim() || 'xterm-256color',
        color: colors.value,
      };
      if (f.password.value) out.password = f.password.value;
      if (f.passphrase.value) out.passphrase = f.passphrase.value;
      if (src === 'inline') {
        if (f.keyData.value.trim()) out.keyData = f.keyData.value.trim() + '\n';
      } else {
        out.keyData = '';
      }
      if (authType === 'key' && src === 'file' && !out.keyPath) return fail(f.keyPath, 'Укажите файл закрытого ключа');
      if (authType === 'key' && src === 'inline' && !out.keyData && !s.has_keyData) return fail(f.keyData, 'Вставьте закрытый ключ');
      return out;
    };

    const save = async (connect) => {
      const data = collect();
      if (!data) return;
      const saved = await api.sessions.save(data);
      close();
      if (saved.folder) {
        const parts = saved.folder.split('/');
        parts.forEach((_, i) => this.openFolders.add(parts.slice(0, i + 1).join('/')));
        this.saveOpenFolders();
      }
      await this.load();
      this.select(saved.id);
      if (connect) App.openSession(saved.id);
    };

    const form = h('form', { onsubmit: (e) => { e.preventDefault(); save(false); } }, grid, h('button', { type: 'submit', hidden: true }));
    const close = openModal({
      title: id ? s.name : 'Новая сессия',
      wide: true,
      body: form,
      foot: [
        Button({ label: 'Отмена', variant: 'ghost', onClick: () => close() }),
        Button({ label: 'Сохранить', variant: 'secondary', onClick: () => save(false) }),
        Button({ label: 'Сохранить и подключить', variant: 'primary', onClick: () => save(true) }),
      ],
      initialFocus: 'input',
    });
  },
};
