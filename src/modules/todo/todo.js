'use strict';
// To-do module for SSHC. Runs isolated in a sandboxed frame; the host stores its data.
// Protocol with the host: see src/renderer/modules.js.

const STATUSES = [
  { id: 'todo', title: 'Сделать', color: 'var(--todo)' },
  { id: 'doing', title: 'В работе', color: 'var(--doing)' },
  { id: 'done', title: 'Готово', color: 'var(--done)' },
  { id: 'later', title: 'Отложено', color: 'var(--later)', note: 'Вернётесь к этому позже' },
];
const ORDER = STATUSES.map((s) => s.id);

const $ = (s, root = document) => root.querySelector(s);
function el(tag, props, ...children) {
  const e = document.createElement(tag);
  if (props) {
    for (const [k, v] of Object.entries(props)) {
      if (v == null || v === false) continue;
      if (k === 'class') e.className = v;
      else if (k === 'style') e.style.cssText = v;
      else if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
      else e.setAttribute(k, v === true ? '' : v);
    }
  }
  for (const c of children.flat()) if (c != null && c !== false) e.append(c instanceof Node ? c : document.createTextNode(String(c)));
  return e;
}
function svg(path) {
  const ns = 'http://www.w3.org/2000/svg';
  const s = document.createElementNS(ns, 'svg');
  s.setAttribute('viewBox', '0 0 24 24');
  s.innerHTML = path;
  return s;
}
const ICON = {
  plus: '<path d="M12 5v14M5 12h14"/>',
  dots: '<circle cx="5" cy="12" r="1.2"/><circle cx="12" cy="12" r="1.2"/><circle cx="19" cy="12" r="1.2"/>',
  check: '<path d="M5 12.5l4.5 4.5L19 7.5"/>',
  edit: '<path d="M4 20h4L19 9l-4-4L4 16z"/>',
  trash: '<path d="M5 7h14M10 7V5h4v2M7 7l1 13h8l1-13"/>',
};

function newId() {
  try {
    return crypto.randomUUID();
  } catch {
    return Date.now().toString(36) + Math.random().toString(36).slice(2);
  }
}

function plural(n, one, few, many) {
  const m10 = n % 10, m100 = n % 100;
  if (m10 === 1 && m100 !== 11) return one;
  if (m10 >= 2 && m10 <= 4 && (m100 < 12 || m100 > 14)) return few;
  return many;
}

function when(ts) {
  const d = new Date(ts);
  const now = new Date();
  const days = Math.round((new Date(now.toDateString()) - new Date(d.toDateString())) / 86400000);
  if (days === 0) return 'сегодня ' + d.toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' });
  if (days === 1) return 'вчера';
  return d.toLocaleDateString('ru-RU', { day: 'numeric', month: 'short', year: d.getFullYear() === now.getFullYear() ? undefined : 'numeric' });
}

// ---------------------------------------------------------------- storage via host

const Host = {
  embedded: window.parent !== window,
  saveTimer: null,

  init(onInit) {
    window.addEventListener('message', (e) => {
      if (e.source !== window.parent) return;
      const m = e.data || {};
      if (m.type === 'init') {
        setTheme(m.theme);
        onInit(m.data);
      } else if (m.type === 'theme') setTheme(m.theme);
      else if (m.type === 'saved') setSaveState('Сохранено');
      else if (m.type === 'error') setSaveState('Не сохранено: ' + m.message, true);
    });
    if (this.embedded) window.parent.postMessage({ type: 'ready' }, '*');
    else {
      // opened directly (development): keep data in memory / localStorage when available
      let data = null;
      try {
        data = JSON.parse(localStorage.getItem('sshc-todo') || 'null');
      } catch { /* sandboxed */ }
      onInit(data);
    }
  },

  save(data) {
    clearTimeout(this.saveTimer);
    setSaveState('Сохранение…');
    this.saveTimer = setTimeout(() => {
      if (this.embedded) window.parent.postMessage({ type: 'save', data }, '*');
      else {
        try {
          localStorage.setItem('sshc-todo', JSON.stringify(data));
        } catch { /* sandboxed */ }
        setSaveState('Сохранено');
      }
    }, 250);
  },
};

function setTheme(theme) {
  document.documentElement.dataset.theme = theme === 'dark' ? 'dark' : 'light';
}
function setSaveState(text, error) {
  const s = $('#save-state');
  s.textContent = text;
  s.classList.toggle('err', !!error);
  clearTimeout(setSaveState.t);
  if (!error && text === 'Сохранено') setSaveState.t = setTimeout(() => (s.textContent = ''), 1500);
}

// ---------------------------------------------------------------- state

const Board = {
  cards: [],
  loaded: false,
  editing: null, // card id being edited, or 'new:<status>'
  focusAfterRender: null,

  load(data) {
    const list = data && Array.isArray(data.cards) ? data.cards : [];
    this.cards = list
      .filter((c) => c && typeof c.title === 'string')
      .map((c) => ({ ...c, status: ORDER.includes(c.status) ? c.status : 'todo' }));
    this.loaded = true;
    this.render();
  },

  commit() {
    Host.save({ version: 1, cards: this.cards });
    this.render();
  },

  byStatus(status) {
    return this.cards.filter((c) => c.status === status);
  },

  get(id) {
    return this.cards.find((c) => c.id === id);
  },

  add(status, title, desc) {
    const now = Date.now();
    const card = { id: newId(), title, desc, status, createdAt: now, updatedAt: now };
    // new cards go to the top of their column
    const first = this.cards.findIndex((c) => c.status === status);
    this.cards.splice(first < 0 ? this.cards.length : first, 0, card);
    this.focusAfterRender = card.id;
    this.commit();
  },

  update(id, patch) {
    const c = this.get(id);
    if (!c) return;
    Object.assign(c, patch, { updatedAt: Date.now() });
    this.commit();
  },

  // Moves a card to `status` at position `index` among that column's cards.
  move(id, status, index) {
    const c = this.get(id);
    if (!c) return;
    this.cards.splice(this.cards.indexOf(c), 1);
    if (c.status !== status) {
      c.status = status;
      c.updatedAt = Date.now();
    }
    const col = this.byStatus(status);
    const at = index == null || index >= col.length ? null : col[Math.max(0, index)];
    if (at) this.cards.splice(this.cards.indexOf(at), 0, c);
    else {
      const last = col[col.length - 1];
      this.cards.splice(last ? this.cards.indexOf(last) + 1 : this.cards.length, 0, c);
    }
    this.focusAfterRender = id;
    this.commit();
  },

  remove(id) {
    const i = this.cards.findIndex((c) => c.id === id);
    if (i < 0) return;
    const [card] = this.cards.splice(i, 1);
    this.commit();
    toast(`Задача «${card.title}» удалена`, () => {
      this.cards.splice(Math.min(i, this.cards.length), 0, card);
      this.focusAfterRender = card.id;
      this.commit();
    });
  },

  // ---------- rendering ----------

  render() {
    const active = this.cards.filter((c) => c.status === 'todo' || c.status === 'doing').length;
    const done = this.byStatus('done').length;
    const later = this.byStatus('later').length;
    $('#summary').textContent = this.loaded
      ? `${active} ${plural(active, 'активная', 'активные', 'активных')} · ${done} ${plural(done, 'готова', 'готовы', 'готово')}${later ? ` · ${later} ${plural(later, 'отложена', 'отложены', 'отложено')}` : ''}`
      : 'Загрузка…';

    const board = $('#board');
    const scroll = new Map([...board.querySelectorAll('.list')].map((l) => [l.dataset.status, l.scrollTop]));
    const cols = STATUSES.map((s) => this.renderColumn(s));
    board.replaceChildren(cols[0], cols[1], cols[2], el('div', { class: 'divider', 'aria-hidden': 'true' }), cols[3]);
    for (const l of board.querySelectorAll('.list')) l.scrollTop = scroll.get(l.dataset.status) || 0;

    if (this.focusAfterRender) {
      const node = board.querySelector(`.card[data-id="${CSS.escape(this.focusAfterRender)}"]`);
      this.focusAfterRender = null;
      if (node) {
        node.focus({ preventScroll: true });
        node.scrollIntoView({ block: 'nearest' });
      }
    }
    const editor = board.querySelector('.editor input');
    if (editor) editor.focus();
  },

  renderColumn(s) {
    const cards = this.byStatus(s.id);
    const list = el('div', { class: 'list', 'data-status': s.id });
    if (this.editing === 'new:' + s.id) list.append(this.renderEditor(null, s.id));
    for (const c of cards) list.append(this.editing === c.id ? this.renderEditor(c, s.id) : this.renderCard(c));
    if (!cards.length && this.editing !== 'new:' + s.id) {
      list.append(el('div', { class: 'empty' }, s.id === 'later' ? 'Перетащите сюда то, что ждёт своего часа' : 'Нет задач'));
    }
    return el('section', { class: 'column' + (s.id === 'later' ? ' later' : ''), 'data-status': s.id, 'aria-label': s.title },
      el('div', { class: 'col-head' },
        el('span', { class: 'col-dot', style: `--c:${s.color}` }),
        el('span', { class: 'col-title' }, s.title),
        el('span', { class: 'col-count' }, cards.length),
        el('span', { class: 'grow' }),
        el('button', { class: 'icon-btn', title: `Добавить в «${s.title}»`, 'aria-label': `Добавить в «${s.title}»`, onclick: () => this.startNew(s.id) }, svg(ICON.plus))),
      s.note ? el('div', { class: 'col-note' }, s.note) : null,
      list);
  },

  renderCard(c) {
    const menuBtn = el('button', { class: 'icon-btn c-menu', title: 'Действия', 'aria-label': 'Действия', 'aria-haspopup': 'menu', 'aria-expanded': 'false' }, svg(ICON.dots));
    menuBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      openCardMenu(c, menuBtn);
    });
    const card = el('article', { class: 'card' + (c.status === 'done' ? ' done' : ''), tabindex: '0', 'data-id': c.id, 'aria-label': c.title },
      el('div', { class: 'c-title' }, c.title),
      c.desc ? el('div', { class: 'c-desc' }, c.desc) : null,
      el('div', { class: 'c-foot' },
        c.status === 'done' ? el('span', { class: 'c-check' }, svg(ICON.check)) : null,
        el('span', { title: 'Изменено ' + new Date(c.updatedAt || c.createdAt).toLocaleString('ru-RU') }, when(c.updatedAt || c.createdAt))),
      menuBtn);
    card.addEventListener('dblclick', (e) => {
      if (!e.target.closest('button')) this.startEdit(c.id);
    });
    card.addEventListener('pointerdown', (e) => Drag.start(e, c.id, card));
    card.addEventListener('keydown', (e) => this.cardKey(e, c));
    card.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      openCardMenu(c, null, e.clientX, e.clientY);
    });
    return card;
  },

  renderEditor(c, status) {
    const title = el('input', { type: 'text', placeholder: 'Что нужно сделать?', maxlength: '300', 'aria-label': 'Название задачи' });
    const desc = el('textarea', { rows: '2', placeholder: 'Описание (необязательно)', maxlength: '4000', 'aria-label': 'Описание' });
    title.value = c ? c.title : '';
    desc.value = c ? c.desc || '' : '';
    const save = () => {
      const t = title.value.trim();
      if (!t) {
        title.focus();
        return;
      }
      const d = desc.value.trim();
      this.editing = null;
      if (c) {
        this.focusAfterRender = c.id;
        this.update(c.id, { title: t, desc: d });
      } else this.add(status, t, d);
    };
    const cancel = () => {
      this.editing = null;
      if (c) this.focusAfterRender = c.id;
      this.render();
    };
    const onKey = (e) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        cancel();
      } else if (e.key === 'Enter' && (e.target === title || e.ctrlKey || e.metaKey)) {
        e.preventDefault();
        save();
      }
      e.stopPropagation();
    };
    title.addEventListener('keydown', onKey);
    desc.addEventListener('keydown', onKey);
    return el('form', { class: 'editor', onsubmit: (e) => { e.preventDefault(); save(); } },
      title, desc,
      el('div', { class: 'e-actions' },
        el('button', { class: 'btn primary sm', type: 'submit' }, c ? 'Сохранить' : 'Добавить'),
        el('button', { class: 'btn ghost sm', type: 'button', onclick: cancel }, 'Отмена'),
        el('span', { class: 'e-hint' }, c ? 'Ctrl+Enter сохранить, Esc отмена' : 'Enter добавить, Esc отмена')));
  },

  startNew(status = 'todo') {
    this.editing = 'new:' + status;
    this.render();
    const list = $(`.list[data-status="${status}"]`);
    if (list) list.scrollTop = 0;
  },

  startEdit(id) {
    this.editing = id;
    this.render();
  },

  cardKey(e, c) {
    const col = this.byStatus(c.status);
    const idx = col.indexOf(c);
    if (e.altKey && (e.key === 'ArrowRight' || e.key === 'ArrowLeft')) {
      const si = ORDER.indexOf(c.status) + (e.key === 'ArrowRight' ? 1 : -1);
      if (si >= 0 && si < ORDER.length) this.move(c.id, ORDER[si], 0);
    } else if (e.altKey && (e.key === 'ArrowUp' || e.key === 'ArrowDown')) {
      const to = idx + (e.key === 'ArrowDown' ? 1 : -1);
      if (to >= 0 && to < col.length) this.move(c.id, c.status, to);
    } else if (!e.altKey && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) {
      const next = col[idx + (e.key === 'ArrowDown' ? 1 : -1)];
      if (next) $(`.card[data-id="${CSS.escape(next.id)}"]`).focus();
    } else if (!e.altKey && (e.key === 'ArrowRight' || e.key === 'ArrowLeft')) {
      // jump to the neighbouring column
      let si = ORDER.indexOf(c.status);
      for (;;) {
        si += e.key === 'ArrowRight' ? 1 : -1;
        if (si < 0 || si >= ORDER.length) return;
        const other = this.byStatus(ORDER[si]);
        if (other.length) {
          $(`.card[data-id="${CSS.escape(other[Math.min(idx, other.length - 1)].id)}"]`).focus();
          break;
        }
      }
    } else if (e.key === 'Enter') this.startEdit(c.id);
    else if (e.key === 'Delete') this.remove(c.id);
    else return;
    e.preventDefault();
    e.stopPropagation();
  },
};

// ---------------------------------------------------------------- card menu

let openMenu = null;
function closeMenu() {
  if (!openMenu) return;
  openMenu.el.remove();
  if (openMenu.btn) openMenu.btn.setAttribute('aria-expanded', 'false');
  openMenu = null;
}

function openCardMenu(c, btn, x, y) {
  closeMenu();
  const item = (label, icon, action, cls) => el('button', { role: 'menuitem', class: cls || null, onclick: () => { closeMenu(); action(); } }, icon, label);
  const menu = el('div', { class: 'menu', role: 'menu' },
    el('div', { class: 'label' }, 'Переместить в'),
    STATUSES.filter((s) => s.id !== c.status).map((s) =>
      item(s.title, el('span', { class: 'dot', style: `--c:${s.color}` }), () => Board.move(c.id, s.id, s.id === 'later' ? null : 0))),
    el('div', { class: 'sep' }),
    item('Изменить', svg(ICON.edit), () => Board.startEdit(c.id)),
    item('Удалить', svg(ICON.trash), () => Board.remove(c.id), 'danger'));
  document.body.append(menu);
  const r = btn ? btn.getBoundingClientRect() : { left: x, right: x, bottom: y, top: y };
  const mw = menu.offsetWidth, mh = menu.offsetHeight;
  menu.style.left = Math.max(8, Math.min(window.innerWidth - mw - 8, (btn ? r.right - mw : r.left))) + 'px';
  const below = r.bottom + 4;
  menu.style.top = (below + mh > window.innerHeight - 8 ? Math.max(8, r.top - mh - 4) : below) + 'px';
  if (btn) btn.setAttribute('aria-expanded', 'true');
  openMenu = { el: menu, btn };
  menu.querySelector('button').focus();
  menu.addEventListener('keydown', (e) => {
    const items = [...menu.querySelectorAll('button')];
    const i = items.indexOf(document.activeElement);
    if (e.key === 'ArrowDown') items[(i + 1) % items.length].focus();
    else if (e.key === 'ArrowUp') items[(i - 1 + items.length) % items.length].focus();
    else if (e.key === 'Escape') {
      closeMenu();
      const card = $(`.card[data-id="${CSS.escape(c.id)}"]`);
      if (card) card.focus();
    } else return;
    e.preventDefault();
    e.stopPropagation();
  });
}
document.addEventListener('pointerdown', (e) => {
  if (openMenu && !openMenu.el.contains(e.target)) closeMenu();
});
window.addEventListener('blur', closeMenu);

// ---------------------------------------------------------------- drag and drop (pointer based)

const Drag = {
  s: null,

  start(e, id, card) {
    if (e.button !== 0 || e.target.closest('button, input, textarea')) return;
    this.s = { id, card, x: e.clientX, y: e.clientY, active: false, pointer: e.pointerId };
    card.setPointerCapture(e.pointerId);
    card.addEventListener('pointermove', this.onMove);
    card.addEventListener('pointerup', this.onUp);
    card.addEventListener('pointercancel', this.onCancel);
  },

  begin() {
    const s = this.s;
    const r = s.card.getBoundingClientRect();
    s.dx = s.x - r.left;
    s.dy = s.y - r.top;
    s.placeholder = el('div', { class: 'placeholder', style: `height:${r.height}px` });
    s.card.after(s.placeholder);
    s.card.classList.add('dragging');
    s.card.style.width = r.width + 'px';
    document.body.classList.add('drag-active');
    closeMenu();
    s.active = true;
  },

  onMove: (e) => {
    const s = Drag.s;
    if (!s) return;
    if (!s.active) {
      if (Math.hypot(e.clientX - s.x, e.clientY - s.y) < 5) return;
      Drag.begin();
    }
    s.card.style.left = e.clientX - s.dx + 'px';
    s.card.style.top = e.clientY - s.dy + 'px';
    const under = document.elementFromPoint(e.clientX, e.clientY);
    const column = under && under.closest('.column');
    document.querySelectorAll('.column.drop-target').forEach((c) => c !== column && c.classList.remove('drop-target'));
    if (!column) return;
    column.classList.add('drop-target');
    const list = column.querySelector('.list');
    const others = [...list.querySelectorAll('.card:not(.dragging)')];
    const before = others.find((o) => {
      const r = o.getBoundingClientRect();
      return e.clientY < r.top + r.height / 2;
    });
    list.querySelector('.empty')?.remove();
    if (before) list.insertBefore(s.placeholder, before);
    else list.append(s.placeholder);
    // keep the drop position visible in long columns
    const lr = list.getBoundingClientRect();
    if (e.clientY < lr.top + 30) list.scrollTop -= 12;
    else if (e.clientY > lr.bottom - 30) list.scrollTop += 12;
  },

  onUp: () => {
    const s = Drag.s;
    Drag.cleanup();
    if (!s || !s.active) return;
    const list = s.placeholder.parentElement;
    const status = list && list.dataset.status;
    if (!status) return Board.render();
    const index = [...list.children].filter((n) => n.classList.contains('card') && !n.classList.contains('dragging') || n === s.placeholder).indexOf(s.placeholder);
    Board.move(s.id, status, index);
  },

  onCancel: () => {
    const s = Drag.s;
    Drag.cleanup();
    if (s && s.active) Board.render();
  },

  cleanup() {
    const s = this.s;
    this.s = null;
    if (!s) return;
    s.card.removeEventListener('pointermove', this.onMove);
    s.card.removeEventListener('pointerup', this.onUp);
    s.card.removeEventListener('pointercancel', this.onCancel);
    try {
      s.card.releasePointerCapture(s.pointer);
    } catch { /* already released */ }
    document.body.classList.remove('drag-active');
    document.querySelectorAll('.column.drop-target').forEach((c) => c.classList.remove('drop-target'));
  },
};

// ---------------------------------------------------------------- toast with undo

function toast(text, undo) {
  const t = $('#toast');
  $('#toast-text').textContent = text;
  t.hidden = false;
  clearTimeout(toast.timer);
  $('#toast-undo').onclick = () => {
    t.hidden = true;
    undo();
  };
  toast.timer = setTimeout(() => (t.hidden = true), 6000);
}

// ---------------------------------------------------------------- start

$('#btn-new').addEventListener('click', () => Board.startNew('todo'));
document.addEventListener('keydown', (e) => {
  if ((e.target instanceof Element && e.target.closest('input, textarea')) || e.ctrlKey || e.metaKey || e.altKey) return;
  if ((e.key === 'n' || e.key === 'N' || e.key === 'т' || e.key === 'Т') && Board.loaded) {
    e.preventDefault();
    Board.startNew('todo');
  }
});
Board.render();
Host.init((data) => Board.load(data));

// Ctrl+Alt+1..9 belongs to SSHC's app switcher (the host can't see keys pressed in this frame)
document.addEventListener('keydown', (e) => {
  if (e.ctrlKey && e.altKey && /^Digit[1-9]$/.test(e.code) && window.parent !== window) {
    e.preventDefault();
    window.parent.postMessage({ type: 'key', key: e.code.slice(5) }, '*');
  }
}, true);
