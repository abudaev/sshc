'use strict';
// SSHC component library: DOM factories for the components in components.css.
// Plain scripts (no bundler); everything is exposed as globals. See gallery.html.

// ---------- DOM builder ----------
function h(tag, props, ...children) {
  const el = document.createElement(tag);
  if (props) {
    for (const [k, v] of Object.entries(props)) {
      if (v == null || v === false) continue;
      if (k === 'class') el.className = v;
      else if (k === 'style' && typeof v === 'object') {
        for (const [sk, sv] of Object.entries(v)) {
          if (sk.startsWith('--')) el.style.setProperty(sk, sv);
          else el.style[sk] = sv;
        }
      } else if (k === 'dataset') Object.assign(el.dataset, v);
      else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2).toLowerCase(), v);
      else if (k in el && typeof v !== 'string') el[k] = v;
      else el.setAttribute(k, v === true ? '' : v);
    }
  }
  for (const c of children.flat(Infinity)) {
    if (c == null || c === false) continue;
    el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return el;
}

const $ = (sel, root = document) => root.querySelector(sel);
const cx = (...parts) => parts.filter(Boolean).join(' ');

// ---------- icons (lucide, 1.5 stroke) ----------
const ICON_MAP = {
  plus: 'Plus', x: 'X', bolt: 'Zap', gear: 'Settings', sidebar: 'PanelLeft', server: 'Server',
  folder: 'Folder', 'folder-open': 'FolderOpen', 'folder-plus': 'FolderPlus', file: 'File', link: 'Link2',
  up: 'ArrowUp', down: 'ArrowDown', 'chevron-up': 'ChevronUp', 'chevron-down': 'ChevronDown', home: 'House',
  refresh: 'RotateCw', upload: 'Upload', download: 'Download', dots: 'Ellipsis', chevron: 'ChevronRight',
  key: 'KeyRound', lock: 'LockKeyhole', terminal: 'SquareTerminal', search: 'Search', copy: 'Copy',
  paste: 'ClipboardPaste', trash: 'Trash2', edit: 'Pencil', 'arrow-up-right': 'ArrowUpRight', plug: 'Plug',
  unplug: 'Unplug', shield: 'ShieldCheck', history: 'History', duplicate: 'CopyPlus', agent: 'Fingerprint',
  import: 'FileDown', export: 'FileUp', sun: 'Sun', moon: 'Moon', eraser: 'Eraser', type: 'TextCursorInput',
  check: 'Check', alert: 'TriangleAlert', route: 'Route', kanban: 'SquareKanban', music: 'AudioLines', play: 'Play', pause: 'Pause', next: 'SkipForward', prev: 'SkipBack', heart: 'Heart', ban: 'Ban', maximize: 'Maximize2', minimize: 'Minimize2', globe: 'Globe', notebook: 'NotebookPen', vault: 'KeyRound', 'panel-right': 'PanelRight', vpn: 'ShieldCheck', 'vpn-off': 'ShieldOff', 'vpn-alert': 'ShieldAlert', bell: 'Bell', 'bell-off': 'BellOff', back: 'ArrowLeft', forward: 'ArrowRight', external: 'ExternalLink', calendar: 'CalendarDays', 'chevron-left': 'ChevronLeft',
};

function Icon(name, size) {
  const span = document.createElement('i');
  span.className = cx('c-ic', size);
  const node = lucide.icons[ICON_MAP[name] || name];
  if (node) {
    const svg = lucide.createElement(node);
    svg.setAttribute('stroke-width', '1.5');
    svg.removeAttribute('width');
    svg.removeAttribute('height');
    span.append(svg);
  }
  return span;
}

// Replace <i data-icon="name"> placeholders in static HTML.
function hydrateIcons(root = document) {
  root.querySelectorAll('i[data-icon]').forEach((el) => {
    const ic = Icon(el.dataset.icon, el.dataset.size);
    if (el.className) ic.classList.add(...el.className.split(/\s+/).filter(Boolean));
    el.replaceWith(ic);
  });
}

// ---------- controls ----------
// variant: default | primary | secondary | invert | ghost | danger; size: sm | md | lg
function Button({ label, icon, variant, size, onClick, title, type = 'button', disabled } = {}) {
  return h('button', { type, class: cx('c-btn', variant, size), title, disabled, onclick: onClick },
    icon ? Icon(icon) : null, label);
}

// variant: plain | surface | invert; size: sm | md | lg
function IconButton({ icon, variant, size, onClick, title, disabled, id } = {}) {
  return h('button', { type: 'button', id, class: cx('c-icon-btn', variant, size), title, 'aria-label': title, disabled, onclick: onClick }, Icon(icon));
}

function Input({ value = '', placeholder, type = 'text', mono, pill, id, list, onInput, min, max, step, style } = {}) {
  return h('input', {
    type, id, list, min, max, step, style, value: String(value ?? ''), placeholder,
    class: cx('c-input', mono && 'mono', pill && 'pill'), spellcheck: 'false', autocomplete: 'off', oninput: onInput,
  });
}

function SearchInput(opts = {}) {
  const input = Input({ ...opts, type: 'search' });
  return { el: h('div', { class: 'c-input-group' }, Icon('search'), input), input };
}

function Textarea({ value = '', placeholder, rows = 4 } = {}) {
  const t = h('textarea', { class: 'c-textarea', rows, placeholder, spellcheck: 'false' });
  t.value = value;
  return t;
}

function Select({ options, value, onChange } = {}) {
  return h('select', { class: 'c-select', onchange: onChange },
    options.map((o) => h('option', { value: o.value, selected: o.value === value }, o.label)));
}

function Checkbox({ label, checked, onChange } = {}) {
  const input = h('input', { type: 'checkbox', checked: !!checked, onchange: onChange });
  return { el: h('label', { class: 'c-check' }, input, label), input };
}

function Switch({ label, checked, onChange } = {}) {
  const input = h('input', { type: 'checkbox', checked: !!checked, onchange: onChange });
  return { el: h('label', { class: 'c-switch' }, input, label), input };
}

// Segmented pill control. items: [{value, label, icon}]. Returns { el, get value(), set(value) }
function Segmented({ items, value, block, onChange } = {}) {
  let current = value ?? items[0]?.value;
  const buttons = items.map((it) => h('button', {
    type: 'button',
    class: cx('c-seg-item', it.value === current && 'active'),
    dataset: { value: it.value },
    title: it.title,
    onclick: () => api_.set(it.value, true),
  }, it.icon ? Icon(it.icon) : null, it.label));
  const el = h('div', { class: cx('c-seg', block && 'block'), role: 'tablist' }, buttons);
  const api_ = {
    el,
    get value() { return current; },
    set(v, fire) {
      current = v;
      buttons.forEach((b) => b.classList.toggle('active', b.dataset.value === v));
      if (fire) onChange?.(v);
    },
  };
  return api_;
}

function Keycap(...keys) {
  return h('span', { class: 'c-keys' }, keys.map((k) => h('kbd', { class: 'c-keycap' }, k)));
}

// state: ok | warn | err | idle
function Dot(state, color) {
  return h('span', { class: cx('c-dot', state), style: color ? { background: color } : null });
}

function Tag(text) {
  return h('span', { class: 'c-tag' }, text);
}

function Stat({ value, label, icon }) {
  return h('div', { class: 'c-stat' },
    h('div', { class: 'c-stat-label' }, icon ? Icon(icon) : null, label),
    h('div', { class: 'c-stat-value' }, value));
}

function Card({ title, action, children, pad = true, variant, className } = {}) {
  return h('section', { class: cx('c-card', pad && 'pad', variant, className) },
    title ? h('div', { class: 'c-card-head' }, h('h2', { class: 'c-card-title' }, title), action || null) : null,
    children);
}

function Row({ icon, label, meta, selected, compact, lead, ...rest } = {}) {
  return h('div', { class: cx('c-row', selected && 'selected', compact && 'compact'), ...rest },
    lead || (icon ? Icon(icon) : null),
    h('span', { class: 'c-row-label' }, label),
    meta != null ? h('span', { class: 'c-row-meta' }, meta) : null);
}

function EmptyState({ icon, text, action } = {}) {
  return h('div', { class: 'c-empty' }, icon ? Icon(icon) : null, h('div', null, text), action || null);
}

// Progress bar. variant: '' | 'thin'. Returns { el, set(pct, label), state(ok|err) }
function Progress({ value = 0, label, thin } = {}) {
  const fill = h('div', { class: 'fill' });
  const text = thin ? null : h('span', { class: 'label' }, label ?? `${value}%`);
  const el = h('div', { class: cx('c-progress', thin && 'thin') }, fill, text);
  const p = {
    el,
    set(v, l) {
      fill.style.width = Math.max(0, Math.min(100, v)) + '%';
      if (text) text.textContent = l ?? `${Math.round(v)}%`;
    },
    state(s) {
      el.classList.remove('ok', 'err');
      if (s) el.classList.add(s);
    },
  };
  p.set(value, label);
  return p;
}

// Form grid. rows: [[label, control] | Node(full width) | {section: 'Title'}]
function Form(rows, props = {}) {
  return h('div', { class: 'c-form', ...props }, rows.filter(Boolean).map((r) => {
    if (r instanceof Node) return r;
    if (r.section) return h('div', { class: 'c-form-section' }, r.section);
    const [label, control] = r;
    return [label == null ? h('span') : h('label', { class: 'c-label' }, label), control];
  }));
}

function Swatches(colors, value) {
  const name = 'sw-' + Math.random().toString(36).slice(2);
  const el = h('div', { class: 'c-swatches' }, colors.map((c) =>
    h('label', { style: { background: c }, title: c }, h('input', { type: 'radio', name, value: c, checked: c === value }))));
  return { el, get value() { return el.querySelector('input:checked')?.value; } };
}

// ---------- context menu ----------
const Menu = {
  el: null,
  init() {
    this.el = h('div', { class: 'c-menu', role: 'menu', hidden: true });
    document.body.append(this.el);
    document.addEventListener('mousedown', (e) => {
      if (!this.el.hidden && !this.el.contains(e.target)) this.hide();
    }, true);
    window.addEventListener('blur', () => this.hide());
    window.addEventListener('resize', () => this.hide());
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && !this.el.hidden) {
        e.stopPropagation();
        this.hide();
      }
    }, true);
  },
  // items: [{label, icon, keys: ['Ctrl','W'], hint, danger, disabled, action}] or '-'
  show(x, y, items) {
    if (!this.el) this.init();
    const el = this.el;
    const list = items.filter(Boolean);
    el.replaceChildren(...list.filter((it, i) => !(it === '-' && (i === 0 || list[i - 1] === '-' || i === list.length - 1))).map((it) => {
      if (it === '-') return h('div', { class: 'c-menu-sep' });
      return h('div', {
        class: cx('c-menu-item', it.danger && 'danger', it.disabled && 'disabled'),
        role: 'menuitem',
        onclick: () => {
          this.hide();
          it.action?.();
        },
      }, it.icon ? Icon(it.icon) : h('span', { class: 'c-ic' }), it.label,
      it.keys ? Keycap(...it.keys) : it.hint ? h('span', { class: 'hint' }, it.hint) : null);
    }));
    el.hidden = false;
    el.classList.remove('open');
    const r = el.getBoundingClientRect();
    el.style.left = Math.max(4, Math.min(x, window.innerWidth - r.width - 8)) + 'px';
    el.style.top = Math.max(4, Math.min(y, window.innerHeight - r.height - 8)) + 'px';
    requestAnimationFrame(() => el.classList.add('open'));
  },
  hide() {
    if (this.el) {
      this.el.hidden = true;
      this.el.classList.remove('open');
    }
  },
};

// ---------- modal ----------
let modalRoot = null;
function openModal({ title, wide, danger, body, foot, onClose, initialFocus }) {
  if (!modalRoot) {
    modalRoot = h('div', { id: 'modal-root' });
    document.body.append(modalRoot);
  }
  const prevFocus = document.activeElement;
  let closed = false;
  const close = (result) => {
    if (closed) return;
    closed = true;
    backdrop.remove();
    document.removeEventListener('keydown', onKey, true);
    onClose?.(result);
    if (prevFocus && document.contains(prevFocus) && prevFocus !== document.body) prevFocus.focus();
    else window.App?.focusActiveTerminal?.();
  };
  const onKey = (e) => {
    if (e.key === 'Escape' && modalRoot.lastElementChild === backdrop) {
      e.preventDefault();
      e.stopPropagation();
      close(null);
    }
  };
  const modal = h('div', { class: cx('c-modal', wide && 'wide', danger && 'danger'), role: 'dialog', 'aria-modal': 'true' },
    h('div', { class: 'c-modal-head' },
      h('h2', { class: 'c-modal-title' }, title),
      IconButton({ icon: 'x', title: 'Закрыть', onClick: () => close(null) })),
    h('div', { class: 'c-modal-body c-scroll' }, body),
    foot ? h('div', { class: 'c-modal-foot' }, foot) : null);
  const backdrop = h('div', { class: 'c-backdrop' }, modal);
  modalRoot.append(backdrop);
  requestAnimationFrame(() => backdrop.classList.add('open'));
  document.addEventListener('keydown', onKey, true);
  setTimeout(() => {
    const f = initialFocus
      ? modal.querySelector(initialFocus)
      : modal.querySelector('.c-modal-body input:not([type=hidden]):not([type=radio]):not([type=checkbox]), .c-modal-body textarea, .c-modal-foot .c-btn.primary');
    f?.focus();
    if (f?.select && f.tagName === 'INPUT') f.select();
  }, 0);
  return close;
}

function hasOpenModal() {
  return !!modalRoot && modalRoot.childElementCount > 0;
}

// Prompt with fields. spec: {title, message, code, fields:[{name,label,type,value}], okLabel, danger, remember}
function promptDialog({ title, message, code, fields = [], okLabel = 'OK', danger = false, remember = null }) {
  return new Promise((resolve) => {
    const inputs = {};
    const rememberBox = remember ? Checkbox({ label: remember }) : null;
    const form = h('form', {
      onsubmit: (e) => {
        e.preventDefault();
        const out = {};
        for (const [k, el] of Object.entries(inputs)) out[k] = el.value;
        if (rememberBox) out.remember = rememberBox.input.checked;
        close(out);
      },
    },
    message ? h('p', { class: 'c-modal-msg' }, message) : null,
    code ? h('code', { class: 'c-code', style: { marginBottom: fields.length || remember ? '16px' : '0' } }, code) : null,
    fields.length ? Form(fields.map((f) => {
      inputs[f.name] = Input({ type: f.type || 'text', value: f.value || '' });
      return [f.label, inputs[f.name]];
    })) : null,
    rememberBox ? h('div', { style: { marginTop: '16px' } }, rememberBox.el) : null,
    h('button', { type: 'submit', hidden: true }));
    const close = openModal({
      title,
      danger,
      body: form,
      foot: [
        Button({ label: 'Отмена', variant: 'secondary', onClick: () => close(null) }),
        Button({ label: okLabel, variant: danger ? 'danger' : 'primary', onClick: () => form.requestSubmit() }),
      ],
      onClose: (r) => resolve(r ?? null),
      initialFocus: fields.length ? 'input' : danger ? '.c-modal-foot .c-btn.secondary' : '.c-modal-foot .c-btn.primary',
    });
  });
}

async function confirmDialog(title, message, okLabel = 'OK', danger = false) {
  return !!(await promptDialog({ title, message, okLabel, danger }));
}

// ---------- toast ----------
// kind: info | ok | error
function toast(message, kind = 'info', ms = 3500) {
  // every error shown to the user also goes to the error log
  if (kind === 'error') window.api?.logs?.error('ui', message);
  let box = $('.c-toasts');
  if (!box) {
    box = h('div', { class: 'c-toasts', role: 'status' });
    document.body.append(box);
  }
  const t = h('div', { class: 'c-toast' }, Dot(kind === 'error' ? 'err' : kind === 'ok' ? 'ok' : 'idle'), h('span', null, message));
  box.append(t);
  requestAnimationFrame(() => t.classList.add('open'));
  setTimeout(() => {
    t.classList.remove('open');
    setTimeout(() => t.remove(), 200);
  }, ms);
}

// ---------- formatting ----------
function formatSize(n) {
  if (n == null) return '';
  const u = ['Б', 'КБ', 'МБ', 'ГБ', 'ТБ'];
  let i = 0;
  while (n >= 1024 && i < u.length - 1) {
    n /= 1024;
    i++;
  }
  return (i ? n.toFixed(n < 10 ? 1 : 0) : n) + ' ' + u[i];
}

function formatDate(ms) {
  const d = new Date(ms);
  const p = (x) => String(x).padStart(2, '0');
  return `${p(d.getDate())}.${p(d.getMonth() + 1)}.${d.getFullYear()} ${p(d.getHours())}:${p(d.getMinutes())}`;
}
