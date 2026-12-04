'use strict';

const { app, BrowserWindow, ipcMain, dialog, safeStorage, shell, Menu, clipboard, session } = require('electron');

// ---- Gizlilik: Chromium'un arka plan ağ trafiğini kapat ----
// (güncelleme kontrolü, bileşen indirme, alan adı ön çözümleme, çökme raporu, ölçüm vb.)
for (const sw of [
  'disable-background-networking', 'disable-component-update', 'disable-domain-reliability',
  'disable-breakpad', 'disable-sync', 'metrics-recording-only', 'no-pings', 'dns-prefetch-disable',
  'disable-client-side-phishing-detection', 'disable-default-apps', 'no-default-browser-check',
]) app.commandLine.appendSwitch(sw);
// Yazım denetimi sözlüğünü Google'dan indirmeyi engelle: oturum oluşur oluşmaz kapat
app.on('session-created', ses => {
  try { ses.setSpellCheckerEnabled(false); } catch (_) {}
  try { ses.setSpellCheckerDictionaryDownloadURL('http://127.0.0.1:9/'); } catch (_) {}
  try { if (process.platform !== 'darwin') ses.setSpellCheckerLanguages([]); } catch (_) {}
});
app.commandLine.appendSwitch('disable-features', 'NetworkPrediction,OptimizationHints,MediaRouter,DialMediaRouteProvider,AutofillServerCommunication,SafeBrowsing,Translate,SpellcheckService');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { SshManager, Transfer, describeTarget } = require('./src/ssh-manager');
const { Store } = require('./src/store');
const { TunnelManager } = require('./src/tunnels');
const { SERVER_TYPES, localIPv4s } = require('./src/servers');
const tools = require('./src/tools');
const { LocalShells, findPython } = require('./src/localshell');
const { SerialManager, listPorts, BAUD_RATES } = require('./src/serial');

let win = null;
let store, ssh, tunnels, local, serial;
const servers = {};      // kind -> server instance
const transfers = new Map(); // id -> Transfer
const jobs = new Map();      // araç işleri: id -> { cancelled, kill }

function enc(s) {
  if (safeStorage.isEncryptionAvailable()) return 'enc:' + safeStorage.encryptString(s).toString('base64');
  return 'plain:' + Buffer.from(s, 'utf8').toString('base64');
}
function dec(s) {
  if (s.startsWith('enc:')) return safeStorage.decryptString(Buffer.from(s.slice(4), 'base64'));
  if (s.startsWith('plain:')) return Buffer.from(s.slice(6), 'base64').toString('utf8');
  return s;
}

function send(channel, ...args) {
  if (win && !win.isDestroyed()) win.webContents.send(channel, ...args);
}

function buildMenu() {
  const isMac = process.platform === 'darwin';
  const m = action => () => send('menu', action);
  const template = [
    ...(isMac ? [{ role: 'appMenu' }] : []),
    {
      label: 'Terminal',
      submenu: [
        { label: 'Yeni oturum…', accelerator: 'CmdOrCtrl+N', click: m('new-session') },
        { label: 'Yerel terminal', accelerator: 'CmdOrCtrl+T', click: m('local-terminal') },
        { label: 'Sekmeyi kapat', accelerator: 'CmdOrCtrl+W', click: m('close-tab') },
        { type: 'separator' },
        isMac ? { role: 'close' } : { role: 'quit' },
      ],
    },
    { role: 'editMenu' },
    {
      label: 'Görünüm',
      submenu: [
        { label: 'MultiExec aç/kapat', accelerator: 'CmdOrCtrl+Shift+M', click: m('toggle-multiexec') },
        { label: 'Hepsine yapıştır', accelerator: 'CmdOrCtrl+Shift+V', click: m('paste-all') },
        { label: 'Yan paneli aç/kapat', accelerator: 'CmdOrCtrl+Shift+F', click: m('toggle-sidebar') },
        { type: 'separator' },
        { label: 'Yazıyı büyüt', accelerator: 'CmdOrCtrl+=', click: m('font-up') },
        { label: 'Yazıyı küçült', accelerator: 'CmdOrCtrl+-', click: m('font-down') },
        { type: 'separator' },
        { role: 'reload' }, { role: 'toggleDevTools' }, { role: 'togglefullscreen' },
      ],
    },
    {
      label: 'Araçlar',
      submenu: [
        { label: 'Sunucular…', click: m('servers') },
        { label: 'Tüneller…', click: m('tunnels') },
        { label: 'Port tarayıcı…', click: m('tool:portscan') },
        { label: 'Ağ tarayıcı…', click: m('tool:netscan') },
        { label: 'Ping / Traceroute…', click: m('tool:ping') },
        { label: 'SSH anahtar üretici…', click: m('tool:keygen') },
      ],
    },
    { role: 'windowMenu' },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

function createWindow() {
  win = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 960,
    minHeight: 560,
    title: 'MacTerm',
    backgroundColor: '#e9eef5',
    titleBarStyle: process.platform === 'darwin' ? 'hiddenInset' : 'default',
    trafficLightPosition: { x: 12, y: 9 },
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false, // macOS dışında sözlük indirmeye çalışabilir
    },
  });
  win.loadFile(path.join(__dirname, 'renderer', 'index.html'));
  // Arayüz hiçbir pencere/bağlantı açamaz
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', e => e.preventDefault());
}

function wrap(fn) {
  return async (...args) => {
    try { return { ok: true, value: await fn(...args) }; }
    catch (e) { return { ok: false, error: e && e.message ? e.message : String(e), code: e && e.code }; }
  };
}
const handle = (ch, fn) => ipcMain.handle(ch, wrap(fn));

function fullSession(id, overrides) {
  const s = store.getFull(id);
  if (!s) throw new Error('Oturum bulunamadı');
  if (overrides) {
    if (overrides.username) s.username = overrides.username;
    if (overrides.password) s.password = overrides.password;
  }
  return s;
}

/** Aktarımı kaydet, ilerlemeyi arayüze bildir, bitince sonucu döndür. */
async function runTransfer(tabId, name, dir, total, fn) {
  const id = crypto.randomUUID();
  const ctl = new Transfer();
  transfers.set(id, ctl);
  const info = { id, tabId, name, dir, done: 0, total, state: 'running' };
  let last = 0;
  let lastKey = null;
  let lastD = 0;
  const progress = (d, _t, key) => {
    if (key !== lastKey) { lastKey = key; lastD = 0; } // yeni dosyaya geçildi
    info.done += d - lastD;
    lastD = d;
    const now = Date.now();
    if (now - last > 150) { last = now; send('xfer:update', { ...info }); }
  };
  send('xfer:update', { ...info });
  try {
    const value = await fn(progress, ctl);
    info.state = 'done';
    info.done = info.total || info.done;
    send('xfer:update', { ...info });
    return { state: 'done', value };
  } catch (e) {
    info.state = e.code === 'CANCELLED' || ctl.cancelled ? 'cancelled' : 'error';
    info.error = e.message;
    send('xfer:update', { ...info });
    return { state: info.state, error: e.message };
  } finally {
    transfers.delete(id);
  }
}

function localSize(p) {
  const st = fs.statSync(p);
  if (!st.isDirectory()) return st.size;
  let n = 0;
  for (const name of fs.readdirSync(p)) { try { n += localSize(path.join(p, name)); } catch (_) {} }
  return n;
}

function registerIpc() {
  // ---- Oturumlar ----
  handle('sessions:list', () => store.listPublic());
  handle('sessions:save', (_e, s) => store.upsert(s));
  handle('sessions:delete', (_e, id) => store.remove(id));
  handle('sessions:forgetHost', (_e, host, port) => store.forgetHostKey(host, port));
  handle('dialog:pickKey', async () => {
    const r = await dialog.showOpenDialog(win, {
      title: 'Özel anahtar seç', defaultPath: path.join(app.getPath('home'), '.ssh'), properties: ['openFile', 'showHiddenFiles'],
    });
    return r.canceled ? null : r.filePaths[0];
  });
  handle('dialog:pickDir', async (_e, title, defaultPath) => {
    const r = await dialog.showOpenDialog(win, { title, defaultPath: defaultPath || app.getPath('home'), properties: ['openDirectory', 'createDirectory'] });
    return r.canceled ? null : r.filePaths[0];
  });
  handle('app:info', () => ({ python: !!findPython(), home: app.getPath('home'), version: app.getVersion(), ips: localIPv4s() }));
  handle('clipboard:read', () => clipboard.readText());
  handle('clipboard:write', (_e, text) => { clipboard.writeText(String(text)); return true; });

  // ---- SSH / yerel terminal (aynı kanallar) ----
  // Bağlanmadan önce: ~/.ssh/config sonrası gerçek hedef (kullanıcı adı oradan gelebilir)
  handle('ssh:resolve', (_e, sessionId) => describeTarget(fullSession(sessionId)));
  // Giriş sırasında sunucunun soruları (şifre, OTP, Duo…) terminalde sorulur
  const pendingPrompts = new Map();
  handle('ssh:prompt-answer', (_e, reqId, answers) => {
    const r = pendingPrompts.get(reqId);
    if (r) { pendingPrompts.delete(reqId); r(Array.isArray(answers) ? answers.map(String) : null); }
  });
  handle('ssh:connect', async (_e, tabId, sessionId, cols, rows, overrides) => {
    const s = fullSession(sessionId, overrides);
    const logLines = [];
    const gray = line => `\x1b[90m${line}\x1b[0m\r\n`;
    const log = line => {
      logLines.push(line);
      if (logLines.length > 60) logLines.shift();
      if (s.verbose) send('ssh:data', tabId, gray(line));
    };
    const prompt = req => new Promise(res => {
      const id = crypto.randomUUID();
      pendingPrompts.set(id, res);
      send('ssh:prompt', tabId, id, req);
    });
    try {
      const r = await ssh.connect(tabId, s, { cols, rows, prompt, log, verbose: s.verbose });
      store.setLastAuth(sessionId, r.authMethod);
      return r;
    } catch (e) {
      // Hata anında bağlantı günlüğünün son satırlarını göster (ssh -v gibi)
      if (!s.verbose && logLines.length && e.stage !== 'cancel') {
        send('ssh:data', tabId, gray('── bağlantı günlüğü ──') + logLines.slice(-12).map(gray).join(''));
      }
      throw e;
    }
  });
  handle('local:start', (_e, tabId, cols, rows) => local.start(tabId, { cols, rows }));
  handle('serial:list', async () => ({ ports: await listPorts(), baudRates: BAUD_RATES }));
  handle('serial:open', (_e, tabId, sessionId) => serial.open(tabId, fullSession(sessionId)));
  handle('serial:break', (_e, tabId) => serial.sendBreak(tabId));
  // Yazma/kapama: sekmenin türüne göre doğru katmana yönlendir
  const writeAny = (tabId, data) => (serial.has(tabId) ? serial.write(tabId, data) : local.has(tabId) ? local.write(tabId, data) : ssh.write(tabId, data));
  ipcMain.on('ssh:write', (_e, tabId, data) => writeAny(tabId, data));
  ipcMain.on('ssh:resize', (_e, tabId, cols, rows) => (local.has(tabId) ? local.resize(tabId, cols, rows) : ssh.resize(tabId, cols, rows)));
  ipcMain.on('ssh:disconnect', (_e, tabId) => (serial.has(tabId) ? serial.close(tabId) : local.has(tabId) ? local.kill(tabId) : ssh.disconnect(tabId)));
  handle('ssh:broadcast', (_e, tabIds, data) => {
    let n = ssh.broadcast(tabIds.filter(id => !local.has(id) && !serial.has(id)), data);
    for (const id of tabIds) if (local.has(id) || serial.has(id)) { writeAny(id, data); n++; }
    return n;
  });

  // ---- SFTP ----
  handle('sftp:home', (_e, tabId, p) => ssh.realpath(tabId, p || '.'));
  handle('sftp:list', (_e, tabId, dir) => ssh.list(tabId, dir));
  handle('sftp:mkdir', (_e, tabId, p) => ssh.mkdir(tabId, p));
  handle('sftp:rename', (_e, tabId, from, to) => ssh.rename(tabId, from, to));
  handle('sftp:remove', (_e, tabId, p, isDir) => ssh.remove(tabId, p, isDir));
  handle('sftp:chmod', (_e, tabId, p, mode) => ssh.chmod(tabId, p, parseInt(mode, 8)));
  handle('sftp:readText', async (_e, tabId, p) => (await ssh.readFile(tabId, p)).toString('utf8'));
  handle('sftp:writeText', (_e, tabId, p, text) => ssh.writeFile(tabId, p, Buffer.from(text, 'utf8')));
  handle('xfer:cancel', (_e, id) => { const t = transfers.get(id); if (t) t.cancel(); return !!t; });

  handle('sftp:download', async (_e, tabId, items) => {
    // items: [{ path, name, isDir, size }]
    if (!items || !items.length) return null;
    if (items.length === 1 && !items[0].isDir) {
      const it = items[0];
      const r = await dialog.showSaveDialog(win, { defaultPath: path.join(app.getPath('downloads'), it.name) });
      if (r.canceled) return null;
      const res = await runTransfer(tabId, it.name, 'down', it.size || 0, (p, ctl) => ssh.download(tabId, it.path, r.filePath, p, ctl));
      if (res.state === 'done') shell.showItemInFolder(r.filePath);
      return res;
    }
    const r = await dialog.showOpenDialog(win, {
      title: 'İndirilecek klasörü seç', defaultPath: app.getPath('downloads'), properties: ['openDirectory', 'createDirectory'],
    });
    if (r.canceled) return null;
    const target = r.filePaths[0];
    const label = items.length === 1 ? items[0].name : `${items.length} öğe`;
    const total = items.reduce((n, it) => n + (it.isDir ? 0 : (it.size || 0)), 0);
    const res = await runTransfer(tabId, label, 'down', items.some(i => i.isDir) ? 0 : total, async (p, ctl) => {
      for (const it of items) {
        if (it.isDir) await ssh.downloadDir(tabId, it.path, target, p, ctl);
        else await ssh.download(tabId, it.path, path.join(target, it.name), p, ctl);
      }
    });
    if (res.state === 'done') shell.openPath(target);
    return res;
  });

  handle('sftp:upload', async (_e, tabId, remoteDir, localPaths) => {
    let paths = localPaths;
    if (!paths || !paths.length) {
      const r = await dialog.showOpenDialog(win, { title: 'Yüklenecek dosya/klasörleri seç', properties: ['openFile', 'openDirectory', 'multiSelections'] });
      if (r.canceled) return null;
      paths = r.filePaths;
    }
    const base = remoteDir.replace(/\/$/, '');
    const label = paths.length === 1 ? path.basename(paths[0]) : `${paths.length} öğe`;
    let total = 0;
    try { total = paths.reduce((n, p) => n + localSize(p), 0); } catch (_) {}
    return runTransfer(tabId, label, 'up', total, async (p, ctl) => {
      for (const lp of paths) {
        const st = fs.statSync(lp);
        if (st.isDirectory()) await ssh.uploadDir(tabId, lp, base || '/', p, ctl);
        else await ssh.upload(tabId, lp, (base || '') + '/' + path.basename(lp), p, ctl);
      }
      return paths.length;
    });
  });

  // ---- Tüneller ----
  handle('tunnels:list', () => store.listTunnels().map(t => ({ ...t, status: tunnels.status(t.id) })));
  handle('tunnels:save', (_e, t) => store.saveTunnel(t));
  handle('tunnels:delete', (_e, id) => { tunnels.stop(id); store.removeTunnel(id); });
  handle('tunnels:start', async (_e, id, overrides) => {
    const t = store.listTunnels().find(x => x.id === id);
    if (!t) throw new Error('Tünel bulunamadı');
    await tunnels.start(t, fullSession(t.sessionId, overrides));
  });
  handle('tunnels:stop', (_e, id) => tunnels.stop(id));

  // ---- Gömülü sunucular ----
  const defaults = {
    ftp: { port: 2121, root: app.getPath('home'), anonymous: false, user: 'ftp', password: '', readOnly: false, pasvMin: 50000, pasvMax: 50100 },
    tftp: { port: 69, root: app.getPath('home'), readOnly: false },
    http: { port: 8080, root: app.getPath('home') },
  };
  handle('servers:list', () => Object.keys(SERVER_TYPES).map(kind => ({
    kind, running: !!(servers[kind] && servers[kind].running), config: { ...defaults[kind], ...store.getServerConfig(kind) },
  })));
  handle('servers:start', async (_e, kind, cfg) => {
    if (!SERVER_TYPES[kind]) throw new Error('Bilinmeyen sunucu');
    if (servers[kind] && servers[kind].running) servers[kind].stop();
    store.setServerConfig(kind, cfg);
    const srv = new SERVER_TYPES[kind]({ ...defaults[kind], ...cfg });
    srv.on('log', msg => send('server:log', kind, msg));
    try { await srv.start(); }
    catch (e) {
      const hint = e.code === 'EACCES' ? ' (1024 altı portlar yönetici izni isteyebilir, başka port deneyin)'
        : e.code === 'EADDRINUSE' ? ' (port kullanımda)' : '';
      throw new Error(e.message + hint);
    }
    servers[kind] = srv;
    send('server:status', kind, true);
  });
  handle('servers:stop', (_e, kind) => { if (servers[kind]) servers[kind].stop(); send('server:status', kind, false); });

  // ---- Araçlar ----
  const job = (jobId, fn) => {
    const ctl = { cancelled: false, kill: null };
    jobs.set(jobId, ctl);
    const emit = (type, payload) => send('tool:event', jobId, type, payload);
    return Promise.resolve().then(() => fn(ctl, emit)).finally(() => jobs.delete(jobId));
  };
  handle('tool:cancel', (_e, jobId) => { const j = jobs.get(jobId); if (j) { j.cancelled = true; if (j.kill) j.kill(); } });
  handle('tool:portscan', (_e, jobId, host, ports, timeout) => job(jobId, (ctl, emit) => tools.portScan(host, ports, {
    timeout: Number(timeout) || 1200, ctl, onResult: r => emit('result', r), onProgress: (d, t) => emit('progress', { done: d, total: t }),
  })));
  handle('tool:netscan', (_e, jobId, range, resolveNames) => job(jobId, (ctl, emit) => tools.netScan(range, {
    ctl, resolveNames: !!resolveNames, onResult: r => emit('result', r), onProgress: (d, t) => emit('progress', { done: d, total: t }),
  })));
  handle('tool:ping', (_e, jobId, host, count) => job(jobId, (ctl, emit) => tools.ping(host, count, { ctl, onData: d => emit('output', d) })));
  handle('tool:traceroute', (_e, jobId, host) => job(jobId, (ctl, emit) => tools.traceroute(host, { ctl, onData: d => emit('output', d) })));
  handle('tool:keygen', async (_e, opts) => {
    let savePath = '';
    if (opts.save) {
      const r = await dialog.showSaveDialog(win, {
        title: 'Özel anahtarı kaydet', defaultPath: path.join(app.getPath('home'), '.ssh', `id_${opts.type || 'ed25519'}_macterm`),
        showsTagField: false,
      });
      if (r.canceled) return null;
      savePath = r.filePath;
      fs.mkdirSync(path.dirname(savePath), { recursive: true });
    }
    return tools.generateKey({ ...opts, savePath });
  });
}

app.whenReady().then(() => {
  // Arayüzün (renderer) yaptığı her istek: yalnızca uygulamanın kendi yerel dosyalarına izin ver.
  // SSH/SFTP/sunucu trafiği ana süreçte Node ile yapılır ve buradan geçmez.
  session.defaultSession.webRequest.onBeforeRequest((details, cb) => {
    const ok = /^(file|devtools|chrome-extension|data|blob):/i.test(details.url);
    if (!ok) console.warn('Engellenen istek:', details.url);
    cb({ cancel: !ok });
  });
  session.defaultSession.setPermissionRequestHandler((_wc, perm, cb) => cb(['clipboard-read', 'clipboard-sanitized-write'].includes(perm)));
  store = new Store(app.getPath('userData'), { encrypt: enc, decrypt: dec });
  const checkHostKey = (h, p, fp) => store.checkHostKey(h, p, fp);
  ssh = new SshManager({ checkHostKey });
  tunnels = new TunnelManager({ checkHostKey });
  local = new LocalShells();
  serial = new SerialManager();
  for (const em of [ssh, local, serial]) {
    em.on('data', (tabId, data) => send('ssh:data', tabId, data));
    em.on('close', tabId => send('ssh:close', tabId));
  }
  tunnels.on('status', (id, st) => send('tunnel:status', id, st));
  tunnels.on('log', (id, msg) => send('tunnel:log', id, msg));
  registerIpc();
  buildMenu();
  createWindow();
  app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) createWindow(); });
});

function shutdown() {
  ssh && ssh.disconnectAll();
  local && local.killAll();
  serial && serial.closeAll();
  tunnels && tunnels.stopAll();
  for (const s of Object.values(servers)) { try { s.stop(); } catch (_) {} }
}
app.on('window-all-closed', () => { shutdown(); app.quit(); });
app.on('before-quit', shutdown);
