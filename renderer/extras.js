'use strict';
/* global storageSet, typeIcon, api, $, $$, el, toast, showMenu, menuBelow, promptText, floatWin, openWindows, settings, saveSettings, SCHEMES, termTheme,
   state, uid, fmtSize, openTab, setMulti, pasteAll, openLocal, editSession, refit, storageGet */
// Sunucular, tüneller, ağ araçları, ayarlar, yardım

// ======================================================================= Sunucular
const SERVER_META = {
  ftp: { icon: '📂', name: 'FTP', desc: 'Dosya paylaşımı (pasif + aktif mod)' },
  tftp: { icon: '📦', name: 'TFTP', desc: 'Ağ cihazları için (switch/router yedekleri, firmware)' },
  http: { icon: '🌍', name: 'HTTP', desc: 'Klasörü tarayıcıdan indirilebilir yapar' },
};
const serverRunning = {};
const serverLogs = [];

function renderServerPills() {
  const box = $('#tb-servers');
  box.replaceChildren(...Object.entries(serverRunning).filter(([, on]) => on)
    .map(([k]) => el('span', { class: 'srv-pill', text: '● ' + SERVER_META[k].name, title: 'Sunucular penceresini aç', onclick: openServers })));
  const sb = $('#sb-right');
  const runningTunnels = Object.values(tunnelStatus).filter(s => s === 'running').length;
  const parts = Object.entries(serverRunning).filter(([, on]) => on).map(([k]) => SERVER_META[k].name);
  if (runningTunnels) parts.push(`${runningTunnels} tünel`);
  sb.textContent = parts.length ? 'Çalışıyor: ' + parts.join(' · ') : '';
}

async function openServers() {
  const logBox = el('div', { class: 'out', style: 'min-height:110px' });
  logBox.textContent = serverLogs.join('\n');
  const cards = el('div', { class: 'srv-cards' });
  const info = await api.info().catch(() => ({ ips: [] }));
  const body = el('div', { style: 'display:flex;flex-direction:column;gap:8px;flex:1;min-height:0' },
    el('div', { class: 'muted', text: 'Bu Mac\'in adresleri: ' + (info.ips.join(', ') || '—') + '  ·  Sunucular uygulama kapanınca durur.' }),
    cards, el('b', { text: 'Günlük' }), logBox);
  const { win, existed } = floatWin('servers', '🌐 Sunucular', body, { w: 900, h: 560 });
  if (existed) return;
  win.logBox = logBox;

  const list = await api.servers.list();
  for (const sv of list) {
    const meta = SERVER_META[sv.kind];
    const c = sv.config;
    serverRunning[sv.kind] = sv.running;
    const f = {};
    const inp = (k, props = {}) => (f[k] = el('input', { value: c[k] ?? '', ...props }));
    const fields = [
      el('label', {}, 'Port', inp('port', { type: 'number', min: 1, max: 65535 })),
      el('label', {}, 'Kök klasör', el('span', { class: 'inline' }, inp('root'),
        el('button', { class: 'btn small', text: '…', onclick: async () => { const d = await api.pickDir('Kök klasör', f.root.value); if (d) f.root.value = d; } }))),
    ];
    if (sv.kind === 'ftp') {
      fields.push(
        el('label', {}, 'Kullanıcı', inp('user')),
        el('label', {}, 'Parola', inp('password', { type: 'password' })),
        el('label', { class: 'chk' }, (f.anonymous = el('input', { type: 'checkbox', checked: c.anonymous })), 'Anonim girişe izin ver'),
        el('label', {}, 'Pasif port aralığı', el('span', { class: 'inline' }, inp('pasvMin', { type: 'number' }), inp('pasvMax', { type: 'number' }))));
    }
    if (sv.kind !== 'http') fields.push(el('label', { class: 'chk' }, (f.readOnly = el('input', { type: 'checkbox', checked: c.readOnly })), 'Salt okunur'));
    const status = el('span', { class: 'stt' });
    const btn = el('button', { class: 'btn' });
    const card = el('div', { class: 'srv-card' },
      el('div', { class: 'hd' }, el('i', { text: meta.icon }), el('span', { text: meta.name + ' sunucusu' })),
      el('div', { class: 'muted', text: meta.desc }), status, ...fields, btn);
    const sync = () => {
      const on = !!serverRunning[sv.kind];
      card.classList.toggle('running', on);
      status.textContent = on ? `● Çalışıyor — port ${f.port.value}` : '○ Durduruldu';
      btn.textContent = on ? '■ Durdur' : '▶ Başlat';
      btn.className = 'btn ' + (on ? 'danger' : 'primary');
    };
    card.sync = sync;
    btn.addEventListener('click', async () => {
      try {
        if (serverRunning[sv.kind]) await api.servers.stop(sv.kind);
        else {
          const cfg = { port: Number(f.port.value), root: f.root.value };
          if (f.user) Object.assign(cfg, { user: f.user.value, password: f.password.value, anonymous: f.anonymous.checked, pasvMin: Number(f.pasvMin.value), pasvMax: Number(f.pasvMax.value) });
          if (f.readOnly) cfg.readOnly = f.readOnly.checked;
          if (sv.kind === 'ftp' && !cfg.anonymous && (!cfg.user || !cfg.password)) return toast('FTP için kullanıcı ve parola girin ya da anonim girişi açın', true);
          await api.servers.start(sv.kind, cfg);
        }
      } catch (e) { toast(e.message, true); }
    });
    cards.append(card);
    serverCards[sv.kind] = card;
    sync();
  }
  renderServerPills();
}
const serverCards = {};
api.servers.onStatus((kind, on) => {
  serverRunning[kind] = on;
  if (serverCards[kind] && serverCards[kind].isConnected) serverCards[kind].sync();
  renderServerPills();
});
api.servers.onLog((kind, msg) => {
  serverLogs.push(`${SERVER_META[kind].name}: ${msg}`);
  if (serverLogs.length > 500) serverLogs.shift();
  const w = openWindows.get('servers');
  if (w && w.logBox) { w.logBox.textContent = serverLogs.join('\n'); w.logBox.scrollTop = w.logBox.scrollHeight; }
});

// ======================================================================= Tüneller
const tunnelStatus = {};
async function openTunnels() {
  const tbody = el('tbody');
  const logBox = el('div', { class: 'out', style: 'min-height:80px;max-height:140px' });
  const sel = el('select', {}, ...state.sessions.filter(s => !s.type || s.type === 'ssh').map(s => el('option', { value: s.id, text: `${s.name} (${s.host})` })));
  const f = {
    name: el('input', { placeholder: 'örn. Splunk web', style: 'width:130px' }),
    bind: el('select', {}, el('option', { value: '127.0.0.1', text: '127.0.0.1 (sadece bu Mac)' }), el('option', { value: '0.0.0.0', text: '0.0.0.0 (ağa açık)' })),
    lport: el('input', { type: 'number', placeholder: '8000', style: 'width:80px' }),
    rhost: el('input', { placeholder: '127.0.0.1', value: '127.0.0.1', style: 'width:130px' }),
    rport: el('input', { type: 'number', placeholder: '8000', style: 'width:80px' }),
  };
  const add = el('button', { class: 'btn primary', text: '＋ Ekle' });
  const body = el('div', { style: 'display:flex;flex-direction:column;gap:8px;flex:1;min-height:0' },
    el('div', { class: 'muted', text: 'Yerel yönlendirme (ssh -L): Bu Mac\'teki bir porta gelen bağlantılar SSH sunucusu üzerinden hedefe iletilir.' }),
    el('div', { class: 'form' },
      el('label', {}, 'Ad', f.name), el('label', {}, 'Dinle', f.bind), el('label', {}, 'Yerel port', f.lport),
      el('label', {}, 'SSH sunucusu', sel), el('label', {}, 'Hedef host', f.rhost), el('label', {}, 'Hedef port', f.rport), add),
    el('div', { style: 'flex:1;overflow:auto;min-height:90px' }, el('table', { class: 'grid' },
      el('thead', {}, el('tr', {}, ...['Durum', 'Ad', 'Yerel', 'SSH sunucusu', 'Hedef', ''].map(h => el('th', { text: h })))), tbody)),
    el('b', { text: 'Günlük' }), logBox);
  const { win, existed } = floatWin('tunnels', '🔀 SSH tünelleri', body, { w: 860, h: 520 });
  if (existed) return;
  win.logBox = logBox;
  win.refresh = refresh;

  async function refresh() {
    const list = await api.tunnels.list();
    tbody.replaceChildren();
    if (!list.length) tbody.append(el('tr', {}, el('td', { colspan: 6, class: 'muted', text: 'Henüz tünel yok' })));
    for (const t of list) {
      tunnelStatus[t.id] = t.status;
      const s = state.sessions.find(x => x.id === t.sessionId);
      const on = t.status === 'running';
      const toggle = el('button', { class: 'btn small ' + (on ? 'danger' : 'primary'), text: on ? '■ Durdur' : '▶ Başlat' });
      toggle.addEventListener('click', async () => {
        try {
          if (on) await api.tunnels.stop(t.id);
          else {
            let overrides;
            if (s && (s.authType || 'password') === 'password' && !s.has_password) {
              const user = s.username || await promptText('Kullanıcı adı', '', { desc: `${s.host} için` });
              if (!user) return;
              const pw = await promptText('Şifre', '', { password: true, desc: `${user}@${s.host}` });
              if (pw == null) return;
              overrides = { username: user, password: pw };
            } else if (s && !s.username) {
              const user = await promptText('Kullanıcı adı', '', { desc: `${s.host} için` });
              if (!user) return;
              overrides = { username: user };
            }
            toggle.disabled = true; toggle.textContent = 'Bağlanıyor…';
            await api.tunnels.start(t.id, overrides);
          }
        } catch (e) { toast(e.message, true); }
        refresh();
      });
      const del = el('button', { class: 'btn small', text: '🗑', title: 'Sil' });
      del.addEventListener('click', async () => { if (confirm('Tünel silinsin mi?')) { await api.tunnels.remove(t.id); refresh(); } });
      tbody.append(el('tr', {},
        el('td', { text: on ? '🟢 Çalışıyor' : '⚪ Durdu' }),
        el('td', { text: t.name || '—' }),
        el('td', { text: `${t.bindAddress}:${t.localPort}` }),
        el('td', { text: s ? s.name : '(silinmiş oturum)' }),
        el('td', { text: `${t.remoteHost}:${t.remotePort}` }),
        el('td', {}, toggle, ' ', del)));
    }
    renderServerPills();
  }
  add.addEventListener('click', async () => {
    try {
      await api.tunnels.save({ name: f.name.value, sessionId: sel.value, bindAddress: f.bind.value, localPort: f.lport.value, remoteHost: f.rhost.value, remotePort: f.rport.value });
      f.name.value = ''; f.lport.value = ''; f.rport.value = '';
      refresh();
    } catch (e) { toast(e.message, true); }
  });
  refresh();
}
api.tunnels.onStatus((id, st) => {
  tunnelStatus[id] = st;
  const w = openWindows.get('tunnels');
  if (w && w.refresh) w.refresh();
  renderServerPills();
});
api.tunnels.onLog((id, msg) => {
  const w = openWindows.get('tunnels');
  if (w && w.logBox) { w.logBox.textContent += `[${new Date().toLocaleTimeString('tr-TR')}] ${msg}\n`; w.logBox.scrollTop = w.logBox.scrollHeight; }
});

// ======================================================================= Ağ araçları
const jobHandlers = new Map();
api.tools.onEvent((jobId, type, payload) => { const h = jobHandlers.get(jobId); if (h) h(type, payload); });

/** Ortak iş başlat/durdur düğmesi */
function jobRunner(btn, startLabel, run) {
  let current = null;
  btn.textContent = startLabel;
  btn.addEventListener('click', async () => {
    if (current) { api.tools.cancel(current); return; }
    const id = uid();
    current = id;
    btn.textContent = '■ Durdur';
    btn.classList.add('danger');
    try { await run(id, (fn) => jobHandlers.set(id, fn)); }
    catch (e) { toast(e.message, true); }
    finally { jobHandlers.delete(id); current = null; btn.textContent = startLabel; btn.classList.remove('danger'); }
  });
}

const PORT_PRESETS = [
  { label: 'Yaygın portlar (~55)', value: 'yaygın' },
  { label: 'Web — 80, 443, 8000, 8080, 8443, 8888', value: '80,443,8000,8008,8080,8081,8443,8888' },
  { label: 'Uzak erişim — SSH, Telnet, RDP, VNC, WinRM', value: '22,23,2222,3389,5900-5903,5985,5986' },
  { label: 'Dosya paylaşımı — FTP, TFTP, SMB, NFS, rsync', value: '20,21,69,111,139,445,873,2049' },
  { label: 'E-posta — SMTP, POP3, IMAP', value: '25,110,143,465,587,993,995' },
  { label: 'Veritabanları — MSSQL, Oracle, MySQL, PostgreSQL, Redis, Mongo, Elastic', value: '1433,1521,3306,5432,6379,9200,9300,11211,27017' },
  { label: 'Ağ servisleri — DNS, DHCP, SNMP, LDAP, Syslog, NTP', value: '53,67,123,161,162,389,514,636,3268' },
  { label: 'Splunk — 8000, 8088, 8089, 8191, 9997', value: '8000,8065,8088,8089,8191,9887,9997' },
  { label: 'Ağ cihazı yönetimi — SSH, Telnet, HTTP(S), SNMP, NETCONF', value: '22,23,80,443,161,830,8443' },
  { label: 'İlk 1024 port (1-1024)', value: '1-1024' },
  { label: 'Tüm portlar (1-65535) — uzun sürer', value: '1-65535' },
  { label: 'Özel…', value: '__custom' },
];

function openPortScan(host = '') {
  const h = el('input', { value: host, placeholder: '192.168.1.10 veya sunucu.local', style: 'width:200px' });
  const preset = el('select', { style: 'width:330px' }, ...PORT_PRESETS.map(x => el('option', { value: x.value, text: x.label })));
  const custom = el('input', { placeholder: 'örn. 22,80,1000-2000', style: 'width:170px' });
  const customLabel = el('label', {}, 'Özel portlar', custom);
  customLabel.hidden = true;
  preset.value = storageGet('portPreset', 'yaygın');
  if (preset.selectedIndex < 0) preset.value = 'yaygın';
  custom.value = storageGet('portCustom', '');
  const syncPreset = () => { customLabel.hidden = preset.value !== '__custom'; if (!customLabel.hidden) custom.focus(); };
  preset.addEventListener('change', () => { storageSet('portPreset', preset.value); syncPreset(); });
  syncPreset();
  const p = { get value() { return preset.value === '__custom' ? custom.value : preset.value; } };
  const t = el('input', { type: 'number', value: 1200, style: 'width:80px' });
  const btn = el('button', { class: 'btn primary' });
  const prog = el('div', { class: 'prog' }, el('div'));
  const tbody = el('tbody');
  const summary = el('div', { class: 'muted' });
  const body = el('div', { style: 'display:flex;flex-direction:column;gap:8px;flex:1;min-height:0' },
    el('div', { class: 'form' }, el('label', {}, 'Hedef', h), el('label', {}, 'Portlar', preset), customLabel, el('label', {}, 'Zaman aşımı (ms)', t), btn),
    prog, summary,
    el('div', { style: 'flex:1;overflow:auto' }, el('table', { class: 'grid' }, el('thead', {}, el('tr', {}, el('th', { text: 'Port' }), el('th', { text: 'Durum' }), el('th', { text: 'Servis' }))), tbody)));
  floatWin('portscan:' + uid(), '🔎 Port tarayıcı', body, { w: 760, h: 500 });
  jobRunner(btn, '▶ Tara', async (id, on) => {
    if (!h.value.trim()) throw new Error('Hedef girin');
    if (preset.value === '__custom') { if (!custom.value.trim()) throw new Error('Özel port listesi girin'); storageSet('portCustom', custom.value); }
    tbody.replaceChildren();
    summary.textContent = 'Taranıyor…';
    prog.firstChild.style.width = '0';
    on((type, d) => {
      if (type === 'result') tbody.append(el('tr', {}, el('td', { text: String(d.port) }), el('td', { text: '🟢 açık' }), el('td', { text: d.service })));
      if (type === 'progress') prog.firstChild.style.width = (d.done / d.total * 100) + '%';
    });
    const r = await api.tools.portscan(id, h.value.trim(), p.value, t.value);
    summary.textContent = `${r.address}: ${r.scanned} port tarandı, ${r.open.length} açık port bulundu.`;
    if (!r.open.length) tbody.append(el('tr', {}, el('td', { colspan: 3, class: 'muted', text: 'Açık port bulunamadı' })));
  });
}

async function openNetScan() {
  const info = await api.info().catch(() => ({ ips: [] }));
  const guess = info.ips[0] ? info.ips[0].replace(/\.\d+$/, '.0/24') : '192.168.1.0/24';
  const r = el('input', { value: guess, style: 'width:200px' });
  const rn = el('input', { type: 'checkbox' });
  const btn = el('button', { class: 'btn primary' });
  const prog = el('div', { class: 'prog' }, el('div'));
  const tbody = el('tbody');
  const summary = el('div', { class: 'muted', text: 'Cihazlar yaygın portlara (22, 80, 443, 445, 3389…) TCP ile dokunularak bulunur. İlk taramada macOS "yerel ağ erişimi" izni isteyebilir.' });
  const body = el('div', { style: 'display:flex;flex-direction:column;gap:8px;flex:1;min-height:0' },
    el('div', { class: 'form' }, el('label', {}, 'Aralık', r),
      el('label', { style: 'flex-direction:row;align-items:center', title: 'Bulunan IP adresleri sistemin DNS sunucusuna sorulur' }, rn, 'DNS adlarını çöz'), btn), prog, summary,
    el('div', { style: 'flex:1;overflow:auto' }, el('table', { class: 'grid' },
      el('thead', {}, el('tr', {}, ...['IP', 'Ad (DNS)', 'Açık portlar', ''].map(x => el('th', { text: x })))), tbody)));
  floatWin('netscan:' + uid(), '📡 Ağ tarayıcı', body, { w: 720, h: 520 });
  jobRunner(btn, '▶ Tara', async (id, on) => {
    tbody.replaceChildren();
    prog.firstChild.style.width = '0';
    let n = 0;
    on((type, d) => {
      if (type === 'progress') { prog.firstChild.style.width = (d.done / d.total * 100) + '%'; summary.textContent = `${d.done}/${d.total} adres · ${n} cihaz`; }
      if (type === 'result') {
        n++;
        const actions = el('td', {},
          d.open.includes(22) ? el('button', { class: 'btn small', text: 'SSH', onclick: () => window.quickConnect(d.ip) }) : null, ' ',
          el('button', { class: 'btn small', text: 'Port tara', onclick: () => openPortScan(d.ip) }));
        tbody.append(el('tr', {}, el('td', { text: d.ip }), el('td', { text: d.name }), el('td', { text: d.open.join(', ') || '(kapalı ama yanıt veriyor)' }), actions));
      }
    });
    const res = await api.tools.netscan(id, r.value.trim(), rn.checked);
    summary.textContent = `Tarama bitti: ${res.length} cihaz bulundu.`;
  });
}

function openPing(kind = 'ping') {
  const h = el('input', { placeholder: '8.8.8.8 veya sunucu.local', style: 'width:220px' });
  const c = el('input', { type: 'number', value: 5, min: 0, style: 'width:70px', title: '0 = sürekli' });
  const mode = el('select', {}, el('option', { value: 'ping', text: 'Ping' }), el('option', { value: 'traceroute', text: 'Traceroute' }));
  mode.value = kind;
  const btn = el('button', { class: 'btn primary' });
  const out = el('div', { class: 'out dark' });
  const body = el('div', { style: 'display:flex;flex-direction:column;gap:8px;flex:1;min-height:0' },
    el('div', { class: 'form' }, el('label', {}, 'Araç', mode), el('label', {}, 'Hedef', h), el('label', {}, 'Sayı (0=sürekli)', c), btn), out);
  floatWin('ping:' + uid(), '📶 Ping / Traceroute', body, { w: 640, h: 440 });
  setTimeout(() => h.focus(), 30);
  h.addEventListener('keydown', e => { if (e.key === 'Enter') btn.click(); });
  jobRunner(btn, '▶ Başlat', async (id, on) => {
    if (!h.value.trim()) throw new Error('Hedef girin');
    out.textContent = '';
    on((type, d) => { if (type === 'output') { out.textContent += d; out.scrollTop = out.scrollHeight; } });
    if (mode.value === 'ping') await api.tools.ping(id, h.value.trim(), Number(c.value));
    else await api.tools.traceroute(id, h.value.trim());
  });
}

function openKeygen() {
  const type = el('select', {}, el('option', { value: 'ed25519', text: 'Ed25519 (önerilen)' }), el('option', { value: 'rsa', text: 'RSA' }), el('option', { value: 'ecdsa', text: 'ECDSA' }));
  const bits = el('select', {}, ...[2048, 3072, 4096].map(b => el('option', { value: b, text: b + ' bit' })));
  bits.value = '4096';
  const comment = el('input', { value: 'macterm', style: 'width:160px' });
  const pass = el('input', { type: 'password', placeholder: '(isteğe bağlı)', style: 'width:150px' });
  const gen = el('button', { class: 'btn primary', text: '⚙ Üret' });
  const saveB = el('button', { class: 'btn', text: '💾 Üret ve kaydet…' });
  const pub = el('textarea', { class: 'editor', readonly: true, style: 'min-height:70px;white-space:pre-wrap;word-break:break-all' });
  const priv = el('textarea', { class: 'editor', readonly: true, style: 'min-height:140px' });
  const copyPub = el('button', { class: 'btn small', text: 'Açık anahtarı kopyala', onclick: () => navigator.clipboard.writeText(pub.value).then(() => toast('Kopyalandı')) });
  const note = el('div', { class: 'muted' });
  const bitsLabel = el('label', {}, 'Boyut', bits);
  bitsLabel.hidden = true;
  type.addEventListener('change', () => { bitsLabel.hidden = type.value !== 'rsa'; });
  const body = el('div', { style: 'display:flex;flex-direction:column;gap:8px;flex:1;min-height:0' },
    el('div', { class: 'form' }, el('label', {}, 'Tür', type), bitsLabel, el('label', {}, 'Açıklama', comment), el('label', {}, 'Parola', pass), gen, saveB),
    note,
    el('div', { style: 'display:flex;align-items:center;gap:8px' }, el('b', { text: 'Açık anahtar (sunucudaki ~/.ssh/authorized_keys dosyasına ekleyin)' }), copyPub), pub,
    el('b', { text: 'Özel anahtar (gizli tutun)' }), priv);
  floatWin('keygen', '🔑 SSH anahtar üretici', body, { w: 720, h: 560 });
  const run = async save => {
    try {
      const r = await api.tools.keygen({ type: type.value, bits: Number(bits.value), comment: comment.value, passphrase: pass.value, save });
      if (!r) return;
      pub.value = r.public; priv.value = r.private;
      note.textContent = r.savePath ? `Kaydedildi: ${r.savePath} ve ${r.savePath}.pub` : 'Üretildi (kaydedilmedi).';
    } catch (e) { toast(e.message, true); }
  };
  gen.addEventListener('click', () => run(false));
  saveB.addEventListener('click', () => run(true));
}

// ======================================================================= Ayarlar
function openSettings() {
  const fs = el('input', { type: 'number', min: 9, max: 28, value: settings.fontSize, style: 'width:70px' });
  const ff = el('select', {}, ...['Menlo', 'SF Mono', 'Monaco', 'Courier New', 'Andale Mono'].map(n => el('option', { value: `${n.includes(' ') ? `"${n}"` : n}, Menlo, monospace`, text: n })));
  ff.value = [...ff.options].find(o => settings.fontFamily.startsWith(o.value.split(',')[0]))?.value || ff.options[0].value;
  const sch = el('select', {}, ...Object.entries(SCHEMES).map(([k, v]) => el('option', { value: k, text: v.label })));
  sch.value = settings.scheme;
  const cur = el('select', {}, el('option', { value: 'block', text: 'Blok' }), el('option', { value: 'bar', text: 'Çizgi' }), el('option', { value: 'underline', text: 'Alt çizgi' }));
  cur.value = settings.cursorStyle;
  const sb = el('input', { type: 'number', min: 1000, max: 200000, step: 1000, value: settings.scrollback, style: 'width:100px' });
  const hl = el('select', {}, ...Object.entries(window.HL_PROFILE_LABELS).map(([k, v]) => el('option', { value: k, text: v })));
  hl.value = settings.hlProfile || 'auto';
  const chk = (k, label) => { const c = el('input', { type: 'checkbox', checked: settings[k] }); c.dataset.k = k; return el('label', {}, c, label); };
  const checks = [
    chk('copyOnSelect', 'Seçince otomatik kopyala'),
    chk('rightClickPaste', 'Seçim yokken sağ tık yapıştırsın (seçim varsa her zaman sadece kopyalar)'),
    chk('cursorBlink', 'İmleç yanıp sönsün'),
    chk('optionIsMeta', 'Option (⌥) tuşunu Meta/Alt olarak kullan (açıkken Türkçe klavyede @ | # [ ] { } yazılamaz)'),
    chk('confirmClose', 'Bağlı sekmeyi kapatırken sor'),
    chk('showBanner', 'Bağlanırken karşılama kutusunu göster'),
  ];
  const saveB = el('button', { class: 'btn primary', text: 'Kaydet' });
  const body = el('div', { style: 'display:flex;flex-direction:column;gap:12px' },
    el('fieldset', { class: 'box' }, el('legend', { text: 'Terminal' }),
      el('div', { class: 'kv' },
        el('span', { text: 'Yazı tipi' }), ff, el('span', { text: 'Yazı boyutu' }), fs,
        el('span', { text: 'Renk şeması' }), sch, el('span', { text: 'İmleç' }), cur,
        el('span', { text: 'Geri kaydırma (satır)' }), sb,
        el('span', { text: 'Sözdizimi renklendirme' }), hl)),
    el('fieldset', { class: 'box' }, el('legend', { text: 'Davranış' }), el('div', { style: 'display:flex;flex-direction:column;gap:6px' }, ...checks)),
    el('div', { style: 'display:flex;justify-content:flex-end' }, saveB));
  const { win, existed } = floatWin('settings', '⚙️ Ayarlar', body, { w: 520, h: 470 });
  if (existed) return;
  saveB.addEventListener('click', () => {
    Object.assign(settings, {
      fontSize: Number(fs.value) || 13, fontFamily: ff.value, scheme: sch.value, cursorStyle: cur.value,
      scrollback: Number(sb.value) || 10000, hlProfile: hl.value,
    });
    for (const l of checks) { const c = l.querySelector('input'); settings[c.dataset.k] = c.checked; }
    saveSettings();
    applySettings();
    toast('Ayarlar kaydedildi');
    win.close();
  });
}

function applySettings() {
  const theme = termTheme();
  for (const t of state.tabs.values()) {
    if (!t.session.highlight && t.kind !== 'local') t.hl.setProfile(settings.hlProfile || 'auto');
    Object.assign(t.term.options, {
      fontSize: settings.fontSize, fontFamily: settings.fontFamily, theme, cursorStyle: settings.cursorStyle,
      cursorBlink: settings.cursorBlink, scrollback: settings.scrollback, macOptionIsMeta: !!settings.optionIsMeta,
    });
    t.pane.querySelector('.pane-body').style.setProperty('--termbg', theme.background);
    refit(t);
  }
}

function setFont(size) {
  settings.fontSize = Math.max(9, Math.min(28, size));
  saveSettings();
  applySettings();
}

// ======================================================================= Yardım
function openHelp() {
  const rows = [
    ['⌘N', 'Yeni oturum'], ['⌘T', 'Yerel terminal'], ['⌘W', 'Sekmeyi kapat'], ['⌘⇧M', 'MultiExec aç/kapat'],
    ['⌘⇧V', 'Panodakini tüm oturumlara yapıştır'], ['⌘⇧F', 'Sol paneli gizle/göster'], ['⌘K', 'Ekranı temizle'],
    ['⌘ + / ⌘ −', 'Yazı boyutu'], ['⌥← / ⌥→', 'Kelime geri / ileri'], ['⌥⌫', 'Önceki kelimeyi sil'], ['Seçmek', 'Seçilen metin otomatik kopyalanır'], ['Sağ tık', 'Seçim varsa kopyalar, yoksa yapıştırır'], ['Enter', 'Kopan bağlantıyı yeniden kur'],
  ];
  const body = el('div', { style: 'display:flex;flex-direction:column;gap:10px' },
    el('div', { class: 'logo', style: 'justify-content:center' }, el('span', { class: 'logo-mark', style: 'font-size:22px', text: '>_' }), el('span', { class: 'logo-text', style: 'font-size:26px', text: 'MacTerm' })),
    el('div', { class: 'muted', style: 'text-align:center', text: 'SSH · SFTP · MultiExec · Tüneller · FTP/TFTP/HTTP sunucuları · Ağ araçları' }),
    el('table', { class: 'grid' }, el('tbody', {}, ...rows.map(([k, v]) => el('tr', {}, el('td', { style: 'width:110px;font-weight:600', text: k }), el('td', { text: v }))))));
  floatWin('help', '❓ Yardım', body, { w: 460, h: 470 });
}

// ======================================================================= Menüler
const TOOL_ITEMS = [
  { cat: 'Ağ', items: [
    { icon: '🔎', label: 'Port tarayıcı', action: () => openPortScan() },
    { icon: '📡', label: 'Ağ tarayıcı', action: openNetScan },
    { icon: '📶', label: 'Ping', action: () => openPing('ping') },
    { icon: '🧭', label: 'Traceroute', action: () => openPing('traceroute') },
  ] },
  { cat: 'Sunucular', items: [
    { icon: '📂', label: 'FTP sunucusu', action: openServers },
    { icon: '📦', label: 'TFTP sunucusu', action: openServers },
    { icon: '🌍', label: 'HTTP sunucusu', action: openServers },
  ] },
  { cat: 'SSH', items: [
    { icon: '🔀', label: 'SSH tünelleri', action: openTunnels },
    { icon: '🔑', label: 'SSH anahtar üretici', action: openKeygen },
    { icon: '💻', label: 'Yerel terminal', action: () => openLocal() },
  ] },
];

function renderToolList() {
  const box = $('#tool-list');
  box.replaceChildren();
  for (const g of TOOL_ITEMS) {
    box.append(el('div', { class: 'tl-cat', text: g.cat }));
    for (const it of g.items) box.append(el('div', { class: 'tl-item', onclick: it.action }, el('i', { text: it.icon }), el('span', { text: it.label })));
  }
}
const toolMenuItems = () => TOOL_ITEMS.flatMap((g, i) => [i ? '-' : null, ...g.items.map(it => ({ label: `${it.icon}  ${it.label}`, action: it.action }))]);

function menuItems(name) {
  switch (name) {
    case 'terminal': return [
      { label: 'Yeni oturum…', key: '⌘N', action: () => editSession() },
      { label: 'Yerel terminal', key: '⌘T', action: () => openLocal() },
      { label: 'Sekmeyi kapat', key: '⌘W', action: () => state.active && window.closeTab(state.active) },
      '-',
      { label: 'Hepsine yapıştır', key: '⌘⇧V', action: pasteAll },
      { label: 'MultiExec', key: '⌘⇧M', action: () => setMulti(!state.multi) },
    ];
    case 'sessions': {
      const list = state.sessions.slice(0, 20).map(s => ({ label: `${typeIcon(s)}  ${s.name}`, action: () => openTab(s) }));
      return [{ label: 'Yeni oturum…', key: '⌘N', action: () => editSession() }, list.length ? '-' : null, ...list];
    }
    case 'view': return [
      { label: 'Sol paneli gizle/göster', key: '⌘⇧F', action: () => window.toggleSidebar() },
      { label: 'Oturumlar paneli', action: () => window.showPanel('sessions') },
      { label: 'Araçlar paneli', action: () => window.showPanel('tools') },
      { label: 'SFTP paneli', action: () => window.showPanel('sftp') },
      '-',
      { label: 'Yazıyı büyüt', key: '⌘+', action: () => setFont(settings.fontSize + 1) },
      { label: 'Yazıyı küçült', key: '⌘−', action: () => setFont(settings.fontSize - 1) },
      { label: 'Tam ekran', action: () => document.fullscreenElement ? document.exitFullscreen() : document.documentElement.requestFullscreen() },
    ];
    case 'servers': return [{ label: '🌐  Sunucular penceresi…', action: openServers }, '-', ...TOOL_ITEMS[1].items.map(it => ({ label: `${it.icon}  ${it.label}`, action: it.action }))];
    case 'tools': return toolMenuItems();
    case 'settings': return [{ label: '⚙️  Ayarlar…', action: openSettings }];
    case 'help': return [{ label: '❓  Kısayollar ve hakkında', action: openHelp }];
    default: return [];
  }
}
