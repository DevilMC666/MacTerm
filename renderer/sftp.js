'use strict';
/* global api, $, $$, el, toast, showMenu, promptText, fmtSize, fmtDate, joinPath, parentPath, shQuote, floatWin, state, uid */
// Sol paneldeki SFTP tarayıcı, aktarım listesi (iptal edilebilir), uzak dosya düzenleyici

let sftpTab = null;
let sortKey = 'name';
let sortDir = 1;

function sftpMsg(text) {
  const m = $('#sf-msg');
  m.textContent = text || '';
  m.hidden = !text;
}

async function sftpOpen(tab) {
  sftpTab = tab;
  const body = $('#sf-body');
  if (!tab || tab.kind !== 'ssh' || tab.status !== 'connected') {
    body.replaceChildren();
    $('#sf-path').value = '';
    sftpMsg(!tab ? 'Bağlı oturum yok' : tab.kind === 'local' ? 'Yerel terminalde SFTP yok' : tab.kind === 'serial' ? 'Seri bağlantıda SFTP yok' : 'Bağlantı bekleniyor…');
    return;
  }
  if (!tab.sftpPath) {
    try { tab.sftpPath = await api.sftp.home(tab.id, tab.session.startDir || '.'); }
    catch (_) {
      try { tab.sftpPath = await api.sftp.home(tab.id, '.'); }
      catch (e2) { body.replaceChildren(); sftpMsg('SFTP kullanılamıyor: ' + e2.message); return; }
    }
  }
  sftpRender(tab);
  sftpLoad(tab, tab.sftpPath);
}

async function sftpLoad(tab, dir) {
  if (!tab || tab.status !== 'connected' || tab.kind !== 'ssh') return;
  try {
    const items = await api.sftp.list(tab.id, dir);
    tab.sftpPath = dir;
    tab.sftpItems = items;
    tab.sftpSel.clear();
    if (sftpTab === tab) sftpRender(tab);
  } catch (e) {
    if (sftpTab === tab) { toast(`${dir}: ${e.message}`, true); $('#sf-path').value = tab.sftpPath; }
  }
}

function sortedItems(tab) {
  const items = [...tab.sftpItems];
  items.sort((a, b) => {
    if (a.isDir !== b.isDir) return b.isDir - a.isDir;
    const x = a[sortKey], y = b[sortKey];
    return (typeof x === 'number' ? x - y : String(x).localeCompare(String(y), 'tr')) * sortDir;
  });
  return items;
}

function sftpRender(tab) {
  if (sftpTab !== tab) return;
  $('#sf-path').value = tab.sftpPath || '';
  const body = $('#sf-body');
  body.replaceChildren();
  sftpMsg('');
  if (tab.sftpPath && tab.sftpPath !== '/') {
    const up = el('tr', { class: 'sfr' }, el('td', { class: 'nm' }, el('span', { class: 'ic', text: '⤴' }), '..'), el('td'), el('td'), el('td'), el('td'), el('td'));
    up.addEventListener('dblclick', () => sftpLoad(tab, parentPath(tab.sftpPath)));
    body.append(up);
  }
  const items = sortedItems(tab);
  for (const it of items) {
    const full = joinPath(tab.sftpPath, it.name);
    const row = el('tr', { class: 'sfr' + (tab.sftpSel.has(it.name) ? ' sel' : ''), title: it.name },
      el('td', { class: 'nm' }, el('span', { class: 'ic', text: it.isDir ? '📁' : it.isLink ? '🔗' : fileIcon(it.name) }), it.name),
      el('td', { class: 'num', text: it.isDir ? '' : (it.size / 1024).toLocaleString('tr-TR', { maximumFractionDigits: it.size < 10240 ? 1 : 0 }) }),
      el('td', { text: fmtDate(it.mtime) }),
      el('td', { text: it.owner || '' }),
      el('td', { text: it.group || '' }),
      el('td', { style: 'font-family: var(--mono)', text: it.perms }));
    row.addEventListener('click', e => {
      if (e.metaKey || e.ctrlKey) { if (tab.sftpSel.has(it.name)) tab.sftpSel.delete(it.name); else tab.sftpSel.add(it.name); }
      else if (e.shiftKey && tab.sftpSel.size) {
        const names = items.map(x => x.name);
        const last = names.indexOf([...tab.sftpSel].pop());
        const cur = names.indexOf(it.name);
        for (let i = Math.min(last, cur); i <= Math.max(last, cur); i++) tab.sftpSel.add(names[i]);
      } else tab.sftpSel = new Set([it.name]);
      sftpRender(tab);
    });
    row.addEventListener('dblclick', () => {
      if (it.isDir || it.isLink) sftpLoad(tab, full);
      else if (it.size < 2 * 1024 * 1024 && isTextName(it.name)) openEditor(tab, full);
      else sftpDownload(tab, [it]);
    });
    row.addEventListener('contextmenu', e => {
      e.preventDefault();
      if (!tab.sftpSel.has(it.name)) { tab.sftpSel = new Set([it.name]); sftpRender(tab); }
      const sel = selected(tab);
      const many = sel.length > 1;
      showMenu(e.clientX, e.clientY, [
        it.isDir ? { label: 'Aç', action: () => sftpLoad(tab, full) } : null,
        { label: many ? `${sel.length} öğeyi indir…` : 'İndir…', action: () => sftpDownload(tab, sel) },
        !it.isDir && !many ? { label: 'Düzenle (metin düzenleyici)', action: () => openEditor(tab, full) } : null,
        '-',
        !many ? { label: 'Yeniden adlandır…', action: () => sftpRename(tab, it) } : null,
        !many ? { label: 'İzinleri değiştir…', action: () => sftpChmod(tab, it) } : null,
        { label: 'Yolu kopyala', action: () => navigator.clipboard.writeText(sel.map(x => joinPath(tab.sftpPath, x.name)).join('\n')).then(() => toast('Kopyalandı')) },
        it.isDir ? { label: 'Terminalde bu klasöre git', action: () => cdTerminal(tab, full) } : null,
        '-',
        { label: many ? `${sel.length} öğeyi sil` : 'Sil', danger: true, action: () => sftpDelete(tab, sel) },
      ]);
    });
    body.append(row);
  }
  if (!items.length) sftpMsg('Klasör boş — dosyaları buraya sürükleyebilirsiniz');
  $$('#sf-table th').forEach(th => {
    th.textContent = th.textContent.replace(/ [▲▼]$/, '') + (th.dataset.sort === sortKey ? (sortDir > 0 ? ' ▲' : ' ▼') : '');
  });
}

const TEXT_EXT = /\.(txt|log|conf|cfg|ini|json|ya?ml|xml|sh|bash|zsh|py|js|ts|rb|pl|php|go|rs|java|c|h|cpp|md|csv|tsv|env|service|properties|toml|sql|html?|css)$/i;
const isTextName = n => TEXT_EXT.test(n) || !/\.[^.]+$/.test(n) || /^\./.test(n);
function fileIcon(n) {
  if (/\.(zip|tar|gz|tgz|bz2|xz|7z|rar)$/i.test(n)) return '🗜️';
  if (/\.(png|jpe?g|gif|svg|webp|bmp|ico)$/i.test(n)) return '🖼️';
  if (/\.(sh|py|js|rb|pl|php|go|rs)$/i.test(n)) return '📜';
  if (/\.(log|txt|md|conf|cfg|ini|ya?ml|json|xml)$/i.test(n)) return '📝';
  return '📄';
}
const selected = tab => tab.sftpItems.filter(x => tab.sftpSel.has(x.name));
const ready = () => sftpTab && sftpTab.status === 'connected' && sftpTab.kind === 'ssh' && sftpTab.sftpPath;

async function guard(fn) { try { return await fn(); } catch (e) { toast(e.message, true); } }

function sftpDownload(tab, items) {
  if (!items.length) return;
  return guard(async () => {
    const r = await api.sftp.download(tab.id, items.map(it => ({ path: joinPath(tab.sftpPath, it.name), name: it.name, isDir: it.isDir, size: it.size })));
    if (r && r.state === 'done') toast('İndirme tamamlandı');
  });
}

function sftpUpload(tab, localPaths) {
  if (!tab || tab.status !== 'connected') return;
  const dir = tab.sftpPath;
  return guard(async () => {
    const r = await api.sftp.upload(tab.id, dir, localPaths);
    if (r) await sftpLoad(tab, dir);
    if (r && r.state === 'done') toast('Yükleme tamamlandı');
  });
}

async function sftpRename(tab, it) {
  const n = await promptText('Yeni ad', it.name);
  if (!n || n === it.name || n.includes('/')) return;
  await guard(async () => { await api.sftp.rename(tab.id, joinPath(tab.sftpPath, it.name), joinPath(tab.sftpPath, n)); await sftpLoad(tab, tab.sftpPath); });
}

async function sftpChmod(tab, it) {
  const cur = permsToOctal(it.perms);
  const v = await promptText('İzinler (sekizlik)', cur, { desc: `${it.name} — örn. 644, 755, 600` });
  if (!v || !/^[0-7]{3,4}$/.test(v)) return;
  await guard(async () => { await api.sftp.chmod(tab.id, joinPath(tab.sftpPath, it.name), v); await sftpLoad(tab, tab.sftpPath); });
}
function permsToOctal(p) {
  if (/^[0-7]{3}$/.test(p)) return p;
  if (!p || p.length < 10) return '644';
  let out = '';
  for (let i = 1; i < 10; i += 3) out += ((p[i] === 'r') << 2 | (p[i + 1] === 'w') << 1 | (/[xs]/.test(p[i + 2]) ? 1 : 0));
  return out;
}

async function sftpDelete(tab, items) {
  if (!items.length) return;
  const names = items.map(i => i.name).join(', ');
  const hasDir = items.some(i => i.isDir);
  if (!confirm(`Silinsin mi?\n\n${names}${hasDir ? '\n\nKlasörler içerikleriyle birlikte silinecek!' : ''}`)) return;
  await guard(async () => {
    for (const it of items) await api.sftp.remove(tab.id, joinPath(tab.sftpPath, it.name), it.isDir && !it.isLink);
    await sftpLoad(tab, tab.sftpPath);
  });
}

function cdTerminal(tab, dir) {
  api.ssh.write(tab.id, 'cd ' + shQuote(dir) + '\r');
  tab.term.focus();
}

// ---------------------------------------------------------------- terminal klasörünü takip et (OSC 7)
const FOLLOW_CMD = " __mt_cwd(){ printf '\\033]7;file://%s%s\\007' \"${HOSTNAME:-host}\" \"$PWD\"; }; " +
  "if [ -n \"$ZSH_VERSION\" ]; then precmd_functions+=(__mt_cwd); else PROMPT_COMMAND=\"__mt_cwd${PROMPT_COMMAND:+;$PROMPT_COMMAND}\"; fi; __mt_cwd\r";

function sftpFollow(tab) {
  if (!$('#sf-follow').checked || tab !== sftpTab || !tab.cwd || tab.cwd === tab.sftpPath) return;
  sftpLoad(tab, tab.cwd);
}

// ---------------------------------------------------------------- aktarım listesi
const xferRows = new Map();
function onTransfer(x) {
  let row = xferRows.get(x.id);
  if (!row) {
    const bar = el('div');
    row = el('div', { class: 'xf' },
      el('span', { text: x.dir === 'down' ? '⬇' : '⬆' }),
      el('span', { class: 'nm', text: x.name, title: x.name }),
      el('span', { class: 'pct' }),
      el('button', { class: 'cx', text: '✕', title: 'İptal et' }),
      el('div', { class: 'bar' }, bar));
    row.barEl = bar;
    row.querySelector('.cx').addEventListener('click', async () => {
      if (row.dataset.state === 'running') { await api.sftp.cancel(x.id).catch(() => {}); }
      else { row.remove(); xferRows.delete(x.id); }
    });
    xferRows.set(x.id, row);
    $('#xfers').prepend(row);
  }
  row.dataset.state = x.state;
  row.className = 'xf ' + x.state + (!x.total && x.state === 'running' ? ' unknown' : '');
  const pct = x.total ? Math.min(100, Math.floor(x.done / x.total * 100)) : null;
  row.barEl.style.width = (x.state === 'done' ? 100 : pct ?? 0) + '%';
  row.querySelector('.pct').textContent =
    x.state === 'done' ? 'tamam' : x.state === 'cancelled' ? 'iptal' : x.state === 'error' ? 'hata'
      : pct != null ? `${pct}% · ${fmtSize(x.done)}` : fmtSize(x.done);
  row.querySelector('.cx').title = x.state === 'running' ? 'İptal et' : 'Listeden kaldır';
  if (x.state === 'error' && !row.querySelector('.msg')) row.append(el('div', { class: 'msg', text: x.error }));
  if (x.state === 'done' || x.state === 'cancelled') {
    setTimeout(() => { if (xferRows.get(x.id) === row) { row.remove(); xferRows.delete(x.id); } }, x.state === 'done' ? 4000 : 6000);
  }
}

// ---------------------------------------------------------------- uzak dosya düzenleyici
async function openEditor(tab, remotePath) {
  const key = 'edit:' + tab.id + ':' + remotePath;
  let text;
  try { text = await api.sftp.readText(tab.id, remotePath); } catch (e) { return toast(e.message, true); }
  const ta = el('textarea', { class: 'editor', spellcheck: 'false' });
  ta.value = text;
  let saved = text;
  const info = el('span', { class: 'muted', text: `${tab.session.name}:${remotePath}` });
  const saveBtn = el('button', { class: 'btn primary', text: 'Kaydet (⌘S)' });
  const save = async () => {
    try {
      await api.sftp.writeText(tab.id, remotePath, ta.value);
      saved = ta.value;
      upd();
      toast('Kaydedildi');
      if (sftpTab === tab) sftpLoad(tab, tab.sftpPath);
    } catch (e) { toast('Kaydedilemedi: ' + e.message, true); }
  };
  const upd = () => { saveBtn.textContent = ta.value !== saved ? 'Kaydet (⌘S) •' : 'Kaydet (⌘S)'; };
  ta.addEventListener('input', upd);
  ta.addEventListener('keydown', e => {
    if ((e.metaKey || e.ctrlKey) && e.key === 's') { e.preventDefault(); save(); }
    if (e.key === 'Tab') { e.preventDefault(); const s = ta.selectionStart; ta.setRangeText('\t', s, ta.selectionEnd, 'end'); upd(); }
  });
  saveBtn.addEventListener('click', save);
  const content = el('div', { style: 'display:flex;flex-direction:column;gap:6px;flex:1;min-height:0' },
    ta, el('div', { style: 'display:flex;align-items:center;gap:8px' }, info, el('span', { style: 'flex:1' }), saveBtn));
  const { win, existed } = floatWin(key, '📝 ' + remotePath.split('/').pop(), content, {
    w: 760, h: 540,
    onClose: () => {},
  });
  if (!existed) {
    const closeBtn = win.querySelector('.dlg-title .x');
    closeBtn.onclick = e => {
      e.stopPropagation();
      if (ta.value !== saved && !confirm('Kaydedilmemiş değişiklikler var. Yine de kapatılsın mı?')) return;
      win.close();
    };
    setTimeout(() => ta.focus(), 30);
  }
}

// ---------------------------------------------------------------- olaylar
function initSftp() {
  api.sftp.onTransfer(onTransfer);
  $('#sf-up').addEventListener('click', () => ready() && sftpLoad(sftpTab, parentPath(sftpTab.sftpPath)));
  $('#sf-home').addEventListener('click', async () => { if (ready()) guard(async () => sftpLoad(sftpTab, await api.sftp.home(sftpTab.id, '.'))); });
  $('#sf-refresh').addEventListener('click', () => ready() && sftpLoad(sftpTab, sftpTab.sftpPath));
  $('#sf-upload').addEventListener('click', () => ready() && sftpUpload(sftpTab, null));
  $('#sf-download').addEventListener('click', () => { if (ready()) { const s = selected(sftpTab); if (s.length) sftpDownload(sftpTab, s); else toast('Önce dosya seçin'); } });
  $('#sf-delete').addEventListener('click', () => ready() && sftpDelete(sftpTab, selected(sftpTab)));
  $('#sf-cd').addEventListener('click', () => ready() && cdTerminal(sftpTab, sftpTab.sftpPath));
  $('#sf-mkdir').addEventListener('click', async () => {
    const tab = sftpTab;
    if (!ready()) return;
    const n = await promptText('Yeni klasör adı', '');
    if (!n || n.includes('/')) return;
    await guard(async () => { await api.sftp.mkdir(tab.id, joinPath(tab.sftpPath, n)); await sftpLoad(tab, tab.sftpPath); });
  });
  $('#sf-newfile').addEventListener('click', async () => {
    const tab = sftpTab;
    if (!ready()) return;
    const n = await promptText('Yeni dosya adı', 'yeni.txt');
    if (!n || n.includes('/')) return;
    const p = joinPath(tab.sftpPath, n);
    await guard(async () => { await api.sftp.writeText(tab.id, p, ''); await sftpLoad(tab, tab.sftpPath); openEditor(tab, p); });
  });
  $('#sf-path').addEventListener('keydown', e => { if (e.key === 'Enter' && ready()) sftpLoad(sftpTab, e.target.value.trim() || '/'); });
  $('#sf-follow').addEventListener('change', e => {
    if (!e.target.checked || !ready()) return;
    const tab = sftpTab;
    api.ssh.write(tab.id, FOLLOW_CMD);
    toast('Terminal klasörü takip ediliyor (bash/zsh)');
  });
  $$('#sf-table th').forEach(th => th.addEventListener('click', () => {
    if (sortKey === th.dataset.sort) sortDir = -sortDir; else { sortKey = th.dataset.sort; sortDir = 1; }
    if (sftpTab) sftpRender(sftpTab);
  }));

  const wrap = $('#sf-wrap');
  wrap.addEventListener('keydown', e => {
    if (!ready()) return;
    const tab = sftpTab;
    const sel = selected(tab);
    if ((e.key === 'Backspace' && e.metaKey) || e.key === 'Delete') sftpDelete(tab, sel);
    else if (e.key === 'Enter' && sel.length === 1) { if (sel[0].isDir) sftpLoad(tab, joinPath(tab.sftpPath, sel[0].name)); else sftpDownload(tab, sel); }
    else if (e.key === 'a' && e.metaKey) { e.preventDefault(); tab.sftpSel = new Set(tab.sftpItems.map(x => x.name)); sftpRender(tab); }
  });
  wrap.addEventListener('dragover', e => { e.preventDefault(); wrap.classList.add('drop'); });
  wrap.addEventListener('dragleave', () => wrap.classList.remove('drop'));
  wrap.addEventListener('drop', e => {
    e.preventDefault();
    wrap.classList.remove('drop');
    const paths = [...e.dataTransfer.files].map(f => api.pathForFile(f)).filter(Boolean);
    if (paths.length && ready()) sftpUpload(sftpTab, paths);
  });
  wrap.addEventListener('contextmenu', e => {
    if (e.target.closest('tr.sfr') || !ready()) return;
    e.preventDefault();
    showMenu(e.clientX, e.clientY, [
      { label: 'Yenile', action: () => sftpLoad(sftpTab, sftpTab.sftpPath) },
      { label: 'Dosya/klasör yükle…', action: () => sftpUpload(sftpTab, null) },
      { label: 'Yeni klasör…', action: () => $('#sf-mkdir').click() },
      { label: 'Yeni dosya…', action: () => $('#sf-newfile').click() },
    ]);
  });
}
