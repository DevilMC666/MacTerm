// Oturum listesi ve bilinen host anahtarları için basit JSON deposu.
// Şifreler, verilen encrypt/decrypt fonksiyonlarıyla (Electron'da macOS Keychain tabanlı safeStorage) şifrelenir.
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const SECRET_FIELDS = ['password', 'passphrase'];

class Store {
  constructor(dir, { encrypt = s => s, decrypt = s => s } = {}) {
    this.file = path.join(dir, 'sessions.json');
    this.encrypt = encrypt;
    this.decrypt = decrypt;
    fs.mkdirSync(dir, { recursive: true });
    this.data = { sessions: [], knownHosts: {}, tunnels: [], servers: {} };
    try {
      const raw = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      this.data.sessions = Array.isArray(raw.sessions) ? raw.sessions : [];
      this.data.knownHosts = raw.knownHosts || {};
      this.data.tunnels = Array.isArray(raw.tunnels) ? raw.tunnels : [];
      this.data.servers = raw.servers || {};
    } catch (_) { /* ilk çalıştırma */ }
  }

  _save() {
    const tmp = this.file + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(this.data, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, this.file);
  }

  /** Arayüze gönderilecek liste: şifreler yok, sadece "kayıtlı mı" bilgisi var. */
  listPublic() {
    return this.data.sessions.map(s => {
      const out = { ...s };
      for (const f of SECRET_FIELDS) { out['has_' + f] = !!s[f]; delete out[f]; }
      return out;
    });
  }

  /** Bağlantı için şifreleri çözülmüş tam oturum. */
  getFull(id) {
    const s = this.data.sessions.find(x => x.id === id);
    if (!s) return null;
    const out = { ...s };
    for (const f of SECRET_FIELDS) {
      if (s[f]) { try { out[f] = this.decrypt(s[f]); } catch (_) { out[f] = ''; } }
    }
    return out;
  }

  /**
   * Kaydet/güncelle. Gizli alanlar boş bırakılırsa eski değer korunur;
   * "clear_password" gibi bir bayrak gelirse silinir.
   */
  upsert(input) {
    const id = input.id || crypto.randomUUID();
    const prev = this.data.sessions.find(x => x.id === id) || {};
    const s = {
      id,
      type: ['local', 'serial'].includes(input.type) ? input.type : 'ssh',
      name: String(input.name || input.host || (input.type === 'local' ? 'Yerel terminal' : input.type === 'serial' ? String(input.serialPath || 'Seri port').replace('/dev/', '') : 'Yeni oturum')).trim(),
      group: String(input.group || '').trim(),
      host: String(input.host || '').trim(),
      port: Number(input.port) || 22,
      username: String(input.username || '').trim(),
      authType: ['password', 'key', 'agent'].includes(input.authType) ? input.authType : 'password',
      keyPath: String(input.keyPath || '').trim(),
      ciphers: String(input.ciphers || '').trim(),
      kex: String(input.kex || '').trim(),
      startDir: String(input.startDir || '').trim(),
      // OpenSSH benzeri davranış
      useSshConfig: input.useSshConfig !== false && input.useSshConfig !== 'false',
      tryKeys: input.tryKeys !== false && input.tryKeys !== 'false',
      connectTimeout: Math.min(Math.max(Number(input.connectTimeout) || 20, 3), 300),
      verbose: input.verbose === true || input.verbose === 'on' || input.verbose === 'true',
      lastAuth: prev.lastAuth || '', // bağlantı ayarları değişse de korunur
      noSavePrompt: input.noSavePrompt === true || input.noSavePrompt === 'true' || (input.noSavePrompt === undefined && !!prev.noSavePrompt),
      color: String(input.color || '').trim(),
      highlight: ['', 'auto', 'linux', 'cisco', 'generic', 'off'].includes(input.highlight) ? input.highlight : '',
      // Seri port ayarları
      serialPath: String(input.serialPath || '').trim(),
      baudRate: Number(input.baudRate) || 9600,
      dataBits: [5, 6, 7, 8].includes(Number(input.dataBits)) ? Number(input.dataBits) : 8,
      stopBits: [1, 1.5, 2].includes(Number(input.stopBits)) ? Number(input.stopBits) : 1,
      parity: ['none', 'even', 'odd', 'mark', 'space'].includes(input.parity) ? input.parity : 'none',
      flowControl: ['none', 'rtscts', 'xonxoff'].includes(input.flowControl) ? input.flowControl : 'none',
      newline: ['cr', 'crlf', 'lf'].includes(input.newline) ? input.newline : 'cr',
      localEcho: input.localEcho === true || input.localEcho === 'on' || input.localEcho === 'true',
    };
    for (const f of SECRET_FIELDS) {
      if (input['clear_' + f]) continue;
      if (input[f]) s[f] = this.encrypt(String(input[f]));
      else if (prev[f]) s[f] = prev[f];
    }
    const i = this.data.sessions.findIndex(x => x.id === id);
    if (i >= 0) this.data.sessions[i] = s; else this.data.sessions.push(s);
    this._save();
    return id;
  }

  /** Son başarılı giriş yöntemi (gizli bilgi değil: 'password', 'agent', 'publickey:/yol') */
  setLastAuth(id, method) {
    const s = this.data.sessions.find(x => x.id === id);
    if (!s || !method || s.lastAuth === method) return;
    s.lastAuth = method;
    this._save();
  }

  remove(id) {
    this.data.sessions = this.data.sessions.filter(x => x.id !== id);
    this._save();
  }

  // ---- Tüneller ----
  listTunnels() { return this.data.tunnels; }
  saveTunnel(t) {
    const id = t.id || crypto.randomUUID();
    const clean = {
      id, name: String(t.name || '').trim(), sessionId: String(t.sessionId || ''),
      bindAddress: String(t.bindAddress || '127.0.0.1').trim(), localPort: Number(t.localPort) || 0,
      remoteHost: String(t.remoteHost || '').trim(), remotePort: Number(t.remotePort) || 0,
    };
    if (!clean.localPort || !clean.remoteHost || !clean.remotePort || !clean.sessionId) throw new Error('Tünel bilgileri eksik');
    const i = this.data.tunnels.findIndex(x => x.id === id);
    if (i >= 0) this.data.tunnels[i] = clean; else this.data.tunnels.push(clean);
    this._save();
    return id;
  }
  removeTunnel(id) { this.data.tunnels = this.data.tunnels.filter(t => t.id !== id); this._save(); }

  // ---- Gömülü sunucu ayarları (FTP parolası şifreli) ----
  getServerConfig(kind) {
    const c = { ...(this.data.servers[kind] || {}) };
    if (c.password) { try { c.password = this.decrypt(c.password); } catch (_) { c.password = ''; } }
    return c;
  }
  setServerConfig(kind, cfg) {
    const c = { ...cfg };
    if (c.password) c.password = this.encrypt(String(c.password));
    this.data.servers[kind] = c;
    this._save();
  }

  // ---- Host anahtarları (TOFU: ilk bağlantıda kaydet, sonra değişirse uyar) ----
  checkHostKey(host, port, fp) {
    const k = `${host}:${port}`;
    const known = this.data.knownHosts[k];
    if (!known) { this.data.knownHosts[k] = fp; this._save(); return 'new'; }
    return known === fp ? 'ok' : 'mismatch';
  }

  forgetHostKey(host, port) {
    delete this.data.knownHosts[`${host}:${Number(port) || 22}`];
    this._save();
  }
}

module.exports = { Store };
