'use strict';
// Living catalogue of the SSHC component library. Run: npm run gallery

function section(title, note, ...children) {
  return Card({ className: 'g-section', children: [h('h2', null, title), note ? h('p', { class: 'g-note' }, note) : null, ...children] });
}

function render() {
  const theme = Segmented({
    value: document.documentElement.dataset.theme,
    items: [{ value: 'light', label: 'Светлая', icon: 'sun' }, { value: 'dark', label: 'Тёмная', icon: 'moon' }],
    onChange: (v) => { document.documentElement.dataset.theme = v; },
  });
  const swatches = ['--canvas', '--surface', '--surface-2', '--ink', '--ink-2', '--ink-3', '--invert', '--accent', '--accent-soft', '--ok', '--warn', '--err', '--console']
    .map((v) => h('div', { class: 'g-swatch' }, h('i', { style: { background: `var(${v})` } }), v));
  const progress = Progress({ value: 60 });
  const thin = Progress({ value: 35, thin: true });
  const seg = Segmented({ items: [{ value: 'password', label: 'Пароль', icon: 'lock' }, { value: 'key', label: 'Ключ', icon: 'key' }, { value: 'agent', label: 'Агент', icon: 'agent' }] });

  $('#gallery').replaceChildren(
    h('header', { class: 'g-head' },
      h('div', null, h('h1', null, 'Компоненты'), h('p', null, 'Библиотека интерфейса Workspace: components/tokens.css, components.css, components.js')),
      theme.el),
    h('div', { class: 'g-grid' },
      section('Цвета', 'tokens.css', h('div', { class: 'g-line' }, swatches)),
      section('Кнопки', 'Button({ label, icon, variant, size })',
        h('div', { class: 'g-line' },
          Button({ label: 'Подключить', icon: 'terminal', variant: 'primary' }),
          Button({ label: 'Сохранить', variant: 'secondary' }),
          Button({ label: 'Активная', variant: 'invert' }),
          Button({ label: 'Отмена', variant: 'ghost' }),
          Button({ label: 'Удалить', variant: 'danger' })),
        h('div', { class: 'g-line' },
          Button({ label: 'Маленькая', size: 'sm', variant: 'secondary' }),
          Button({ label: 'Большая', size: 'lg', variant: 'primary', icon: 'plus' }),
          Button({ label: 'Недоступна', disabled: true }))),
      section('Кнопки-иконки', 'IconButton({ icon, variant, size })',
        h('div', { class: 'g-line' },
          IconButton({ icon: 'refresh', title: 'Обновить' }),
          IconButton({ icon: 'gear', variant: 'surface', title: 'Настройки' }),
          IconButton({ icon: 'arrow-up-right', variant: 'invert', title: 'Открыть' }),
          IconButton({ icon: 'plus', variant: 'surface', size: 'lg', title: 'Добавить' }),
          IconButton({ icon: 'x', size: 'sm', title: 'Закрыть' }))),
      section('Переключатели', 'Segmented / Checkbox / Switch',
        seg.el,
        Segmented({ block: true, items: [{ value: 's', label: 'Сессии', icon: 'server' }, { value: 'f', label: 'Файлы', icon: 'folder' }] }).el,
        h('div', { class: 'g-line' }, Checkbox({ label: 'Сохранить пароль', checked: true }).el, Switch({ label: 'Копировать при выделении', checked: true }).el)),
      section('Поля ввода', 'Input / SearchInput / Select / Textarea / Form',
        Form([
          ['Хост', h('div', { class: 'c-inline' }, Input({ value: 'db-01.internal', mono: true }), Input({ value: 22, type: 'number', mono: true, style: { width: '88px', flex: 'none' } }))],
          ['Логин', Input({ placeholder: 'root', mono: true })],
          ['Jump-хост', Select({ options: [{ value: '', label: 'Без jump-хоста' }, { value: 'b', label: 'bastion · 10.0.0.2' }] })],
          ['Поиск', SearchInput({ placeholder: 'Поиск', pill: true }).el],
          ['Ключ', Textarea({ rows: 3, placeholder: '-----BEGIN OPENSSH PRIVATE KEY-----' })],
        ])),
      section('Строки списка', 'Row({ lead, icon, label, meta, selected })',
        h('div', { class: 'c-list' },
          Row({ lead: Dot(null, '#6e56cf'), label: 'prod-web-01', meta: 'deploy@10.0.0.15' }),
          Row({ lead: Dot(null, '#16a34a'), label: 'db-master', meta: 'postgres@10.0.0.20', selected: true }),
          Row({ icon: 'folder', label: 'Работа', meta: '4' }),
          Row({ icon: 'file', label: 'nginx.conf', meta: '2.4 КБ', compact: true }))),
      section('Цифры и статусы', 'Stat / Dot / Tag / Keycap',
        h('div', { class: 'g-line', style: { gap: '40px' } }, Stat({ icon: 'server', value: 12, label: 'сессий' }), Stat({ icon: 'shield', value: 8, label: 'известных хостов' })),
        h('div', { class: 'g-line' }, Dot('ok'), 'подключено', Dot('warn'), 'подключение', Dot('err'), 'отключено', Tag('xterm-256color'), Keycap('Ctrl', 'Shift', 'T'))),
      section('Прогресс', 'Progress({ value, thin })', progress.el, thin.el,
        h('div', { class: 'g-line' }, Button({ label: 'Изменить', size: 'sm', variant: 'secondary', onClick: () => { const v = Math.round(Math.random() * 100); progress.set(v); thin.set(v); } }))),
      section('Диалоги и уведомления', 'openModal / promptDialog / confirmDialog / Menu / toast',
        h('div', { class: 'g-line' },
          Button({ label: 'Новый хост', variant: 'secondary', onClick: () => promptDialog({ title: 'Новый хост', message: 'Подключение к 10.0.0.15:22 впервые. Сверьте отпечаток ключа с администратором сервера', code: 'ssh-ed25519\nSHA256:6yEtasjcBzdQaCgUzrkulANwMjOuhflF4wAiEqLrcWY', okLabel: 'Доверять и подключиться' }) }),
          Button({ label: 'Пароль', variant: 'secondary', onClick: () => promptDialog({ title: 'Пароль', message: 'deploy@10.0.0.15', fields: [{ name: 'p', label: 'Пароль', type: 'password' }], remember: 'Сохранить пароль' }) }),
          Button({ label: 'Удаление', variant: 'secondary', onClick: () => confirmDialog('Удалить сессию', '«prod-web-01» будет удалена вместе с сохранённым паролем', 'Удалить', true) }),
          Button({ label: 'Меню', variant: 'secondary', onClick: (e) => { const r = e.currentTarget.getBoundingClientRect(); Menu.show(r.left, r.bottom + 4, [{ label: 'Подключить', icon: 'terminal', keys: ['Enter'] }, { label: 'Изменить', icon: 'edit', keys: ['F2'] }, '-', { label: 'Удалить', icon: 'trash', danger: true, keys: ['Del'] }]); } }),
          Button({ label: 'Уведомление', variant: 'secondary', onClick: () => toast('Загружено файлов: 3', 'ok') }))),
      section('Пустое состояние', 'EmptyState({ icon, text, action })',
        EmptyState({ icon: 'server', text: 'Сохранённых серверов пока нет', action: Button({ label: 'Добавить сервер', icon: 'plus', variant: 'secondary', size: 'sm' }) })),
      Card({ variant: 'console', className: 'g-section', children: [h('h2', { style: { color: '#ededed' } }, 'Консоль'), h('p', { class: 'g-note' }, 'Card({ variant: "console" })'),
        h('pre', { class: 'c-mono', style: { margin: 0, color: '#dcdce0', fontSize: '13px' } }, 'deploy@prod-web-01:~$ systemctl status nginx\n● nginx.service - A high performance web server\n   Active: active (running) since Mon 2026-11-30 09:12:44')] })));
  hydrateIcons();
}

Menu.init();
document.fonts.ready.then(render);
