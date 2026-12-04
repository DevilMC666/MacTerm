'use strict';
/* global api */
// Ortak yardımcılar: DOM, bildirim, menü, giriş penceresi, yüzen pencereler, ayarlar

const $ = sel => document.querySelector(sel);
const $$ = sel => [...document.querySelectorAll(sel)];

function el(tag, props = {}, ...children) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(props || {})) {
    if (v === undefined || v === null || v === false) continue;
    if (k === 'class') e.className = v;
    else if (k === 'text') e.textContent = v;
    else if (k === 'style') e.style.cssText = v;
    else if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
    else if (k === 'value') e.value = v;
    else if (k === 'checked') e.checked = !!v;
    else e.setAttribute(k, v === true ? '' : v);
  }
  for (const c of children.flat()) if (c != null && c !== false) e.append(c);
  return e;
}

let toastTimer = null;
function toast(msg, isErr = false) {
  const t = $('#toast');
  t.textContent = msg;
  t.className = isErr ? 'err' : '';
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.hidden = true; }, isErr ? 6000 : 2500);
}

function fmtSize(n) {
  if (n == null) return '';
  const u = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0;
  while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
  return (i ? n.toFixed(1) : n) + ' ' + u[i];
}
function fmtDate(ms) {
  const d = new Date(ms);
  const p = x => String(x).padStart(2, '0');
  return `${p(d.getDate())}.${p(d.getMonth() + 1)}.${d.getFullYear()} ${p(d.getHours())}:${p(d.getMinutes())}`;
}
const joinPath = (dir, n) => (dir === '/' ? '' : dir.replace(/\/$/, '')) + '/' + n;
const parentPath = p => { const s = p.replace(/\/$/, ''); const i = s.lastIndexOf('/'); return i <= 0 ? '/' : s.slice(0, i); };
const shQuote = s => "'" + String(s).replace(/'/g, "'\\''") + "'";
const uid = () => Math.random().toString(36).slice(2, 10);

function storageGet(k, def) { try { const v = localStorage.getItem(k); return v == null ? def : JSON.parse(v); } catch (_) { return def; } }
function storageSet(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch (_) {} }

// ---------------------------------------------------------------- ayarlar
const DEFAULT_SETTINGS = {
  fontSize: 13,
  fontFamily: 'Menlo, "SF Mono", Monaco, "Courier New", monospace',
  cursorStyle: 'block',
  cursorBlink: true,
  scheme: 'black',
  scrollback: 10000,
  copyOnSelect: true,
  rightClickPaste: true,
  confirmClose: true,
  showBanner: true,
  hlProfile: 'auto', // varsayılan sözdizimi renklendirme
  optionIsMeta: false, // Türkçe klavyede @ | # için Option karakter üretmeli
};
const settings = Object.assign({}, DEFAULT_SETTINGS, storageGet('settings', {}));
// Sürüm 2: seçince kopyala varsayılan olarak açık (MobaXterm gibi)
if ((settings.v || 1) < 2) { settings.copyOnSelect = true; settings.v = 2; storageSet('settings', settings); }
if (settings.v < 3) { settings.optionIsMeta = false; settings.v = 3; storageSet('settings', settings); }
function saveSettings() { storageSet('settings', settings); }

const SCHEMES = {
  black: {
    label: 'Siyah (klasik)',
    background: '#000000', foreground: '#d8d8d8', cursor: '#f0f0f0', cursorAccent: '#000', selectionBackground: '#3a5f8f',
    black: '#000000', red: '#e2453a', green: '#5ac34a', yellow: '#e5c33b', blue: '#4b8ef2', magenta: '#c04fd0', cyan: '#3fc2d3', white: '#d8d8d8',
    brightBlack: '#7a7a7a', brightRed: '#ff6b5e', brightGreen: '#7be36b', brightYellow: '#ffe36a', brightBlue: '#78acff', brightMagenta: '#e07bf0', brightCyan: '#6ee2f0', brightWhite: '#ffffff',
  },
  light: {
    label: 'Açık',
    background: '#ffffff', foreground: '#1e1e1e', cursor: '#1e1e1e', cursorAccent: '#fff', selectionBackground: '#b4d5fe',
    black: '#000000', red: '#c91b00', green: '#00a600', yellow: '#a68000', blue: '#0225c7', magenta: '#ca30c7', cyan: '#00a5b3', white: '#bfbfbf',
    brightBlack: '#686868', brightRed: '#ff6e67', brightGreen: '#3fb950', brightYellow: '#b58900', brightBlue: '#6871ff', brightMagenta: '#ff77ff', brightCyan: '#2aa1b3', brightWhite: '#555555',
  },
  solarized: {
    label: 'Solarized koyu',
    background: '#002b36', foreground: '#93a1a1', cursor: '#93a1a1', cursorAccent: '#002b36', selectionBackground: '#274b57',
    black: '#073642', red: '#dc322f', green: '#859900', yellow: '#b58900', blue: '#268bd2', magenta: '#d33682', cyan: '#2aa198', white: '#eee8d5',
    brightBlack: '#586e75', brightRed: '#cb4b16', brightGreen: '#9bb000', brightYellow: '#d0a000', brightBlue: '#5aa6e6', brightMagenta: '#6c71c4', brightCyan: '#3fc2b6', brightWhite: '#fdf6e3',
  },
};
const termTheme = () => { const { label, ...t } = SCHEMES[settings.scheme] || SCHEMES.black; return t; };

// ---------------------------------------------------------------- giriş penceresi
function promptText(title, value = '', { password = false, desc = '' } = {}) {
  return new Promise(resolve => {
    const box = $('#prompt');
    const form = box.querySelector('form');
    const input = $('#prompt-input');
    $('#prompt-title').textContent = title;
    $('#prompt-desc').textContent = desc;
    $('#prompt-desc').hidden = !desc;
    input.type = password ? 'password' : 'text';
    input.value = value;
    box.hidden = false;
    input.focus();
    input.select();
    const done = v => { box.hidden = true; form.onsubmit = null; $('#prompt-cancel').onclick = null; input.onkeydown = null; resolve(v); };
    form.onsubmit = e => { e.preventDefault(); done(input.value); };
    $('#prompt-cancel').onclick = () => done(null);
    input.onkeydown = e => { if (e.key === 'Escape') done(null); };
  });
}

// ---------------------------------------------------------------- bağlam menüsü
function showMenu(x, y, items) {
  const m = $('#ctxmenu');
  m.replaceChildren();
  for (const it of items) {
    if (!it) continue;
    if (it === '-') { m.append(el('hr')); continue; }
    m.append(el('div', {
      class: 'it' + (it.danger ? ' danger' : '') + (it.disabled ? ' dis' : ''),
      onclick: () => { m.hidden = true; closeMenuBar(); it.action(); },
    }, el('span', { text: it.label }), it.key ? el('span', { class: 'k', text: it.key }) : null));
  }
  m.hidden = false;
  const r = m.getBoundingClientRect();
  m.style.left = Math.max(2, Math.min(x, innerWidth - r.width - 4)) + 'px';
  m.style.top = Math.max(2, Math.min(y, innerHeight - r.height - 4)) + 'px';
}
function menuBelow(elm, items) { const r = elm.getBoundingClientRect(); showMenu(r.left, r.bottom + 2, items); }
function closeMenuBar() { $$('#mbar .mi.open').forEach(x => x.classList.remove('open')); }
document.addEventListener('mousedown', e => {
  if (!$('#ctxmenu').contains(e.target) && !e.target.closest('#mbar .mi') && !e.target.closest('.tb')) { $('#ctxmenu').hidden = true; closeMenuBar(); }
});
document.addEventListener('keydown', e => { if (e.key === 'Escape') { $('#ctxmenu').hidden = true; closeMenuBar(); } });

// ---------------------------------------------------------------- yüzen pencereler
let zTop = 40;
const openWindows = new Map(); // key -> pencere

/** Aynı key ile tekrar açılırsa mevcut pencereyi öne getirir. */
function floatWin(key, title, body, { w = 560, h = 420, onClose } = {}) {
  if (openWindows.has(key)) { const ex = openWindows.get(key); ex.style.zIndex = ++zTop; return { win: ex, existed: true }; }
  const n = openWindows.size;
  const win = el('div', { class: 'fw', style: `width:${w}px;height:${h}px;left:${Math.max(20, (innerWidth - w) / 2 + n * 24)}px;top:${Math.max(70, (innerHeight - h) / 2 - 40 + n * 24)}px;z-index:${++zTop}` });
  const close = () => { win.remove(); openWindows.delete(key); onClose && onClose(); };
  const head = el('div', { class: 'dlg-title' }, el('span', { text: title }), el('button', { class: 'x', text: '×', title: 'Kapat', onclick: close }));
  const bodyEl = el('div', { class: 'fw-body' }, body);
  win.append(head, bodyEl);
  win.addEventListener('mousedown', () => { win.style.zIndex = ++zTop; });
  head.addEventListener('mousedown', e => {
    if (e.target.closest('button')) return;
    const sx = e.clientX - win.offsetLeft, sy = e.clientY - win.offsetTop;
    const mv = ev => { win.style.left = Math.max(0, ev.clientX - sx) + 'px'; win.style.top = Math.max(0, ev.clientY - sy) + 'px'; };
    const up = () => { removeEventListener('mousemove', mv); removeEventListener('mouseup', up); };
    addEventListener('mousemove', mv); addEventListener('mouseup', up);
  });
  win.close = close;
  $('#windows').append(win);
  openWindows.set(key, win);
  return { win, existed: false };
}

function setStatus(msg) { $('#sb-left').textContent = msg; }
