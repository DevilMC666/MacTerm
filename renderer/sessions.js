'use strict';
/* global api, $, $$, el, toast, showMenu, storageGet, storageSet, state, openTab, setMulti, renderRecent */
// Oturum ağacı ve oturum ayarları penceresi

const collapsed = new Set(storageGet('collapsed', []));

async function loadSessions() {
  try { state.sessions = await api.sessions.list(); }
  catch (e) { toast('Oturumlar okunamadı: ' + e.message, true); }
  renderTree();
  renderRecent();
}

function renderTree() {
  const q = $('#search').value.trim().toLowerCase();
  const tree = $('#tree');
  tree.replaceChildren();
  const groups = new Map();
  for (const s of state.sessions) {
    if (q && !`${s.name} ${s.host} ${s.username} ${s.group}`.toLowerCase().includes(q)) continue;
    const g = s.group || 'Kullanıcı oturumları';
    if (!groups.has(g)) groups.set(g, []);
    groups.get(g).push(s);
  }
  const names = [...groups.keys()].sort((a, b) => a === 'Kullanıcı oturumları' ? -1 : b === 'Kullanıcı oturumları' ? 1 : a.localeCompare(b, 'tr'));
  if (!names.length) tree.append(el('div', { class: 'empty', text: q ? 'Eşleşen oturum yok' : 'Henüz oturum yok. Araç çubuğundaki "Oturum" ile ekleyin.' }));
  for (const g of names) {
    const list = groups.get(g).sort((a, b) => a.name.localeCompare(b.name, 'tr'));
    const box = el('div', { class: 'grp' + (collapsed.has(g) && !q ? ' collapsed' : '') });
    const head = el('div', { class: 'grp-head' }, el('span', { class: 'caret', text: '▼' }), el('span', { text: '📁' }), el('span', { text: `${g} (${list.length})` }));
    head.addEventListener('click', () => {
      box.classList.toggle('collapsed');
      if (box.classList.contains('collapsed')) collapsed.add(g); else collapsed.delete(g);
      storageSet('collapsed', [...collapsed]);
    });
    head.addEventListener('contextmenu', e => {
      e.preventDefault();
      showMenu(e.clientX, e.clientY, [
        { label: `Hepsine bağlan (${list.length})`, action: () => list.forEach(openTab) },
        { label: 'Hepsine bağlan + MultiExec', action: () => { list.forEach(openTab); setTimeout(() => setMulti(true), 50); } },
        '-',
        { label: 'Bu klasörde yeni oturum…', action: () => editSession({ group: g === 'Kullanıcı oturumları' ? '' : g, port: 22, authType: 'password' }, true) },
      ]);
    });
    const items = el('div', { class: 'grp-items' });
    for (const s of list) {
      const open = [...state.tabs.values()].filter(t => t.session.id === s.id);
      const st = open.some(t => t.status === 'connected') ? 'connected' : open.length ? open[0].status : '';
      const tip = s.type === 'local' ? 'Yerel terminal' : s.type === 'serial' ? `${s.serialPath} · ${s.baudRate} bps · ${s.dataBits}${(s.parity || 'none')[0].toUpperCase()}${s.stopBits}`
        : `${s.username || '(kullanıcı sorulur)'}@${s.host}:${s.port}`;
      const row = el('div', { class: 'sess', title: tip },
        el('span', { class: 'dot ' + st }),
        el('span', { class: 'ico', text: typeIcon(s) }),
        el('span', { class: 'name', text: s.name }),
        el('span', { class: 'sub', text: s.type === 'local' ? '' : s.type === 'serial' ? `${s.baudRate}` : s.host }));
      row.addEventListener('click', () => { $$('.sess.sel').forEach(x => x.classList.remove('sel')); row.classList.add('sel'); });
      row.addEventListener('dblclick', () => openTab(s));
      row.addEventListener('contextmenu', e => {
        e.preventDefault();
        showMenu(e.clientX, e.clientY, [
          { label: 'Bağlan', action: () => openTab(s) },
          { label: 'Düzenle…', action: () => editSession(s) },
          { label: 'Çoğalt', action: () => editSession({ ...s, id: '', name: s.name + ' kopya' }, true) },
          '-',
          { label: 'Sil', danger: true, action: () => deleteSession(s) },
        ]);
      });
      items.append(row);
    }
    box.append(head, items);
    tree.append(box);
  }
}

const typeIcon = s => (s.type === 'local' ? '💻' : s.type === 'serial' ? '🔌' : '🔐');

async function deleteSession(s) {
  if (!confirm(`"${s.name}" oturumu silinsin mi?`)) return;
  try { await api.sessions.remove(s.id); await loadSessions(); }
  catch (e) { toast(e.message, true); }
}

// ---------------------------------------------------------------- oturum ayarları penceresi
const form = $('#sess-form');
const F = form.elements; // form.name / form.id formun kendi özellikleriyle çakışır
let editing = null;
let pendingBaud = 9600;

const typeMismatch = n => (n.classList.contains('only-ssh') && F.type.value !== 'ssh') || (n.classList.contains('only-serial') && F.type.value !== 'serial');

function setType(t, selectedPath) {
  F.type.value = t;
  $$('.types .type').forEach(b => b.classList.toggle('on', b.dataset.type === t));
  $$('#sess-form .only-ssh, #sess-form .only-serial').forEach(n => { if (!n.classList.contains('subpage')) n.hidden = typeMismatch(n); });
  setSubtab(t === 'ssh' ? 'adv' : t === 'serial' ? 'ser' : 'book');
  if (t === 'serial') refreshSerial(selectedPath !== undefined ? selectedPath : F.serialPath.value);
}
function setSubtab(st) {
  $$('#sess-form .st').forEach(b => b.classList.toggle('on', b.dataset.st === st));
  $$('#sess-form .subpage').forEach(p => { p.hidden = p.dataset.st !== st || typeMismatch(p); });
}

// ---------------------------------------------------------------- seri port listesi
let serialPorts = [];
async function refreshSerial(selected) {
  const sel = F.serialPath;
  const info = $('#serial-info');
  info.textContent = 'Portlar aranıyor…';
  let r;
  try { r = await api.ssh.listSerial(); } catch (e) { info.textContent = 'Port listesi alınamadı: ' + e.message; return; }
  serialPorts = r.ports;
  const baud = F.baudRate;
  if (!baud.options.length) {
    for (const b of r.baudRates) baud.append(el('option', { value: b, text: String(b) }));
  }
  baud.value = String(pendingBaud);
  if (!baud.value) { baud.append(el('option', { value: pendingBaud, text: String(pendingBaud) })); baud.value = String(pendingBaud); }
  sel.replaceChildren();
  for (const p of serialPorts) {
    sel.append(el('option', { value: p.path, text: p.description ? `${p.path.replace('/dev/', '')}  (${p.description})` : p.path.replace('/dev/', '') }));
  }
  if (selected && !serialPorts.some(p => p.path === selected)) {
    sel.prepend(el('option', { value: selected, text: `${selected.replace('/dev/', '')}  (şu an bağlı değil)` }));
  }
  if (!sel.options.length) sel.append(el('option', { value: '', text: '— Seri port bulunamadı —' }));
  if (selected) sel.value = selected;
  showSerialInfo();
}
function showSerialInfo() {
  const p = serialPorts.find(x => x.path === F.serialPath.value);
  const info = $('#serial-info');
  if (!serialPorts.length) { info.textContent = 'USB-seri kablonuzu takıp ⟳ ile yenileyin. (Gerekirse üreticinin sürücüsünü kurun: FTDI, Prolific, CH340, CP210x…)'; return; }
  if (!p) { info.textContent = 'Seçilen port şu an sistemde görünmüyor.'; return; }
  const bits = [p.description, p.vendorId && `VID:PID ${p.vendorId}:${p.productId}`, p.serialNumber && `Seri no ${p.serialNumber}`].filter(Boolean);
  info.textContent = `${serialPorts.length} port bulundu` + (bits.length ? ' · ' + bits.join(' · ') : '');
}
function updateAuthFields() {
  const t = F.authType.value;
  form.querySelectorAll('.auth-password, .auth-key').forEach(n => { n.hidden = !n.classList.contains('auth-' + t); });
  form.querySelector('.pw-label').textContent = t === 'key' ? 'Şifre (anahtar reddedilirse yedek)' : 'Şifre (boşsa bağlanırken sorulur)';
}
function updateUserField() { F.username.disabled = !$('#spec-user').checked; if (F.username.disabled) F.username.value = ''; }

function editSession(s = null, isCopy = false) {
  editing = s && !isCopy ? s : null;
  form.reset();
  $('#sess-title').textContent = editing ? `Oturum ayarları — ${s.name}` : 'Oturum ayarları';
  const v = s || { port: 22, authType: 'password', type: 'ssh' };
  for (const k of ['id', 'name', 'group', 'host', 'port', 'username', 'authType', 'keyPath', 'ciphers', 'kex', 'startDir', 'color',
    'dataBits', 'stopBits', 'parity', 'flowControl', 'newline', 'highlight']) {
    if (F[k] && v[k] != null && v[k] !== '') F[k].value = v[k];
    else if (F[k] && ['id', 'name', 'group', 'host', 'username', 'keyPath', 'ciphers', 'kex', 'startDir', 'color', 'highlight'].includes(k)) F[k].value = '';
  }
  if (!v.port) F.port.value = 22;
  F.localEcho.checked = !!v.localEcho;
  F.useSshConfig.checked = v.useSshConfig !== false;
  F.tryKeys.checked = v.tryKeys !== false;
  F.verbose.checked = !!v.verbose;
  F.connectTimeout.value = v.connectTimeout || 20;
  if (v.baudRate && F.baudRate.options.length) F.baudRate.value = String(v.baudRate);
  pendingBaud = v.baudRate || 9600;
  if (isCopy) F.id.value = '';
  $('#spec-user').checked = !!v.username;
  updateUserField();
  F.password.placeholder = editing && s.has_password ? '•••••• (kayıtlı — değiştirmek için yazın)' : '';
  F.passphrase.placeholder = editing && s.has_passphrase ? '•••••• (kayıtlı)' : '';
  $('#forget-host').hidden = !editing;
  $('#group-list').replaceChildren(...[...new Set(state.sessions.map(x => x.group).filter(Boolean))].map(g => el('option', { value: g })));
  setType(['local', 'serial'].includes(v.type) ? v.type : 'ssh', v.serialPath || '');
  updateAuthFields();
  $('#modal').hidden = false;
  (F.type.value === 'ssh' ? F.host : F.type.value === 'serial' ? F.serialPath : F.name).focus();
}

function initSessionForm() {
  F.authType.addEventListener('change', updateAuthFields);
  $('#spec-user').addEventListener('change', () => { updateUserField(); if (!F.username.disabled) F.username.focus(); });
  $$('.types .type').forEach(b => b.addEventListener('click', () => setType(b.dataset.type)));
  $('#serial-refresh').addEventListener('click', () => { pendingBaud = F.baudRate.value || pendingBaud; refreshSerial(F.serialPath.value); });
  F.serialPath.addEventListener('change', showSerialInfo);
  $$('#sess-form .st').forEach(b => b.addEventListener('click', () => setSubtab(b.dataset.st)));

  form.addEventListener('submit', async e => {
    e.preventDefault();
    const connect = e.submitter && e.submitter.name === 'saveconnect';
    const data = Object.fromEntries(new FormData(form).entries());
    if (data.type === 'ssh' && !String(data.host || '').trim()) { toast('Uzak sunucu adresi gerekli', true); F.host.focus(); return; }
    if (data.type === 'serial' && !data.serialPath) { toast('Bir seri port seçin', true); return; }
    data.localEcho = F.localEcho.checked;
    data.useSshConfig = F.useSshConfig.checked;
    data.tryKeys = F.tryKeys.checked;
    data.verbose = F.verbose.checked;
    if (!$('#spec-user').checked) data.username = '';
    if (!data.name) data.name = data.type === 'local' ? 'Yerel terminal' : data.type === 'serial' ? `${data.serialPath.replace('/dev/', '')} @ ${data.baudRate}` : data.host;
    try {
      const id = await api.sessions.save(data);
      $('#modal').hidden = true;
      await loadSessions();
      if (connect) openTab(state.sessions.find(x => x.id === id));
    } catch (err) { toast('Kaydedilemedi: ' + err.message, true); }
  });
  const close = () => { $('#modal').hidden = true; };
  $('#sess-cancel').addEventListener('click', close);
  $('#sess-x').addEventListener('click', close);
  $('#modal').addEventListener('keydown', e => { if (e.key === 'Escape') close(); });
  $('#pick-key').addEventListener('click', async () => {
    try { const p = await api.sessions.pickKey(); if (p) F.keyPath.value = p; } catch (e) { toast(e.message, true); }
  });
  $('#forget-host').addEventListener('click', async () => {
    try { await api.sessions.forgetHost(F.host.value, F.port.value); toast('Host anahtarı unutuldu; bir sonraki bağlantıda yeniden kaydedilecek.'); }
    catch (e) { toast(e.message, true); }
  });
  $('#search').addEventListener('input', renderTree);
  $('#btn-new-folder').addEventListener('click', () => editSession());
}
