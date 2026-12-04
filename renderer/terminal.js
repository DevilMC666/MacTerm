'use strict';
/* global Terminal, FitAddon, api, $, $$, el, toast, settings, termTheme, storageGet, storageSet, showMenu, setStatus,
   renderTree, sftpOpen, sftpFollow, editSession, uid */
// Sekmeler, terminaller, giriş istemleri, MultiExec, ana sayfa

const state = {
  sessions: [],
  tabs: new Map(),  // tabId -> tab
  order: [],
  active: null,     // null = ana sayfa
  multi: false,
};
let tabSeq = 0;
let tabNo = 0;

// ---------------------------------------------------------------- son oturumlar
function addRecent(s) {
  const list = storageGet('recent', []).filter(r => r.id !== s.id);
  list.unshift({ id: s.id, name: s.name, host: s.host, type: s.type || 'ssh', at: Date.now() });
  storageSet('recent', list.slice(0, 12));
}
function saveOpenTabs() {
  storageSet('lastOpen', state.order.map(id => state.tabs.get(id)).filter(t => t.session.id).map(t => t.session.id));
}

// ---------------------------------------------------------------- terminal içi istem (login as / password)
/** Terminalde satır okur. hidden=true ise karakterleri göstermez. Ctrl+C → null */
function termReadLine(tab, label, hidden = false) {
  return new Promise(resolve => {
    tab.term.write(label);
    let buf = '';
    tab.cancelPrompt = () => { tab.promptHandler = null; tab.cancelPrompt = null; resolve(null); };
    tab.promptHandler = data => {
      for (const ch of data) {
        if (ch === '\r' || ch === '\n') { tab.promptHandler = null; tab.cancelPrompt = null; tab.term.write('\r\n'); return resolve(buf); }
        if (ch === '\x03') { tab.promptHandler = null; tab.cancelPrompt = null; tab.term.write('^C\r\n'); return resolve(null); }
        if (ch === '\x7f' || ch === '\b') { if (buf.length) { buf = [...buf].slice(0, -1).join(''); if (!hidden) tab.term.write('\b \b'); } continue; }
        if (ch === '\x15') { if (!hidden) tab.term.write('\b \b'.repeat([...buf].length)); buf = ''; continue; }
        if (ch < ' ' || ch === '\x1b') continue;
        buf += ch;
        if (!hidden) tab.term.write(ch);
      }
    };
  });
}

function banner(tab) {
  if (!settings.showBanner) return;
  const s = tab.session;
  const W = 62;
  const line = (txt = '') => {
    const vis = [...txt.replace(/\x1b\[[0-9;]*m/g, '')].length;
    return '    \x1b[36m│\x1b[0m' + txt + ' '.repeat(Math.max(0, W - vis)) + '\x1b[36m│\x1b[0m\r\n';
  };
  const center = t => { const n = [...t].length; const l = Math.floor((W - n) / 2); return ' '.repeat(l) + '\x1b[1m' + t + '\x1b[0m'; };
  const target = `${s.username ? s.username + '@' : ''}${s.host}${Number(s.port) !== 22 ? ':' + s.port : ''}`;
  tab.term.write('\r\n    \x1b[36m┌' + '─'.repeat(W) + '┐\x1b[0m\r\n' +
    line(center('• MacTerm SSH istemcisi •')) +
    line() +
    line(` \x1b[1;33m➤\x1b[0m SSH oturumu: \x1b[1;32m${target}\x1b[0m`) +
    line('   • SFTP tarayıcı   : \x1b[32m✓\x1b[0m  (sol paneldeki SFTP sekmesi)') +
    line('   • MultiExec       : ⌘⇧M   • Hepsine yapıştır : ⌘⇧V') +
    line('   • Kimlik doğrulama: ' + ({ password: 'şifre', key: 'özel anahtar', agent: 'SSH agent' }[s.authType] || 'şifre')) +
    '    \x1b[36m└' + '─'.repeat(W) + '┘\x1b[0m\r\n\r\n');
}

// ---------------------------------------------------------------- sekmeler
function openTab(session) {
  if (!session) return null;
  const id = 't' + (++tabSeq);
  const no = ++tabNo;
  const term = new Terminal({
    fontFamily: settings.fontFamily,
    fontSize: settings.fontSize,
    cursorBlink: settings.cursorBlink,
    cursorStyle: settings.cursorStyle,
    scrollback: settings.scrollback,
    macOptionIsMeta: !!settings.optionIsMeta, // kapalı: ⌥Q=@, ⌥7=| gibi karakterler yazılır
    macOptionClickForcesSelection: true, // fare modundaki programlarda (tmux, mc) ⌥ ile seçim
    rightClickSelectsWord: false,         // macOS varsayılanı sağ tıkta seçimi imleçteki kelimeyle değiştiriyordu
    allowProposedApi: false,
    theme: termTheme(),
  });
  const fit = new FitAddon.FitAddon();
  term.loadAddon(fit);

  const targetBox = el('input', { type: 'checkbox', checked: true, title: 'MultiExec hedefi' });
  const head = el('div', { class: 'pane-head' }, targetBox, el('span', { class: 'ph-title', text: session.name }));
  const body = el('div', { class: 'pane-body' });
  const pane = el('div', { class: 'pane target' }, head, body);
  body.style.setProperty('--termbg', termTheme().background);
  $('#terms').append(pane);
  term.open(body);

  const tab = {
    id, no, session, term, fit, pane, targetBox,
    kind: ['local', 'serial'].includes(session.type) ? session.type : 'ssh',
    status: 'connecting', target: true, promptHandler: null, creds: null,
    sftpPath: null, sftpItems: [], sftpSel: new Set(), cwd: null,
  };
  const kindNow = tab.kind;
  tab.hl = new window.Highlighter(d => term.write(d), {
    profile: session.highlight || (kindNow === 'local' ? 'off' : settings.hlProfile || 'auto'),
    isAltScreen: () => term.buffer.active.type === 'alternate',
  });
  state.tabs.set(id, tab);
  state.order.push(id);

  targetBox.addEventListener('change', () => setTarget(tab, targetBox.checked));
  pane.addEventListener('mousedown', () => { if (state.active !== id) activate(id); });

  term.onData(data => {
    if (tab.promptHandler) return tab.promptHandler(data);
    if (tab.status === 'closed') { if (data === '\r') connectTab(tab); return; }
    if (tab.status !== 'connected') return;
    if (state.multi && $('#mb-sync').checked && tab.target) api.ssh.broadcast(targetIds(), data);
    else api.ssh.write(id, data);
  });
  term.onResize(({ cols, rows }) => api.ssh.resize(id, cols, rows));
  // Seçince kopyala (sürükleme bitince bir kez)
  let selTimer = null;
  term.onSelectionChange(() => {
    if (!settings.copyOnSelect) return;
    clearTimeout(selTimer);
    selTimer = setTimeout(() => {
      const sel = term.getSelection();
      if (sel) copyText(sel, false);
    }, 120);
  });

  // OSC 7: kabuk geçerli klasörü bildirir → SFTP paneli takip edebilir
  term.parser.registerOscHandler(7, data => {
    const m = String(data).match(/^file:\/\/[^/]*(\/.*)$/);
    if (m) { try { tab.cwd = decodeURIComponent(m[1]); } catch (_) { tab.cwd = m[1]; } sftpFollow(tab); }
    return true;
  });

  term.attachCustomKeyEventHandler(ev => {
    if (ev.type !== 'keydown') return true;
    const mod = api.platform === 'darwin' ? ev.metaKey : (ev.ctrlKey && ev.shiftKey);
    if (mod && !ev.shiftKey && ev.key.toLowerCase() === 'c' && term.hasSelection()) {
      copyText(term.getSelection(), false);
      return false;
    }
    if (mod && ev.key.toLowerCase() === 'k') { term.clear(); return false; }
    if (api.platform === 'darwin' && ev.altKey && !ev.metaKey && !ev.ctrlKey && !settings.optionIsMeta) {
      const seq = { ArrowLeft: '\x1bb', ArrowRight: '\x1bf', Backspace: '\x17' }[ev.key];
      if (seq) {
        if (tab.status === 'connected') {
          if (state.multi && $('#mb-sync').checked && tab.target) api.ssh.broadcast(targetIds(), seq); else api.ssh.write(id, seq);
        }
        return false;
      }
    }
    return true;
  });

  // Sağ tık: seçim varsa SADECE kopyala (asla yapıştırma); seçim yoksa yapıştır (ayara göre) ya da menü
  body.addEventListener('contextmenu', async e => {
    e.preventDefault();
    const sel = term.getSelection();
    if (sel) {
      await copyText(sel, true);
      term.clearSelection();
      return;
    }
    if (!settings.rightClickPaste) {
      return showMenu(e.clientX, e.clientY, [
        { label: 'Yapıştır', key: '⌘V', action: async () => pasteInto(tab, await api.readClipboard()) },
        { label: 'Hepsine yapıştır', key: '⌘⇧V', action: pasteAll },
        '-',
        { label: 'Ekranı temizle', key: '⌘K', action: () => term.clear() },
      ]);
    }
    const txt = await api.readClipboard().catch(() => '');
    if (!txt) return;
    if (state.multi && $('#mb-sync').checked && tab.target) pasteAll();
    else pasteInto(tab, txt);
  });

  new ResizeObserver(() => refit(tab)).observe(body);

  renderTabs();
  activate(id);
  connectTab(tab);
  if (session.id) addRecent(session);
  saveOpenTabs();
  return tab;
}

/** Panoya yaz (ana süreç üzerinden: odak/izin sorunlarından etkilenmez) */
async function copyText(text, announce) {
  try {
    await api.writeClipboard(text);
    const n = [...text].length;
    setStatus(`Panoya kopyalandı: ${n} karakter`);
    if (announce) toast(`Kopyalandı (${n} karakter)`);
  } catch (e) { toast('Kopyalanamadı: ' + e.message, true); }
}

function pasteInto(tab, text) {
  if (!text || tab.status !== 'connected') return;
  if (tab.promptHandler) return tab.promptHandler(text.replace(/\r?\n/g, '\r'));
  tab.term.paste(text); // xterm, bracketed paste modunu kendisi uygular
}

function refit(tab) {
  if (!tab.pane.offsetWidth || !tab.pane.offsetHeight) return;
  try { tab.fit.fit(); } catch (_) {}
}

async function startLocal(tab) {
  setTabStatus(tab, 'connecting');
  refit(tab);
  try {
    const r = await api.ssh.startLocal(tab.id, tab.term.cols, tab.term.rows);
    setTabStatus(tab, 'connected');
    if (r.mode === 'script') tab.term.write('\x1b[33m(python3 bulunamadı: pencere boyutu değişiklikleri kabuğa iletilemiyor)\x1b[0m\r\n');
    if (state.active === tab.id) tab.term.focus();
  } catch (e) {
    setTabStatus(tab, 'closed');
    tab.term.write(`\x1b[31m${e.message}\x1b[0m\r\n`);
  }
}

const PARITY_TR = { none: 'yok', even: 'çift', odd: 'tek', mark: 'mark', space: 'space' };
const FLOW_TR = { none: 'yok', rtscts: 'RTS/CTS', xonxoff: 'XON/XOFF' };

async function startSerial(tab) {
  const s = tab.session;
  setTabStatus(tab, 'connecting');
  if (!tab.bannerShown && settings.showBanner) {
    tab.bannerShown = true;
    const short = `${s.dataBits || 8}${(s.parity || 'none')[0].toUpperCase()}${s.stopBits || 1}`;
    tab.term.write(`\r\n    \x1b[36m┌${'─'.repeat(62)}┐\x1b[0m\r\n` +
      [`\x1b[1;33m➤\x1b[0m Seri oturum: \x1b[1;32m${s.serialPath}\x1b[0m`,
        `  • Hız          : ${s.baudRate} bps   (${short})`,
        `  • Eşlik / akış : ${PARITY_TR[s.parity] || 'yok'} / ${FLOW_TR[s.flowControl] || 'yok'}`,
        `  • BREAK        : sekmeye sağ tık → "BREAK gönder"`]
        .map(l => { const vis = [...l.replace(/\x1b\[[0-9;]*m/g, '')].length; return '    \x1b[36m│\x1b[0m ' + l + ' '.repeat(Math.max(0, 61 - vis)) + '\x1b[36m│\x1b[0m\r\n'; }).join('') +
      `    \x1b[36m└${'─'.repeat(62)}┘\x1b[0m\r\n\r\n`);
  }
  try {
    await api.ssh.openSerial(tab.id, s.id);
    setTabStatus(tab, 'connected');
    tab.term.write(`\x1b[90m${s.serialPath} açıldı (${s.baudRate} bps). Cihaz istemini görmek için Enter'a basın.\x1b[0m\r\n`);
    if (state.active === tab.id) tab.term.focus();
  } catch (e) {
    setTabStatus(tab, 'closed');
    tab.term.write(`\x1b[31mSeri port açılamadı: ${e.message}\x1b[0m\r\n\x1b[90mKabloyu kontrol edip yeniden denemek için Enter'a basın.\x1b[0m\r\n`);
  }
}

async function connectTab(tab) {
  if (tab.kind === 'local') return startLocal(tab);
  if (tab.kind === 'serial') return startSerial(tab);
  setTabStatus(tab, 'connecting');
  const s = tab.session;
  refit(tab);
  if (!tab.bannerShown) { banner(tab); tab.bannerShown = true; }
  const gray = t => tab.term.write(`\x1b[90m${t}\x1b[0m\r\n`);

  // ~/.ssh/config'e göre gerçek hedef (kullanıcı adı oradan da gelebilir)
  let info = { user: s.username, host: s.host, port: s.port };
  try { info = await api.ssh.resolve(s.id); } catch (_) {}
  if (info.fromConfig) gray(`~/.ssh/config: ${s.host} → ${info.user ? info.user + '@' : ''}${info.host}:${info.port}${info.proxyJump ? '  (ProxyJump ' + info.proxyJump + ')' : ''}${info.proxyCommand ? '  (ProxyCommand)' : ''}`);

  let username = s.username || info.user || (tab.creds && tab.creds.username) || '';
  const userTyped = !s.username && !info.user; // oturumda kayıtlı değil (bu sekmede elle girildi/girilecek)
  if (!username) {
    const u = await termReadLine(tab, `\x1b[1mlogin as:\x1b[0m `);
    if (u == null || !u.trim()) { setTabStatus(tab, 'closed'); gray("İptal edildi. Tekrar denemek için Enter'a basın."); return; }
    username = u.trim();
  }
  gray(`${username}@${info.host}:${info.port} adresine bağlanılıyor…`);
  tab.lastPw = null;
  try {
    const r = await api.ssh.connect(tab.id, s.id, tab.term.cols, tab.term.rows,
      { username, password: (tab.creds && tab.creds.password) || undefined });
    if (!state.tabs.has(tab.id)) { api.ssh.disconnect(tab.id); return; }
    // Yeniden bağlanırken tekrar sorulmasın
    tab.creds = { username, password: tab.lastPw || (tab.creds && tab.creds.password) || undefined };
    setTabStatus(tab, 'connected');
    // Elle girilen bilgileri kaydetmeyi öner (bağlantı kurulduktan sonra, bekletmeden)
    const pwTyped = tab.lastPw && ['password', 'keyboard-interactive'].includes(r && r.authMethod);
    if (s.id && !s.noSavePrompt && (userTyped || pwTyped)) {
      offerSave(tab, { username: userTyped ? username : null, password: pwTyped ? tab.lastPw : null, replacing: pwTyped && s.has_password });
    }
    api.ssh.resize(tab.id, tab.term.cols, tab.term.rows);
    if (state.active === tab.id) {
      tab.term.focus();
      sftpOpen(tab);
      // MobaXterm gibi: ilk SSH bağlantısında sol paneli SFTP'ye çevir
      if (!tab.sftpShown && !$('#app').classList.contains('no-side')) { tab.sftpShown = true; window.showPanel('sftp'); }
    }
  } catch (e) {
    if (!state.tabs.has(tab.id)) return;
    if (tab.cancelPrompt) tab.cancelPrompt();
    setTabStatus(tab, 'closed');
    tab.creds = s.username ? null : { username }; // yanlış şifreyi hatırlama
    tab.term.write(`\r\n\x1b[31mBağlantı hatası: ${e.message}\x1b[0m\r\n\x1b[90mYeniden denemek için Enter'a basın.\x1b[0m\r\n`);
  }
}

/** Terminalin üstünde, bağlantıyı ve yazmayı engellemeyen "kaydedilsin mi?" çubuğu */
function offerSave(tab, { username, password, replacing }) {
  const old = tab.pane.querySelector('.savebar');
  if (old) old.remove();
  const what = username && password ? 'kullanıcı adı ve şifre' : username ? 'kullanıcı adı' : replacing ? 'yeni şifre' : 'şifre';
  const target = `${username || (tab.creds && tab.creds.username) || ''}@${tab.session.host}`;
  const close = () => { bar.remove(); refit(tab); tab.term.focus(); };
  const save = async (withPw) => {
    try {
      const cur = state.sessions.find(x => x.id === tab.session.id);
      if (!cur) throw new Error('Oturum bulunamadı');
      const data = { ...cur };
      if (username) data.username = username;
      if (withPw && password) data.password = password;
      await api.sessions.save(data);
      await window.loadSessions();
      tab.session = state.sessions.find(x => x.id === cur.id) || tab.session;
      toast(withPw && password ? 'Kaydedildi (şifre Keychain ile şifrelenmiş olarak)' : 'Kullanıcı adı kaydedildi');
    } catch (e) { toast('Kaydedilemedi: ' + e.message, true); }
    close();
  };
  const never = async () => {
    try {
      const cur = state.sessions.find(x => x.id === tab.session.id);
      if (cur) { await api.sessions.save({ ...cur, noSavePrompt: true }); await window.loadSessions(); }
    } catch (_) {}
    close();
  };
  const bar = el('div', { class: 'savebar' },
    el('span', { text: '🔑' }),
    el('span', { class: 'sb-text', text: `${target} için ${what} ${replacing ? 'kayıtlı şifrenin yerine ' : ''}kaydedilsin mi?` }),
    el('button', { class: 'btn small primary', text: 'Kaydet', onclick: () => save(true) }),
    username && password ? el('button', { class: 'btn small', text: 'Sadece kullanıcı adı', onclick: () => save(false) }) : null,
    el('button', { class: 'btn small', text: 'Şimdi değil', onclick: close }),
    el('button', { class: 'btn small', text: 'Bu oturum için sorma', onclick: never }));
  // Düğmelere tıklamak terminalin odağını çalmasın
  bar.addEventListener('mousedown', e => { if (!e.target.closest('button')) e.preventDefault(); });
  tab.pane.insertBefore(bar, tab.pane.querySelector('.pane-body'));
  refit(tab);
}

function setTabStatus(tab, st) {
  tab.status = st;
  renderTabs();
  renderTree();
  updateMultibar();
  updateStatusBar();
}

function showHome() {
  state.active = null;
  $('#content').classList.toggle('show-terms', state.multi && state.tabs.size > 0);
  for (const t of state.tabs.values()) t.pane.classList.remove('active');
  renderTabs();
  sftpOpen(null);
  $('#home-search').focus();
}

function activate(id) {
  if (!state.tabs.has(id)) return showHome();
  if (state.active === id && $('#content').classList.contains('show-terms')) { state.tabs.get(id).term.focus(); return; }
  state.active = id;
  $('#content').classList.add('show-terms');
  for (const t of state.tabs.values()) t.pane.classList.toggle('active', t.id === id);
  renderTabs();
  const tab = state.tabs.get(id);
  requestAnimationFrame(() => { refit(tab); tab.term.focus(); });
  sftpOpen(tab);
}

function closeTab(id, force = false) {
  const tab = state.tabs.get(id);
  if (!tab) return;
  if (!force && settings.confirmClose && tab.status === 'connected' && !confirm(`"${tab.session.name}" bağlantısı kapatılsın mı?`)) return;
  if (tab.cancelPrompt) tab.cancelPrompt();
  api.ssh.disconnect(id);
  tab.term.dispose();
  tab.pane.remove();
  state.tabs.delete(id);
  const i = state.order.indexOf(id);
  state.order.splice(i, 1);
  if (state.active === id) {
    const next = state.order[Math.min(i, state.order.length - 1)];
    if (next) activate(next); else showHome();
  }
  if (!state.tabs.size && state.multi) setMulti(false);
  renderTabs(); renderTree(); layoutMulti(); updateMultibar(); updateStatusBar(); saveOpenTabs();
}

function renderTabs() {
  const bar = $('#tabs');
  bar.replaceChildren();
  $('#home-tab').classList.toggle('active', state.active === null);
  for (const id of state.order) {
    const t = state.tabs.get(id);
    const title = `${t.no}. ${t.session.name}`;
    t.pane.querySelector('.ph-title').textContent = title;
    const cb = el('input', { type: 'checkbox', checked: t.target, title: 'MultiExec hedefi' });
    cb.addEventListener('change', () => setTarget(t, cb.checked));
    cb.addEventListener('mousedown', e => e.stopPropagation());
    const icon = t.kind === 'local' ? '💻' : t.kind === 'serial' ? '🔌' : '🔐';
    const tabEl = el('div', {
      class: 'tab' + (id === state.active ? ' active' : ''),
      title: t.kind === 'local' ? 'Yerel terminal' : t.kind === 'serial' ? `${t.session.serialPath} · ${t.session.baudRate} bps` : `${t.creds && t.creds.username || t.session.username || ''}@${t.session.host}`,
      style: t.session.color ? `--tabc:${t.session.color}` : '',
    },
    state.multi ? cb : null,
    el('span', { class: 'dot ' + t.status }),
    el('span', { text: icon }),
    el('span', { class: 'title', text: title }),
    el('button', {
      class: 'x', text: '×', title: 'Kapat',
      onmousedown: e => { e.stopPropagation(); e.preventDefault(); },
      onclick: e => { e.stopPropagation(); closeTab(id); },
    }),
    t.session.color ? el('span', { class: 'cstrip' }) : null);
    tabEl.addEventListener('mousedown', e => { if (e.button === 0) activate(id); });
    tabEl.addEventListener('auxclick', e => { if (e.button === 1) closeTab(id); });
    tabEl.addEventListener('dblclick', () => renameTab(t));
    tabEl.addEventListener('contextmenu', e => {
      e.preventDefault();
      showMenu(e.clientX, e.clientY, [
        { label: 'Yeniden bağlan', action: () => { api.ssh.disconnect(id); setTimeout(() => connectTab(t), 150); } },
        t.kind === 'serial' ? { label: 'BREAK gönder', action: () => api.ssh.sendBreak(id).then(() => toast('BREAK gönderildi')).catch(e => toast(e.message, true)) } : null,
        { label: 'Çoğalt (yeni sekme)', action: () => openTab(t.session) },
        { label: 'Sekmeyi yeniden adlandır…', action: () => renameTab(t) },
        t.session.id ? { label: 'Oturum ayarlarını düzenle…', action: () => editSession(state.sessions.find(x => x.id === t.session.id)) } : null,
        { label: 'Ekranı temizle', action: () => t.term.clear() },
        '-',
        ...Object.entries(window.HL_PROFILE_LABELS).map(([k, v]) => ({
          label: `${t.hl.profile === k ? '✓' : '   '}  🎨 ${v}`,
          action: () => { t.hl.setProfile(k); toast('Renklendirme: ' + v + ' (yeni çıktılara uygulanır)'); },
        })),
        '-',
        { label: 'Kapat', action: () => closeTab(id) },
        { label: 'Diğerlerini kapat', action: () => state.order.filter(x => x !== id).forEach(x => closeTab(x, true)) },
        { label: 'Hepsini kapat', danger: true, action: () => { if (confirm('Tüm sekmeler kapatılsın mı?')) [...state.order].forEach(x => closeTab(x, true)); } },
      ]);
    });
    bar.append(tabEl);
  }
}

async function renameTab(t) {
  const n = await window.promptText('Sekme adı', t.session.name);
  if (n && n.trim()) { t.session = { ...t.session, name: n.trim() }; renderTabs(); }
}

let promptChain = Promise.resolve();
api.ssh.onPrompt((tabId, reqId, req) => {
  promptChain = promptChain.then(async () => {
    const tab = state.tabs.get(tabId);
    if (!tab) return api.ssh.answerPrompt(reqId, null);
    const gray = t => tab.term.write(`\x1b[90m${t}\x1b[0m\r\n`);
    if (req.name) gray(req.name);
    if (req.instructions) tab.term.write(String(req.instructions).replace(/\r?\n/g, '\r\n') + '\r\n');
    const answers = [];
    for (const p of req.prompts || []) {
      const a = await termReadLine(tab, p.prompt, !p.echo);
      if (a == null) return api.ssh.answerPrompt(reqId, null);
      answers.push(a);
    }
    if (req.kind === 'password') tab.lastPw = answers[0];
    return api.ssh.answerPrompt(reqId, answers);
  }).catch(() => {});
});

api.ssh.onData((id, data) => { const t = state.tabs.get(id); if (t) t.hl.write(data); });
api.ssh.onClose(id => {
  const t = state.tabs.get(id);
  if (!t || t.status === 'closed') return;
  setTabStatus(t, 'closed');
  t.term.write("\r\n\x1b[90m[Oturum kapandı — yeniden bağlanmak için Enter'a basın]\x1b[0m\r\n");
  if (state.active === id) sftpOpen(t);
});

// ---------------------------------------------------------------- MultiExec
function targetIds() {
  return state.order.filter(id => { const t = state.tabs.get(id); return t.target && t.status === 'connected'; });
}

function setTarget(tab, on) {
  tab.target = on;
  tab.targetBox.checked = on;
  tab.pane.classList.toggle('target', on);
  renderTabs();
  updateMultibar();
}

function setMulti(on) {
  if (on && !state.tabs.size) { toast('Önce en az bir oturum açın', true); return; }
  state.multi = on;
  $('#tb-multi').classList.toggle('on', on);
  $('#multibar').hidden = !on;
  $('#terms').classList.toggle('multi', on);
  if (on) $('#content').classList.add('show-terms');
  layoutMulti();
  renderTabs();
  updateMultibar();
  if (on) $('#mb-input').focus();
  else if (state.active) activate(state.active); else showHome();
}

function layoutMulti() {
  const terms = $('#terms');
  if (!state.multi) { terms.style.gridTemplateColumns = ''; terms.style.gridTemplateRows = ''; }
  else {
    const n = Math.max(1, state.tabs.size);
    const cols = Math.ceil(Math.sqrt(n));
    const rows = Math.ceil(n / cols);
    terms.style.gridTemplateColumns = `repeat(${cols}, minmax(0, 1fr))`;
    terms.style.gridTemplateRows = `repeat(${rows}, minmax(0, 1fr))`;
  }
  requestAnimationFrame(() => state.tabs.forEach(refit));
}

function updateMultibar() {
  const total = [...state.tabs.values()].filter(t => t.status === 'connected').length;
  $('#mb-targets').textContent = `Hedef: ${targetIds().length} / ${total} bağlı oturum`;
}

/** Panodaki metni tüm hedef oturumlara yapıştır. MultiExec kapalıysa bağlı tüm oturumlara. */
async function pasteAll() {
  const ids = state.multi ? targetIds() : state.order.filter(id => state.tabs.get(id).status === 'connected');
  if (!ids.length) { toast('Bağlı oturum yok', true); return; }
  const text = await api.readClipboard().catch(() => '');
  if (!text) { toast('Pano boş', true); return; }
  const lines = text.split(/\r?\n/).length;
  if (lines > 1 && !confirm(`${lines} satırlık metin ${ids.length} oturuma yapıştırılacak. Devam edilsin mi?`)) return;
  // term.paste() kullanmıyoruz: MultiExec senkronu açıkken her yapıştırma tekrar tüm oturumlara yayılırdı
  const data = text.replace(/\r?\n/g, '\r');
  for (const id of ids) {
    const t = state.tabs.get(id);
    api.ssh.write(id, t.term.modes.bracketedPasteMode ? `\x1b[200~${data}\x1b[201~` : data);
  }
  toast(`${ids.length} oturuma yapıştırıldı`);
}

const mbHistory = storageGet('mbHistory', []);
let histPos = -1;

async function sendMulti(text) {
  const ids = targetIds();
  if (!ids.length) { toast('Seçili ve bağlı bir oturum yok', true); return; }
  for (const line of text.split('\n')) await api.ssh.broadcast(ids, line + '\r');
  toast(`${ids.length} oturuma gönderildi`);
}

function autoGrow(ta) { ta.style.height = 'auto'; ta.style.height = Math.min(ta.scrollHeight, 120) + 'px'; }

function initMultibar() {
  const ta = $('#mb-input');
  ta.addEventListener('keydown', async e => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      const v = ta.value;
      if (!v.trim()) { await api.ssh.broadcast(targetIds(), '\r'); return; }
      await sendMulti(v);
      if (mbHistory[0] !== v) mbHistory.unshift(v);
      mbHistory.length = Math.min(mbHistory.length, 100);
      storageSet('mbHistory', mbHistory);
      histPos = -1;
      ta.value = '';
      autoGrow(ta);
    } else if (e.key === 'ArrowUp' && !ta.value.includes('\n') && mbHistory.length) {
      e.preventDefault();
      histPos = Math.min(histPos + 1, mbHistory.length - 1);
      ta.value = mbHistory[histPos];
    } else if (e.key === 'ArrowDown' && !ta.value.includes('\n')) {
      e.preventDefault();
      histPos = Math.max(histPos - 1, -1);
      ta.value = histPos < 0 ? '' : mbHistory[histPos];
    } else if (e.key === 'c' && e.ctrlKey) {
      e.preventDefault();
      api.ssh.broadcast(targetIds(), '\x03');
    }
  });
  ta.addEventListener('input', () => autoGrow(ta));
  $('#mb-send').addEventListener('click', async () => {
    if (!ta.value.trim()) return;
    await sendMulti(ta.value);
    ta.value = ''; autoGrow(ta); ta.focus();
  });
  $('#mb-all').addEventListener('click', () => state.tabs.forEach(t => setTarget(t, true)));
  $('#mb-none').addEventListener('click', () => state.tabs.forEach(t => setTarget(t, false)));
  $('#mb-ctrlc').addEventListener('click', () => api.ssh.broadcast(targetIds(), '\x03'));
  $('#mb-paste').addEventListener('click', pasteAll);
}

// ---------------------------------------------------------------- ana sayfa
function openLocal() { openTab({ id: '', type: 'local', name: 'Yerel terminal', host: 'localhost' }); }

/** "kullanici@sunucu:port" → geçici oturum (kaydedilmeden bağlanır) */
async function quickConnect(text) {
  const m = String(text).trim().match(/^(?:ssh\s+)?(?:([^@\s]+)@)?([\w.-]+|\[[\da-f:]+\])(?::(\d+))?$/i);
  if (!m) { toast('Biçim: kullanici@sunucu:port', true); return; }
  const host = m[2].replace(/^\[|\]$/g, '');
  const s = { name: host, host, port: Number(m[3]) || 22, username: m[1] || '', authType: 'password', group: 'Hızlı bağlantılar' };
  try {
    const existing = state.sessions.find(x => x.host === s.host && Number(x.port) === s.port && (x.username || '') === s.username);
    if (existing) return openTab(existing);
    const id = await api.sessions.save(s);
    await window.loadSessions();
    openTab(state.sessions.find(x => x.id === id));
  } catch (e) { toast(e.message, true); }
}

function renderRecent() {
  const box = $('#recent');
  box.replaceChildren();
  const q = $('#home-search').value.trim().toLowerCase();
  let list;
  if (q) list = state.sessions.filter(s => `${s.name} ${s.host} ${s.username} ${s.group}`.toLowerCase().includes(q)).slice(0, 12);
  else list = storageGet('recent', []).map(r => state.sessions.find(s => s.id === r.id)).filter(Boolean);
  $('.recent-title').textContent = q ? 'Eşleşen oturumlar' : 'Son oturumlar';
  if (!list.length) box.append(el('div', { class: 'muted', style: 'grid-column: span 2', text: q ? "Eşleşme yok — Enter'a basarak doğrudan bağlanabilirsiniz" : 'Henüz oturum açılmadı' }));
  for (const s of list) {
    box.append(el('div', { class: 'rc', onclick: () => openTab(s), title: `${s.username || ''}@${s.host}` },
      el('span', { text: s.type === 'local' ? '💻' : s.type === 'serial' ? '🔌' : '🔐' }), el('span', { text: s.name }), el('span', { class: 'sub', text: s.type === 'serial' ? (s.serialPath || '').replace('/dev/', '') : s.host })));
  }
}

function initHome() {
  $('#home-tab').addEventListener('mousedown', showHome);
  $('#home-local').addEventListener('click', openLocal);
  $('#home-restore').addEventListener('click', () => {
    const ids = storageGet('lastOpen', []);
    const list = ids.map(id => state.sessions.find(s => s.id === id)).filter(Boolean);
    if (!list.length) return toast('Geri yüklenecek oturum yok');
    list.forEach(openTab);
  });
  const hs = $('#home-search');
  hs.addEventListener('input', renderRecent);
  hs.addEventListener('keydown', e => {
    if (e.key !== 'Enter') return;
    const q = hs.value.trim();
    if (!q) return;
    const match = state.sessions.filter(s => `${s.name} ${s.host}`.toLowerCase().includes(q.toLowerCase()));
    if (match.length === 1) openTab(match[0]); else quickConnect(q);
    hs.value = ''; renderRecent();
  });
}

function updateStatusBar() {
  const conn = [...state.tabs.values()].filter(t => t.status === 'connected').length;
  setStatus(state.tabs.size ? `${state.tabs.size} sekme · ${conn} bağlı` + (state.multi ? ' · MultiExec açık' : '') : 'Hazır');
}
