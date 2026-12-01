'use strict';
// Notes module for SSHC: a notebook with WYSIWYG formatting.
// Runs in a sandboxed frame; data is saved by the host (postMessage "save"),
// links open through the host's "links.open" call. Opened directly, it keeps data in memory.

const $ = (s) => document.querySelector(s);

// ---------------------------------------------------------------- icons (lucide paths)
const ICONS = {
  plus: 'M5 12h14M12 5v14',
  search: 'M11 19a8 8 0 1 0 0-16 8 8 0 0 0 0 16zM21 21l-4.3-4.3',
  note: 'M13.4 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-7.4M2 6h4M2 10h4M2 14h4M2 18h4M21.38 5.62a1 1 0 0 0-3-3l-5.01 5.01a2 2 0 0 0-.5.85l-.84 2.87a.5.5 0 0 0 .62.62l2.87-.84a2 2 0 0 0 .85-.5z',
  undo: 'M9 14 4 9l5-5M4 9h10.5a5.5 5.5 0 0 1 0 11H11',
  redo: 'm15 14 5-5-5-5M20 9H9.5a5.5 5.5 0 0 0 0 11H13',
  bold: 'M6 12h9a4 4 0 0 1 0 8H7a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1h7a4 4 0 0 1 0 8',
  italic: 'M19 4h-9M14 20H5M15 4 9 20',
  underline: 'M6 4v6a6 6 0 0 0 12 0V4M4 20h16',
  strike: 'M16 4H9a3 3 0 0 0-2.83 4M14 12a4 4 0 0 1 0 8H6M4 12h16',
  code: 'm16 18 6-6-6-6M8 6l-6 6 6 6',
  mark: 'm9 11-6 6v3h9l3-3M22 12l-4.6 4.6a2 2 0 0 1-2.8 0l-5.2-5.2a2 2 0 0 1 0-2.8L14 4',
  ul: 'M3 12h.01M3 18h.01M3 6h.01M8 12h13M8 18h13M8 6h13',
  ol: 'M10 12h11M10 18h11M10 6h11M4 10h2M4 6h1v4M6 18H4c0-1 2-2 2-3s-1-1.5-2-1',
  check: 'm3 17 2 2 4-4M3 7l2 2 4-4M13 6h8M13 12h8M13 18h8',
  quote: 'M16 3a2 2 0 0 0-2 2v6a2 2 0 0 0 2 2 1 1 0 0 1 1 1v1a2 2 0 0 1-2 2 1 1 0 0 0-1 1v2a1 1 0 0 0 1 1 6 6 0 0 0 6-6V5a2 2 0 0 0-2-2zM5 3a2 2 0 0 0-2 2v6a2 2 0 0 0 2 2 1 1 0 0 1 1 1v1a2 2 0 0 1-2 2 1 1 0 0 0-1 1v2a1 1 0 0 0 1 1 6 6 0 0 0 6-6V5a2 2 0 0 0-2-2z',
  pre: 'm10 9-3 3 3 3M14 15l3-3-3-3M5 3h14a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2z',
  link: 'M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71',
  hr: 'M5 12h14',
  clear: 'm7 21-4.3-4.3c-1-1-1-2.5 0-3.4l9.6-9.6c1-1 2.5-1 3.4 0l5.6 5.6c1 1 1 2.5 0 3.4L13 21M22 21H7M5 11l9 9',
  pin: 'M12 17v5M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1z',
  trash: 'M3 6h18M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2M10 11v6M14 11v6',
};
function icon(name) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  const p = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  p.setAttribute('d', ICONS[name]);
  svg.append(p);
  return svg;
}
function el(tag, props = {}, ...children) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (v == null || v === false) continue;
    if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
    else if (k === 'class') e.className = v;
    else e.setAttribute(k, v === true ? '' : v);
  }
  for (const c of children.flat()) if (c != null && c !== false) e.append(c);
  return e;
}

// ---------------------------------------------------------------- sanitizer
// Notes and pasted HTML keep only this structure; everything else becomes text.
const KEEP = new Set(['P', 'DIV', 'BR', 'B', 'STRONG', 'I', 'EM', 'U', 'S', 'STRIKE', 'DEL', 'CODE', 'PRE', 'H1', 'H2', 'H3', 'UL', 'OL', 'LI', 'BLOCKQUOTE', 'A', 'HR', 'MARK']);
const DROP = new Set(['SCRIPT', 'STYLE', 'IFRAME', 'OBJECT', 'EMBED', 'SVG', 'MATH', 'IMG', 'VIDEO', 'AUDIO', 'CANVAS', 'TEMPLATE', 'NOSCRIPT', 'TITLE', 'META', 'LINK', 'HEAD', 'BUTTON', 'INPUT', 'SELECT', 'TEXTAREA', 'FORM']);
const RENAME = { H4: 'H3', H5: 'H3', H6: 'H3', TH: 'P', TD: 'P', TR: 'DIV', DT: 'P', DD: 'P', FIGCAPTION: 'P' };

function safeHref(href) {
  try {
    const u = new URL(href, 'https://x.invalid/');
    if (/^(https?|mailto):$/.test(u.protocol) && u.hostname !== 'x.invalid') return u.href;
  } catch { /* fallthrough */ }
  return null;
}

function cleanNode(node, out) {
  for (const child of [...node.childNodes]) {
    if (child.nodeType === Node.TEXT_NODE) {
      out.append(child.textContent);
      continue;
    }
    if (child.nodeType !== Node.ELEMENT_NODE) continue;
    let tag = child.tagName.toUpperCase();
    if (DROP.has(tag)) continue;
    tag = RENAME[tag] || tag;
    if (!KEEP.has(tag)) {
      cleanNode(child, out); // unwrap
      continue;
    }
    const copy = document.createElement(tag);
    if (tag === 'A') {
      const href = safeHref(child.getAttribute('href') || '');
      if (!href) {
        cleanNode(child, out);
        continue;
      }
      copy.setAttribute('href', href);
    }
    if (tag === 'UL' && child.classList.contains('checklist')) copy.className = 'checklist';
    if (tag === 'LI' && child.getAttribute('data-checked') === 'true') copy.setAttribute('data-checked', 'true');
    cleanNode(child, copy);
    out.append(copy);
  }
  return out;
}

function sanitize(html) {
  const doc = new DOMParser().parseFromString(`<body>${html || ''}</body>`, 'text/html');
  const box = document.createElement('div');
  cleanNode(doc.body, box);
  return box.innerHTML;
}

const escapeHtml = (s) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);

// ---------------------------------------------------------------- storage (host bridge)
const Store = {
  embedded: window.parent !== window,
  data: { version: 1, notes: [], activeId: null },
  timer: 0,

  init(onLoad) {
    if (!this.embedded) return onLoad(this.data);
    window.addEventListener('message', (e) => {
      if (e.source !== window.parent) return;
      const m = e.data || {};
      if (m.type === 'init') {
        setTheme(m.theme);
        onLoad(m.data);
      } else if (m.type === 'theme') setTheme(m.theme);
      else if (m.type === 'saved') setSaveState('Сохранено');
      else if (m.type === 'error') setSaveState('Не сохранено: ' + m.message, true);
    });
    window.parent.postMessage({ type: 'ready' }, '*');
  },

  save() {
    setSaveState('Сохранение…');
    clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      if (this.embedded) window.parent.postMessage({ type: 'save', data: this.data }, '*');
      else setSaveState('Сохранено (только в этой вкладке)');
    }, 500);
  },

  openLink(url) {
    if (this.embedded) window.parent.postMessage({ type: 'call', callId: Date.now(), method: 'links.open', args: { url } }, '*');
    else window.open(url, '_blank', 'noopener');
  },
};

function setTheme(t) {
  document.documentElement.dataset.theme = t === 'dark' ? 'dark' : 'light';
}
function setSaveState(text, err = false) {
  const s = $('#save-state');
  s.textContent = text;
  s.classList.toggle('err', err);
}

// ---------------------------------------------------------------- notes
const Notes = {
  query: '',

  get list() {
    return Store.data.notes;
  },
  get active() {
    return this.list.find((n) => n.id === Store.data.activeId) || null;
  },

  load(data) {
    const notes = Array.isArray(data && data.notes) ? data.notes : [];
    Store.data = {
      version: 1,
      notes: notes.filter((n) => n && typeof n.id === 'string').map((n) => ({
        id: n.id,
        title: String(n.title || '').slice(0, 300),
        html: sanitize(n.html),
        text: String(n.text || '') || textOf(n.html),
        pinned: !!n.pinned,
        createdAt: Number(n.createdAt) || Date.now(),
        updatedAt: Number(n.updatedAt) || Date.now(),
      })),
      activeId: data && data.activeId,
    };
    if (!this.active) Store.data.activeId = this.sorted()[0]?.id || null;
    this.renderList();
    this.open(Store.data.activeId, false);
  },

  sorted() {
    return [...this.list].sort((a, b) => (b.pinned - a.pinned) || (b.updatedAt - a.updatedAt));
  },

  create() {
    const now = Date.now();
    const n = { id: crypto.randomUUID(), title: '', html: '', text: '', pinned: false, createdAt: now, updatedAt: now };
    this.list.push(n);
    this.query = '';
    $('#search').value = '';
    this.open(n.id);
    Store.save();
    this.renderList();
    $('#title').focus();
  },

  open(id, focus = true) {
    Store.data.activeId = id;
    const n = this.active;
    $('#sheet').hidden = !n;
    $('#toolbar').hidden = !n;
    $('#empty').hidden = !!n || this.list.length > 0;
    if (!n) {
      this.renderList();
      this.renderMeta();
      return;
    }
    $('#title').value = n.title;
    // always start inside a paragraph so block formatting has something to act on
    $('#editor').innerHTML = n.html || '<p><br></p>';
    markEmpty();
    $('#doc').scrollTop = 0;
    this.renderList();
    this.renderMeta();
    Toolbar.update();
    if (focus) $('#editor').focus();
  },

  // editor/title changed
  touch() {
    const n = this.active;
    if (!n) return;
    const ed = $('#editor');
    n.title = $('#title').value.slice(0, 300);
    markEmpty();
    n.html = isEmpty() ? '' : ed.innerHTML;
    n.text = ed.innerText.replace(/\s+/g, ' ').trim().slice(0, 4000);
    n.updatedAt = Date.now();
    Store.save();
    this.renderList();
    this.renderMeta();
  },

  displayTitle(n) {
    return n.title.trim() || n.text.split(/(?<=[.!?])\s|\n/)[0].slice(0, 80) || 'Без названия';
  },

  togglePin(n) {
    n.pinned = !n.pinned;
    Store.save();
    this.renderList();
    Toolbar.update();
  },

  remove(n) {
    const i = this.list.indexOf(n);
    if (i < 0) return;
    this.list.splice(i, 1);
    if (Store.data.activeId === n.id) Store.data.activeId = this.sorted()[0]?.id || null;
    Store.save();
    this.open(Store.data.activeId, false);
    showToast(`Заметка «${this.displayTitle(n)}» удалена`, () => {
      this.list.splice(Math.min(i, this.list.length), 0, n);
      Store.save();
      this.open(n.id);
    });
  },

  when(ms) {
    const d = new Date(ms);
    const now = new Date();
    if (d.toDateString() === now.toDateString()) return d.toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' });
    const y = new Date(now);
    y.setDate(now.getDate() - 1);
    if (d.toDateString() === y.toDateString()) return 'вчера';
    return d.toLocaleDateString('ru-RU', { day: 'numeric', month: 'short', year: d.getFullYear() === now.getFullYear() ? undefined : 'numeric' });
  },

  highlight(text) {
    const q = this.query.trim();
    if (!q) return [text];
    const i = text.toLowerCase().indexOf(q.toLowerCase());
    if (i < 0) return [text];
    return [text.slice(0, i), el('mark', { class: 'hit' }, text.slice(i, i + q.length)), text.slice(i + q.length)];
  },

  renderList() {
    const q = this.query.trim().toLowerCase();
    const notes = this.sorted().filter((n) => !q || n.title.toLowerCase().includes(q) || n.text.toLowerCase().includes(q));
    const list = $('#list');
    if (!notes.length) {
      list.replaceChildren(el('div', { class: 'list-empty' }, q ? 'Ничего не найдено' : 'Здесь появятся ваши заметки'));
      return;
    }
    const items = [];
    let group = null;
    for (const n of notes) {
      const g = n.pinned ? 'Закреплённые' : 'Заметки';
      if (g !== group && notes.some((x) => x.pinned)) items.push(el('div', { class: 'group-label' }, g));
      group = g;
      let snippet = n.text;
      if (q && !n.title.toLowerCase().includes(q)) {
        const i = snippet.toLowerCase().indexOf(q);
        if (i > 40) snippet = '…' + snippet.slice(i - 30);
      }
      if (n.title.trim() === '' && snippet.startsWith(this.displayTitle(n))) snippet = snippet.slice(this.displayTitle(n).length).trim();
      items.push(el('div', {
        class: 'note' + (n.id === Store.data.activeId ? ' active' : ''),
        role: 'option',
        tabindex: '-1',
        'aria-selected': String(n.id === Store.data.activeId),
        onclick: () => this.open(n.id),
        onkeydown: (e) => {
          if (e.key === 'Enter') this.open(n.id);
          if (e.key === 'Delete') this.remove(n);
        },
      },
      n.pinned ? el('span', { class: 'pin', title: 'Закреплена' }, icon('pin')) : null,
      el('div', { class: 'note-title' }, ...this.highlight(this.displayTitle(n))),
      snippet ? el('div', { class: 'note-snippet' }, ...this.highlight(snippet.slice(0, 200))) : null,
      el('div', { class: 'note-date' }, this.when(n.updatedAt))));
    }
    list.replaceChildren(...items);
  },

  renderMeta() {
    const n = this.active;
    if (!n) return ($('#meta').textContent = '');
    const words = (n.text.match(/[\p{L}\p{N}]+/gu) || []).length;
    const created = new Date(n.createdAt).toLocaleDateString('ru-RU', { day: 'numeric', month: 'long', year: 'numeric' });
    $('#meta').textContent = `${words} ${plural(words, 'слово', 'слова', 'слов')} · создана ${created}`;
  },
};

function textOf(html) {
  const d = new DOMParser().parseFromString(`<body>${sanitize(html)}</body>`, 'text/html');
  for (const b of d.body.querySelectorAll('p,div,h1,h2,h3,li,pre,blockquote')) b.append(' ');
  return d.body.textContent.replace(/\s+/g, ' ').trim().slice(0, 4000);
}

function isEmpty() {
  const ed = $('#editor');
  return !ed.textContent.trim() && !ed.querySelector('li, hr, pre, blockquote, h1, h2, h3');
}
function markEmpty() {
  $('#editor').classList.toggle('empty', isEmpty());
}

function plural(n, one, few, many) {
  const m10 = n % 10, m100 = n % 100;
  if (m10 === 1 && m100 !== 11) return one;
  if (m10 >= 2 && m10 <= 4 && (m100 < 12 || m100 > 14)) return few;
  return many;
}

// ---------------------------------------------------------------- formatting
const editor = () => $('#editor');

function selRange() {
  const s = getSelection();
  if (!s.rangeCount) return null;
  const r = s.getRangeAt(0);
  return editor().contains(r.commonAncestorContainer) ? r : null;
}

function closest(tagSel) {
  const r = selRange();
  if (!r) return null;
  let n = r.startContainer;
  if (n.nodeType === Node.TEXT_NODE) n = n.parentNode;
  const hit = n.closest && n.closest(tagSel);
  return hit && editor().contains(hit) ? hit : null;
}

function exec(cmd, value = null) {
  editor().focus();
  document.execCommand(cmd, false, value);
  Notes.touch();
  Toolbar.update();
}

function block(tag) {
  const current = closest('h1,h2,h3,pre,blockquote');
  const same = current && current.tagName.toLowerCase() === tag;
  exec('formatBlock', same ? 'p' : tag);
}

// wrap the selection in an inline element (code, mark), or unwrap if already inside one
function inline(tag) {
  editor().focus();
  const inside = closest(tag);
  if (inside) {
    inside.replaceWith(...inside.childNodes);
  } else {
    const r = selRange();
    if (!r || r.collapsed) return;
    const w = document.createElement(tag);
    w.append(r.extractContents());
    r.insertNode(w);
    const s = getSelection();
    s.removeAllRanges();
    const nr = document.createRange();
    nr.selectNodeContents(w);
    s.addRange(nr);
  }
  Notes.touch();
  Toolbar.update();
}

function checklist() {
  const ul = closest('ul');
  if (ul && ul.classList.contains('checklist')) return exec('insertUnorderedList'); // turn off
  if (!ul) document.execCommand('insertUnorderedList');
  const list = closest('ul');
  if (list) list.classList.add('checklist');
  Notes.touch();
  Toolbar.update();
}

function clearFormat() {
  exec('removeFormat');
  for (const tag of ['code', 'mark']) {
    const n = closest(tag);
    if (n) n.replaceWith(...n.childNodes);
  }
  const b = closest('h1,h2,h3,pre,blockquote');
  if (b) exec('formatBlock', 'p');
  Notes.touch();
}

// link popover
const Link = {
  range: null,
  open() {
    const r = selRange();
    if (!r) return;
    this.range = r.cloneRange();
    const a = closest('a');
    $('#link-input').value = a ? a.getAttribute('href') : '';
    $('#link-remove').hidden = !a;
    $('#link-pop').hidden = false;
    $('#link-input').focus();
  },
  close(restore = true) {
    $('#link-pop').hidden = true;
    if (restore && this.range) {
      editor().focus();
      const s = getSelection();
      s.removeAllRanges();
      s.addRange(this.range);
    }
  },
  apply() {
    let raw = $('#link-input').value.trim();
    if (raw && !/^[a-z][a-z0-9+.-]*:/i.test(raw)) raw = (raw.includes('@') && !raw.includes('/') ? 'mailto:' : 'https://') + raw;
    const href = raw && safeHref(raw);
    this.close();
    if (!href) return;
    if (this.range && this.range.collapsed && !closest('a')) {
      document.execCommand('insertHTML', false, `<a href="${escapeHtml(href)}">${escapeHtml(raw.replace(/^mailto:/, ''))}</a>`);
      Notes.touch();
    } else exec('createLink', href);
  },
  remove() {
    this.close();
    const a = closest('a');
    if (a) {
      const s = getSelection();
      const r = document.createRange();
      r.selectNodeContents(a);
      s.removeAllRanges();
      s.addRange(r);
    }
    exec('unlink');
  },
};

const Toolbar = {
  buttons: {},
  init() {
    const b = (name, title, action) => {
      const btn = el('button', { class: 'icon-btn', title, 'aria-label': title.replace(/\s*\(.*\)$/, ''), onmousedown: (e) => e.preventDefault(), onclick: action }, icon(name));
      this.buttons[name] = btn;
      return btn;
    };
    const sep = () => el('span', { class: 'sep', role: 'separator' });
    this.style = el('select', {
      title: 'Стиль абзаца', 'aria-label': 'Стиль абзаца',
      onchange: (e) => {
        exec('formatBlock', e.target.value);
        editor().focus();
      },
    },
    el('option', { value: 'p' }, 'Текст'),
    el('option', { value: 'h1' }, 'Заголовок 1'),
    el('option', { value: 'h2' }, 'Заголовок 2'),
    el('option', { value: 'h3' }, 'Заголовок 3'));
    this.pin = b('pin', 'Закрепить', () => Notes.active && Notes.togglePin(Notes.active));
    $('#toolbar').append(
      b('undo', 'Отменить (Ctrl+Z)', () => exec('undo')),
      b('redo', 'Повторить (Ctrl+Y)', () => exec('redo')),
      sep(),
      this.style,
      b('bold', 'Жирный (Ctrl+B)', () => exec('bold')),
      b('italic', 'Курсив (Ctrl+I)', () => exec('italic')),
      b('underline', 'Подчёркнутый (Ctrl+U)', () => exec('underline')),
      b('strike', 'Зачёркнутый (Ctrl+Shift+X)', () => exec('strikeThrough')),
      b('code', 'Код (Ctrl+E)', () => inline('code')),
      b('mark', 'Выделить маркером (Ctrl+Shift+H)', () => inline('mark')),
      sep(),
      b('ul', 'Маркированный список (Ctrl+Shift+8)', () => exec('insertUnorderedList')),
      b('ol', 'Нумерованный список (Ctrl+Shift+7)', () => exec('insertOrderedList')),
      b('check', 'Чек-лист (Ctrl+Shift+9)', () => checklist()),
      b('quote', 'Цитата', () => block('blockquote')),
      b('pre', 'Блок кода', () => block('pre')),
      sep(),
      b('link', 'Ссылка (Ctrl+K)', () => Link.open()),
      b('hr', 'Разделитель', () => exec('insertHorizontalRule')),
      b('clear', 'Очистить форматирование', () => clearFormat()),
      el('div', { class: 'note-actions' },
        this.pin,
        b('trash', 'Удалить заметку', () => Notes.active && Notes.remove(Notes.active))));
  },

  update() {
    const q = (c) => {
      try {
        return document.queryCommandState(c);
      } catch {
        return false;
      }
    };
    const inEditor = !!selRange();
    const set = (name, on) => this.buttons[name] && this.buttons[name].classList.toggle('on', inEditor && !!on);
    set('bold', q('bold'));
    set('italic', q('italic'));
    set('underline', q('underline'));
    set('strike', q('strikeThrough'));
    set('code', closest('code'));
    set('mark', closest('mark'));
    const ul = closest('ul');
    set('ul', ul && !ul.classList.contains('checklist') && !closest('ol'));
    set('check', ul && ul.classList.contains('checklist'));
    set('ol', closest('ol'));
    set('quote', closest('blockquote'));
    set('pre', closest('pre'));
    set('link', closest('a'));
    const h = closest('h1,h2,h3');
    this.style.value = h ? h.tagName.toLowerCase() : 'p';
    const pinned = !!(Notes.active && Notes.active.pinned);
    this.pin.classList.toggle('on', pinned);
    this.pin.title = pinned ? 'Открепить' : 'Закрепить';
  },
};

// Markdown-style shortcuts typed at the start of a block, triggered by a space
const SHORTCUTS = [
  [/^#$/, () => document.execCommand('formatBlock', false, 'h1')],
  [/^##$/, () => document.execCommand('formatBlock', false, 'h2')],
  [/^###$/, () => document.execCommand('formatBlock', false, 'h3')],
  [/^[-*]$/, () => document.execCommand('insertUnorderedList')],
  [/^1[.)]$/, () => document.execCommand('insertOrderedList')],
  [/^\[ ?\]$/, () => checklist()],
  [/^>$/, () => document.execCommand('formatBlock', false, 'blockquote')],
  [/^```$/, () => document.execCommand('formatBlock', false, 'pre')],
];

function blockOf(node) {
  let n = node.nodeType === Node.TEXT_NODE ? node.parentNode : node;
  while (n && n !== editor() && !/^(P|DIV|H1|H2|H3|LI|BLOCKQUOTE|PRE)$/.test(n.tagName)) n = n.parentNode;
  return n;
}

function tryShortcut() {
  const r = selRange();
  if (!r || !r.collapsed) return false;
  const blk = blockOf(r.startContainer);
  if (!blk || closest('pre,li')) return false;
  const pre = document.createRange();
  pre.setStart(blk === editor() ? editor() : blk, 0);
  pre.setEnd(r.startContainer, r.startOffset);
  const text = pre.toString();
  // a bare first line typed into the editor root has no block yet
  const hit = SHORTCUTS.find(([re]) => re.test(text));
  if (!hit) return false;
  pre.deleteContents();
  // put the caret back at the start of the (now shorter) block before formatting it
  if (!blk.textContent) blk.innerHTML = '<br>';
  const caret = document.createRange();
  caret.setStart(blk, 0);
  caret.collapse(true);
  getSelection().removeAllRanges();
  getSelection().addRange(caret);
  hit[1]();
  Notes.touch();
  Toolbar.update();
  return true;
}

// ---------------------------------------------------------------- events
function wire() {
  const ed = editor();
  document.execCommand('defaultParagraphSeparator', false, 'p');
  document.execCommand('styleWithCSS', false, false);

  ed.addEventListener('input', () => Notes.touch());
  $('#title').addEventListener('input', () => Notes.touch());
  $('#title').addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || (e.key === 'ArrowDown' && !e.shiftKey)) {
      e.preventDefault();
      ed.focus();
      const r = document.createRange();
      r.setStart(ed, 0);
      r.collapse(true);
      getSelection().removeAllRanges();
      getSelection().addRange(r);
    }
  });
  document.addEventListener('selectionchange', () => Toolbar.update());

  ed.addEventListener('beforeinput', (e) => {
    if (e.inputType === 'insertText' && e.data === ' ' && tryShortcut()) e.preventDefault();
  });

  ed.addEventListener('keydown', (e) => {
    const mod = e.ctrlKey || e.metaKey;
    if (!mod) {
      // Enter on an empty checklist item leaves the list; Tab indents lists
      if (e.key === 'Tab') {
        if (closest('li')) {
          e.preventDefault();
          exec(e.shiftKey ? 'outdent' : 'indent');
        } else if (closest('pre')) {
          e.preventDefault();
          exec('insertText', '  ');
        }
      }
      return;
    }
    const k = e.code;
    const map = {
      KeyK: () => Link.open(),
      KeyE: () => inline('code'),
    };
    const shift = {
      KeyX: () => exec('strikeThrough'),
      KeyH: () => inline('mark'),
      Digit7: () => exec('insertOrderedList'),
      Digit8: () => exec('insertUnorderedList'),
      Digit9: () => checklist(),
    };
    const fn = e.shiftKey ? shift[k] : !e.altKey && map[k];
    if (fn) {
      e.preventDefault();
      fn();
    }
  });

  // checklist boxes and Ctrl+click on links
  ed.addEventListener('mousedown', (e) => {
    const li = e.target.closest && e.target.closest('ul.checklist > li');
    if (li && e.target === li && e.offsetX < 24) {
      e.preventDefault();
      if (li.getAttribute('data-checked') === 'true') li.removeAttribute('data-checked');
      else li.setAttribute('data-checked', 'true');
      Notes.touch();
      return;
    }
    const a = e.target.closest && e.target.closest('a[href]');
    if (a && (e.ctrlKey || e.metaKey)) {
      e.preventDefault();
      Store.openLink(a.getAttribute('href'));
    }
  });
  ed.addEventListener('click', (e) => {
    if (e.target.closest && e.target.closest('a[href]')) e.preventDefault();
  });
  document.addEventListener('keydown', (e) => ed.classList.toggle('ctrl', e.ctrlKey || e.metaKey));
  document.addEventListener('keyup', (e) => ed.classList.toggle('ctrl', e.ctrlKey || e.metaKey));

  ed.addEventListener('paste', (e) => {
    const dt = e.clipboardData;
    if (!dt) return;
    e.preventDefault();
    const html = dt.getData('text/html');
    if (html && !closest('pre')) {
      document.execCommand('insertHTML', false, sanitize(html.replace(/<!--[\s\S]*?-->/g, '')));
    } else {
      document.execCommand('insertText', false, dt.getData('text/plain'));
    }
    Notes.touch();
  });
  ed.addEventListener('drop', (e) => e.preventDefault()); // dropped HTML would bypass the sanitizer

  $('#link-ok').addEventListener('click', () => Link.apply());
  $('#link-remove').addEventListener('click', () => Link.remove());
  $('#link-input').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      Link.apply();
    }
    if (e.key === 'Escape') Link.close();
  });

  $('#btn-new').addEventListener('click', () => Notes.create());
  $('#btn-new-empty').addEventListener('click', () => Notes.create());
  $('#search').addEventListener('input', (e) => {
    Notes.query = e.target.value;
    Notes.renderList();
  });
  $('#list').addEventListener('keydown', (e) => {
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
    e.preventDefault();
    const ids = [...$('#list').querySelectorAll('.note')];
    const i = ids.findIndex((x) => x.classList.contains('active'));
    const next = ids[Math.max(0, Math.min(ids.length - 1, i + (e.key === 'ArrowDown' ? 1 : -1)))];
    if (next) {
      next.click();
      $('#list').querySelector('.note.active')?.focus();
    }
  });

  document.addEventListener('keydown', (e) => {
    // Ctrl+Alt+1..9 belongs to SSHC's app switcher
    if (e.ctrlKey && e.altKey && /^Digit[1-9]$/.test(e.code) && Store.embedded) {
      e.preventDefault();
      window.parent.postMessage({ type: 'key', key: e.code.slice(5) }, '*');
      return;
    }
    if (e.altKey && !e.ctrlKey && e.code === 'KeyN') {
      e.preventDefault();
      Notes.create();
    }
    if (mod(e) && e.code === 'KeyF' && !e.altKey) {
      e.preventDefault();
      $('#search').focus();
    }
  });
}
const mod = (e) => e.ctrlKey || e.metaKey;

// ---------------------------------------------------------------- toast
let toastTimer = 0;
function showToast(text, undo) {
  $('#toast-text').textContent = text;
  $('#toast').hidden = false;
  $('#toast-undo').onclick = () => {
    $('#toast').hidden = true;
    undo();
  };
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => ($('#toast').hidden = true), 6000);
}

// ---------------------------------------------------------------- start
for (const n of document.querySelectorAll('[data-icon]')) n.append(icon(n.dataset.icon));
Toolbar.init();
wire();
Store.init((data) => Notes.load(data));
