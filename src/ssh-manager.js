// SSH + SFTP bağlantı katmanı. Electron'a bağımlı değildir, Node ile tek başına test edilebilir.
'use strict';

const { Client } = require('ssh2');
const { EventEmitter } = require('events');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const SUPPORTED = require('ssh2/lib/protocol/constants.js');

// Mümkün olduğunca geniş bir liste: eski switch/appliance cihazlarıyla da anlaşabilmek için
// CBC ve eski KEX'leri de sona ekliyoruz (sunucu destekliyorsa modern olanlar önce seçilir).
const DEFAULT_ALGORITHMS = {
  // chacha20-poly1305 bilinçli olarak yok: Electron'da desteklenmiyor; Node'daki yazılımsal sürümü de
  // iç içe bağlantılarda (ProxyJump) bozuluyor. Kullanıcı isterse oturum ayarından açıkça ekleyebilir.
  cipher: [
    'aes256-gcm@openssh.com', 'aes128-gcm@openssh.com',
    'aes256-ctr', 'aes192-ctr', 'aes128-ctr',
    'aes256-cbc', 'aes192-cbc', 'aes128-cbc', '3des-cbc',
  ],
  kex: [
    'curve25519-sha256', 'curve25519-sha256@libssh.org',
    'ecdh-sha2-nistp256', 'ecdh-sha2-nistp384', 'ecdh-sha2-nistp521',
    'diffie-hellman-group-exchange-sha256',
    'diffie-hellman-group14-sha256', 'diffie-hellman-group16-sha512', 'diffie-hellman-group18-sha512',
    'diffie-hellman-group14-sha1', 'diffie-hellman-group-exchange-sha1', 'diffie-hellman-group1-sha1',
  ],
  serverHostKey: [
    'ssh-ed25519', 'ecdsa-sha2-nistp256', 'ecdsa-sha2-nistp384', 'ecdsa-sha2-nistp521',
    'rsa-sha2-512', 'rsa-sha2-256', 'ssh-rsa',
  ],
  hmac: [
    'hmac-sha2-256-etm@openssh.com', 'hmac-sha2-512-etm@openssh.com',
    'hmac-sha2-256', 'hmac-sha2-512', 'hmac-sha1',
  ],
};

function parseList(str) {
  if (!str) return null;
  const list = String(str).split(/[\s,]+/).map(s => s.trim()).filter(Boolean);
  return list.length ? list : null;
}

// Kullanıcının yazdığı listeden ssh2'nin desteklemediği adları ayıkla (yoksa bağlantı hiç başlamaz)
function userList(str, supported) {
  const list = (parseList(str) || []).filter(a => supported.includes(a));
  return list.length ? list : null;
}

// Electron, OpenSSL yerine BoringSSL kullanır; bazı algoritmalar (örn. chacha20-poly1305)
// orada yoktur. Bu yüzden varsayılanları çalışma anında desteklenenlerle süzüyoruz.
const only = (list, supported) => list.filter(a => supported.includes(a));

function buildAlgorithms(session) {
  return {
    cipher: userList(session.ciphers, SUPPORTED.SUPPORTED_CIPHER) || only(DEFAULT_ALGORITHMS.cipher, SUPPORTED.SUPPORTED_CIPHER),
    kex: userList(session.kex, SUPPORTED.SUPPORTED_KEX) || only(DEFAULT_ALGORITHMS.kex, SUPPORTED.SUPPORTED_KEX),
    serverHostKey: only(DEFAULT_ALGORITHMS.serverHostKey, SUPPORTED.SUPPORTED_SERVER_HOST_KEY),
    hmac: only(DEFAULT_ALGORITHMS.hmac, SUPPORTED.SUPPORTED_MAC),
  };
}

function fingerprint(keyBuf) {
  return 'SHA256:' + crypto.createHash('sha256').update(keyBuf).digest('base64').replace(/=+$/, '');
}

const expandHome = p => String(p || '').replace(/^~(?=\/|$)/, os.homedir());
const net = require('net');
const { spawn } = require('child_process');
const { Duplex } = require('stream');
const sshConfig = require('./sshconfig');
const { utils: { parseKey } } = require('ssh2');

const PRIVATE_NET = /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|169\.254\.|127\.|fd|fe80:)|\.local$/i;

/** Oturumu ~/.ssh/config ile birleştirir: gerçek host, port, kullanıcı, anahtarlar, proxy */
function effectiveTarget(session) {
  const useCfg = session.useSshConfig !== false;
  let c = { hostname: session.host, identityFiles: [], matched: false };
  if (useCfg) { try { c = sshConfig.resolve(session.host); } catch (_) {} }
  const sessPort = Number(session.port) || 22;
  return {
    alias: session.host,
    host: c.hostname || session.host,
    port: sessPort !== 22 ? sessPort : (c.port || 22),
    user: session.username || c.user || '',
    identityFiles: c.identityFiles || [],
    identitiesOnly: !!c.identitiesOnly,
    proxyJump: session.noProxy ? undefined : (session.proxyJump || c.proxyJump),
    proxyCommand: session.noProxy ? undefined : c.proxyCommand,
    connectTimeout: Number(session.connectTimeout) || c.connectTimeout || 20,
    fromConfig: !!c.matched,
    expand: c.expand,
  };
}

/** Bağlantıdan önce arayüze gösterilecek özet */
function describeTarget(session) {
  const t = effectiveTarget(session);
  return { host: t.host, port: t.port, user: t.user, fromConfig: t.fromConfig, proxyJump: t.proxyJump || '', proxyCommand: t.proxyCommand || '' };
}

function stageError(msg, stage) { const e = new Error(msg); e.stage = stage; return e; }

/** Düz TCP bağlantısı (zaman aşımlı, açıklayıcı hatalar) */
function tcpConnect(host, port, timeoutS, log) {
  return new Promise((resolve, reject) => {
    log(`TCP bağlantısı: ${host}:${port} …`);
    const sock = net.connect({ host, port });
    const t = setTimeout(() => {
      sock.destroy();
      const hint = PRIVATE_NET.test(host)
        ? ' İç ağ adresi: macOS 15+ kullanıyorsanız Sistem Ayarları → Gizlilik ve Güvenlik → Yerel Ağ altında MacTerm\'e izin verin. VPN/güvenlik duvarını da kontrol edin.'
        : ' Ağ erişimini, VPN\'i ve güvenlik duvarını kontrol edin.';
      reject(stageError(`${host}:${port} adresine ${timeoutS} saniyede TCP bağlantısı kurulamadı.` + hint, 'tcp'));
    }, timeoutS * 1000);
    sock.setNoDelay(true);
    sock.once('connect', () => { clearTimeout(t); log(`TCP bağlantısı kuruldu (${sock.remoteAddress}:${sock.remotePort})`); resolve(sock); });
    sock.once('error', e => {
      clearTimeout(t);
      const map = {
        ENOTFOUND: `"${host}" adı çözülemedi (DNS). Adı/VPN'i kontrol edin.`,
        EAI_AGAIN: `"${host}" adı çözülemedi (DNS geçici hatası).`,
        ECONNREFUSED: `${host}:${port} bağlantıyı reddetti — bu portta SSH dinlemiyor olabilir.`,
        EHOSTUNREACH: `${host} adresine ulaşılamıyor (EHOSTUNREACH).` + (PRIVATE_NET.test(host) ? ' macOS 15+: Sistem Ayarları → Gizlilik ve Güvenlik → Yerel Ağ altında MacTerm\'e izin verin.' : ''),
        ENETUNREACH: `Ağa ulaşılamıyor (ENETUNREACH). VPN bağlı mı?`,
        ETIMEDOUT: `${host}:${port} zaman aşımı (ETIMEDOUT).`,
      };
      reject(stageError(map[e.code] || e.message, 'tcp'));
    });
  });
}

/** ProxyCommand: komutun stdin/stdout'unu soket gibi kullan */
function proxyCommandSocket(cmd, log) {
  log(`ProxyCommand: ${cmd}`);
  const child = spawn('/bin/sh', ['-c', cmd], { stdio: ['pipe', 'pipe', 'pipe'] });
  const d = new Duplex({
    write(chunk, _enc, cb) { if (child.stdin.writable) child.stdin.write(chunk, cb); else cb(); },
    final(cb) { try { child.stdin.end(); } catch (_) {} cb(); },
    read() {},
    destroy(err, cb) { try { child.kill(); } catch (_) {} cb(err); },
  });
  child.stdout.on('data', c => d.push(c));
  child.stdout.on('end', () => d.push(null));
  child.stderr.on('data', c => log('ProxyCommand: ' + c.toString().trim()));
  child.on('error', e => d.destroy(stageError('ProxyCommand çalıştırılamadı: ' + e.message, 'tcp')));
  child.on('exit', code => { if (code) log(`ProxyCommand çıktı (kod ${code})`); });
  return d;
}

/** Giriş yönteminin kalıcı etiketi (son başarılı yöntemi hatırlamak için) */
function methodLabel(m) {
  if (m.type === 'publickey') return 'publickey:' + m.file;
  return m.type; // agent | keyboard-interactive | password
}
const METHOD_TR = { agent: 'SSH agent', 'keyboard-interactive': 'şifre (keyboard-interactive)', password: 'şifre' };
const methodText = l => (l && l.startsWith('publickey:') ? 'anahtar ' + path.basename(l.slice(10)) : METHOD_TR[l] || l || '?');

const looksLikePassword = p => /pass(word|phrase)?|şifre|parola/i.test(p) && !/one[- ]?time|otp|verif|token|code|duo|passcode|pin\b/i.test(p);

/**
 * Tam SSH bağlantısı kurar. OpenSSH'ye benzer sıra ve aşamalı zaman aşımları.
 * opts: { checkHostKey, prompt(req) → Promise<string[]|null>, log(line), sock? }
 * Döner: { client, state, cleanup() }
 */
function establish(session, opts = {}) {
  const log = opts.log || (() => {});
  const checkHostKey = opts.checkHostKey || (() => 'ok');
  const t = effectiveTarget(session);
  const extras = []; // atlama bağlantıları / proxy süreçleri
  const cleanup = () => { for (const x of extras.reverse()) { try { x(); } catch (_) {} } };

  const t0 = Date.now();
  const timing = {};
  return (async () => {
    if (!t.user) throw stageError('Kullanıcı adı belirtilmedi', 'auth');
    if (t.fromConfig) log(`~/.ssh/config: ${t.alias} → ${t.user}@${t.host}:${t.port}${t.proxyJump ? ' (ProxyJump ' + t.proxyJump + ')' : ''}${t.proxyCommand ? ' (ProxyCommand)' : ''}`);

    // ---- 1) Taşıma: ProxyCommand / ProxyJump / doğrudan TCP
    let sock = opts.sock;
    if (!sock && t.proxyCommand) {
      const cmd = (t.expand ? t.expand(t.proxyCommand, t.user) : t.proxyCommand).replace(/%h/g, t.host).replace(/%p/g, String(t.port));
      sock = proxyCommandSocket(cmd, log);
      extras.push(() => sock.destroy());
    } else if (!sock && t.proxyJump) {
      let prevClient = null;
      const hops = sshConfig.parseJumps(t.proxyJump);
      for (let i = 0; i < hops.length; i++) {
        const h = hops[i];
        const hopSession = { host: h.host, port: h.port || 22, username: h.user || '', useSshConfig: session.useSshConfig, tryKeys: true, authType: 'password', connectTimeout: t.connectTimeout, password: '' };
        log(`Atlama sunucusu ${i + 1}/${hops.length}: ${h.host}`);
        const hopSock = prevClient ? await forwardOut(prevClient, effectiveTarget(hopSession), log) : undefined;
        const r = await establish({ ...hopSession, noProxy: true }, { ...opts, sock: hopSock, log: l => log('  [atlama] ' + l) });
        extras.push(r.cleanup, () => r.client.end());
        prevClient = r.client;
      }
      sock = await forwardOut(prevClient, t, log);
    } else if (!sock) {
      sock = await tcpConnect(t.host, t.port, t.connectTimeout, log);
    }

    timing.tcp = Date.now() - t0;
    // ---- 2) SSH
    const client = new Client();
    const state = { timing };
    let stage = 'banner';
    let stageTimer = null;
    let promptOpen = false;
    const setStageTimer = (sec, msg) => {
      clearTimeout(stageTimer);
      stageTimer = setTimeout(() => { if (!promptOpen) client.emit('error', stageError(msg, stage)); }, sec * 1000);
    };

    // Giriş yöntemleri kuyruğu
    const authType = session.authType || 'password';
    const tryKeys = session.tryKeys !== false;
    const keyMethods = [];
    const triedKeys = new Set();
    const addKeyFile = (file, explicit) => {
      const p = expandHome(file);
      if (triedKeys.has(p)) return;
      triedKeys.add(p);
      let data;
      try { data = fs.readFileSync(p); } catch (_) { if (explicit) log(`Anahtar okunamadı: ${p}`); return; }
      keyMethods.push({ type: 'publickey', file: p, data, explicit });
    };
    if (authType === 'key' && session.keyPath) addKeyFile(session.keyPath, true);
    if ((authType === 'agent' || tryKeys) && process.env.SSH_AUTH_SOCK && !(t.identitiesOnly && t.identityFiles.length)) {
      keyMethods.push({ type: 'agent', username: t.user, agent: process.env.SSH_AUTH_SOCK });
    }
    if (tryKeys || authType === 'key') {
      for (const f of t.identityFiles) addKeyFile(f, true);
      if (!t.identitiesOnly) for (const n of ['id_ed25519', 'id_ecdsa', 'id_rsa']) addKeyFile(path.join(os.homedir(), '.ssh', n), false);
    }
    const pwMethods = authType !== 'agent' || session.password ? [{ type: 'password' }, { type: 'keyboard-interactive' }] : [];
    // Şifresi kayıtlı oturumda önce şifre (hızlı; çok sayıda anahtar sunucunun deneme sınırını doldurmasın),
    // aksi halde Terminal'deki ssh gibi önce anahtarlar
    let ordered = authType === 'password' && session.password ? [...pwMethods, ...keyMethods] : [...keyMethods, ...pwMethods];
    // Bu oturumda en son işe yarayan yöntem en öne
    const last = session.lastAuth || '';
    const pwFirst = authType === 'password' && session.password;
    const li = last && !(pwFirst && !last.startsWith('publickey:') && last !== 'agent') ? ordered.findIndex(m => methodLabel(m) === last) : -1;
    if (li > 0 && !pwFirst) ordered.unshift(ordered.splice(li, 1)[0]);
    // 'none' denemesi yok: doğrudan ilk yöntem gönderilir (1 gidiş-dönüş kazanç). Sunucu kabul etmezse
    // ret yanıtında izin verdiği yöntemlerin listesi zaten gelir.
    const methods = [...ordered];
    let lastTried = '';

    let savedPw = session.password || '';
    let pwAttempts = 0;
    const MAX_PW = 3;
    const ask = async req => {
      if (!opts.prompt) return null;
      promptOpen = true;
      clearTimeout(stageTimer);
      try { return await opts.prompt(req); }
      finally { promptOpen = false; if (stage !== 'done') setStageTimer(120, 'Sunucu kimlik doğrulama yanıtı vermedi'); }
    };

    const authHandler = (methodsLeft, partial, next) => {
      (async () => {
        while (methods.length) {
          const m = methods.shift();
          const srvName = m.type === 'agent' ? 'publickey' : m.type;
          if (m.type !== 'none' && methodsLeft && !methodsLeft.includes(srvName)) continue;
          lastTried = methodLabel(m);
          if (m.type === 'agent') { log('SSH agent anahtarları deneniyor'); return next(m); }
          if (m.type === 'publickey') {
            let key = parseKey(m.data);
            let passphrase;
            if (key instanceof Error && /encrypted|passphrase/i.test(key.message)) {
              if (!m.explicit) continue; // parolalı varsayılan anahtarlar için soru sorma
              passphrase = session.passphrase;
              if (!passphrase) {
                const a = await ask({ kind: 'passphrase', prompts: [{ prompt: `"${m.file}" anahtar parolası: `, echo: false }] });
                if (!a) continue;
                passphrase = a[0];
              }
              key = parseKey(m.data, passphrase);
            }
            if (key instanceof Error) { log(`Anahtar kullanılamadı (${path.basename(m.file)}): ${key.message}`); continue; }
            log(`Anahtar deneniyor: ${m.file}`);
            return next({ type: 'publickey', username: t.user, key: m.data, passphrase });
          }
          if (m.type === 'keyboard-interactive') {
            let usedSaved = m.usedSaved || false;
            const run = (m.run || 0) + 1;
            log('keyboard-interactive deneniyor');
            return next({
              type: 'keyboard-interactive', username: t.user,
              prompt: async (name, instructions, _lang, prompts, finish) => {
                // Şifreye benzeyen tek soru ve kayıtlı şifre varsa bir kez otomatik yanıtla; diğer her şeyi (OTP, Duo…) kullanıcıya sor
                if (savedPw && !usedSaved && prompts.length === 1 && looksLikePassword(prompts[0].prompt)) {
                  usedSaved = true;
                  pwAttempts++;
                  return finish([savedPw]);
                }
                const a = await ask({ kind: prompts.length === 1 && looksLikePassword(prompts[0].prompt) ? 'password' : 'kbd', name, instructions, prompts: prompts.map(p => ({ prompt: p.prompt, echo: !!p.echo })) });
                if (!a) { client.end(); return; }
                if (prompts.length === 1 && looksLikePassword(prompts[0].prompt)) { savedPw = a[0]; pwAttempts++; }
                // Yanlış girilirse ssh gibi tekrar sor (en fazla 3 tur)
                if (run < 3 && !methods.some(x => x.type === 'keyboard-interactive')) methods.unshift({ type: 'keyboard-interactive', run, usedSaved: true });
                finish(a);
              },
            });
          }
          if (m.type === 'password') {
            if (pwAttempts >= MAX_PW + 1) return next(false);
            // Kullanıcıya soru sormadan önce sunucunun şifreyi kabul ettiğini öğren (gerekirse tek 'none' sorgusu)
            if (!methodsLeft && (!savedPw || pwAttempts > 0)) { methods.unshift(m); return next({ type: 'none', username: t.user }); }
            let pw = savedPw;
            if (!pw || pwAttempts > 0) {
              const a = await ask({ kind: 'password', prompts: [{ prompt: `${t.user}@${t.host}'s password: `, echo: false }] });
              if (!a) return next(false);
              pw = a[0];
              savedPw = pw;
            }
            pwAttempts++;
            if (pwAttempts < MAX_PW) methods.unshift({ type: 'password' }); // yanlışsa tekrar sor
            log('Şifre deneniyor');
            return next({ type: 'password', username: t.user, password: pw });
          }
        }
        next(false);
      })().catch(() => next(false));
    };

    const cfg = {
      sock,
      username: t.user,
      readyTimeout: 0, // zaman aşımlarını aşama aşama kendimiz yönetiyoruz
      keepaliveInterval: 15000,
      algorithms: buildAlgorithms(session),
      authHandler,
      debug: opts.verbose ? line => log('debug: ' + line) : undefined,
      hostVerifier: key => {
        state.fp = fingerprint(key);
        state.hostKeyStatus = checkHostKey(t.host, t.port, state.fp);
        if (state.hostKeyStatus === 'mismatch') {
          state.hostKeyError = stageError(`UYARI: ${t.host} sunucusunun host anahtarı değişmiş! (${state.fp}). Bilerek değiştiyse oturum ayarlarından "Kayıtlı host anahtarını unut" deyin.`, 'hostkey');
          return false;
        }
        return true;
      },
    };
    sock.once('data', () => {
      if (stage !== 'banner') return;
      stage = 'kex';
      setStageTimer(30, 'Anahtar değişimi (KEX) 30 saniyede tamamlanamadı');
    });
    setStageTimer(Math.max(15, t.connectTimeout), 'TCP bağlantısı kuruldu ama sunucu SSH karşılamasını (banner) göndermedi. Port doğru mu? Araya giren bir güvenlik cihazı ya da sunucuda DNS gecikmesi (UseDNS) olabilir.');

    if (opts.cancel && opts.cancel.cancelled) throw stageError('İptal edildi', 'cancel');
    return await new Promise((resolve, reject) => {
      let done = false;
      if (opts.cancel) opts.cancel.abort = () => fail(stageError('İptal edildi', 'cancel'));
      const fail = err => {
        if (done) return;
        done = true;
        clearTimeout(stageTimer);
        try { client.end(); } catch (_) {}
        cleanup();
        let e = state.hostKeyError || err;
        if (/authentication methods failed/i.test(e.message)) e = stageError('Kimlik doğrulama başarısız (kullanıcı adı/şifre/anahtar reddedildi)', 'auth');
        if (!e.stage) e.stage = stage;
        reject(e);
      };
      client.on('handshake', () => { if (done) return; timing.kex = Date.now() - t0; stage = 'auth'; log('Anahtar değişimi tamam'); setStageTimer(120, 'Sunucu kimlik doğrulama yanıtı vermedi'); });
      client.on('ready', () => { done = true; stage = 'done'; clearTimeout(stageTimer); timing.total = Date.now() - t0; state.authMethod = lastTried; log('Giriş başarılı'); resolve({ client, state, target: t, cleanup }); });
      client.on('error', fail);
      client.on('close', () => fail(stageError(stage === 'banner' ? 'Sunucu bağlantıyı kapattı (SSH karşılaması gelmeden)' : 'Sunucu bağlantıyı kapattı', stage)));
      try { client.connect(cfg); } catch (e) { fail(e); }
    });
  })().catch(e => {
    cleanup();
    // Agent/~/.ssh'taki anahtarlar sunucunun deneme sınırını (MaxAuthTries) doldurduysa: anahtarsız bir kez daha dene
    if (/too many authentication failures/i.test(e.message) && !opts.retriedWithoutKeys && (session.authType || 'password') === 'password' && session.tryKeys !== false) {
      log('Sunucu deneme sınırına ulaşıldı (çok fazla anahtar) — anahtarlar olmadan yeniden bağlanılıyor');
      return establish({ ...session, tryKeys: false, lastAuth: '' }, { ...opts, retriedWithoutKeys: true });
    }
    throw e;
  });
}

/** Atlama sunucusu üzerinden bir sonraki hedefe kanal aç (ssh -W) */
function forwardOut(client, t, log) {
  return new Promise((resolve, reject) => {
    log(`Atlama üzerinden ${t.host}:${t.port} kanalı açılıyor`);
    client.forwardOut('127.0.0.1', 0, t.host, t.port, (err, ch) => err ? reject(stageError(`Atlama sunucusu ${t.host}:${t.port} hedefine bağlanamadı: ${err.message}`, 'tcp')) : resolve(ch));
  });
}

/** Etkileşimsiz bağlantı (tüneller için) */
async function openClient(session, checkHostKey) {
  const r = await establish(session, { checkHostKey });
  return { client: r.client, state: r.state, cleanup: r.cleanup };
}

// ---------- İptal edilebilir aktarımlar ----------
class Transfer {
  constructor() { this.cancelled = false; this.streams = new Set(); }
  cancel() {
    this.cancelled = true;
    for (const s of this.streams) { try { s.destroy(new Error('İptal edildi')); } catch (_) {} }
  }
  check() { if (this.cancelled) throw cancelledError(); }
}
function cancelledError() { const e = new Error('İptal edildi'); e.code = 'CANCELLED'; return e; }

class SshManager extends EventEmitter {
  /**
   * @param {object} opts
   * @param {(host:string, port:number, fp:string) => 'ok'|'new'|'mismatch'} opts.checkHostKey
   */
  constructor(opts = {}) {
    super();
    this.conns = new Map(); // tabId -> { client, stream, sftp, session }
    this.pending = new Map(); // bağlanmakta olan sekmeler
    this.checkHostKey = opts.checkHostKey || (() => 'ok');
  }

  /**
   * opts: { cols, rows, prompt(req), log(line), verbose }
   */
  async connect(tabId, session, { cols = 120, rows = 32, prompt, log, verbose } = {}) {
    if (this.conns.has(tabId)) this.disconnect(tabId);
    const token = {};
    this.pending.set(tabId, token);
    let r;
    try {
      r = await establish(session, { checkHostKey: this.checkHostKey, prompt, log: log || (() => {}), verbose, cancel: token });
    } finally { if (this.pending.get(tabId) === token) this.pending.delete(tabId); }
    if (token.cancelled) { r.client.end(); r.cleanup(); throw stageError('İptal edildi', 'cancel'); }
    const { client, state } = r;
    const tm = state.timing || {};
    const hk = state.hostKeyStatus === 'new' ? `  ·  yeni host anahtarı kaydedildi (${state.fp})` : '';
    if (state.hostKeyStatus === 'new' && !verbose) this.emit('data', tabId, `\x1b[90mYeni host anahtarı kaydedildi: ${state.fp}\x1b[0m\r\n`);
    if (verbose) this.emit('data', tabId, `\x1b[90mBağlandı · ${(tm.total / 1000).toFixed(1)} sn (TCP ${(tm.tcp / 1000).toFixed(1)} · anahtar değişimi ${((tm.kex - tm.tcp) / 1000).toFixed(1)} · giriş ${((tm.total - tm.kex) / 1000).toFixed(1)}) — ${methodText(state.authMethod)}${hk}\x1b[0m\r\n`);
    const entry = { client, stream: null, sftp: null, session, cleanup: r.cleanup };
    this.conns.set(tabId, entry);
    client.on('close', () => this._closed(tabId, entry));
    client.on('error', () => {});
    return new Promise((resolve, reject) => {
      client.shell({ term: 'xterm-256color', cols, rows }, (err, stream) => {
        if (err) { this._closed(tabId, entry); return reject(err); }
        entry.stream = stream;
        stream.on('data', d => this.emit('data', tabId, d.toString('utf8')));
        stream.stderr.on('data', d => this.emit('data', tabId, d.toString('utf8')));
        stream.on('close', () => this._closed(tabId, entry));
        resolve({ fingerprint: state.fp, hostKeyStatus: state.hostKeyStatus, target: describeTarget(session), authMethod: state.authMethod, timing: state.timing });
      });
    });
  }

  /** Bağlanma sürerken sekme kapatılırsa */
  cancelPending(tabId) {
    const p = this.pending.get(tabId);
    if (!p) return;
    p.cancelled = true;
    if (p.abort) p.abort();
  }

  _closed(tabId, entry) {
    const e = this.conns.get(tabId);
    // Eski bir bağlantının geç gelen 'close' olayı yeni bağlantıyı silmesin
    if (!e || (entry && e !== entry)) return;
    this.conns.delete(tabId);
    try { e.client.end(); } catch (_) {}
    try { e.cleanup && e.cleanup(); } catch (_) {}
    this.emit('close', tabId);
  }

  _get(tabId) {
    const e = this.conns.get(tabId);
    if (!e) throw new Error('Bağlantı yok');
    return e;
  }

  write(tabId, data) {
    const e = this.conns.get(tabId);
    if (e && e.stream) e.stream.write(data);
  }

  /** MultiExec: aynı veriyi birden çok sekmeye gönderir. Gönderilen sekme sayısını döner. */
  broadcast(tabIds, data) {
    let n = 0;
    for (const id of tabIds) {
      const e = this.conns.get(id);
      if (e && e.stream) { e.stream.write(data); n++; }
    }
    return n;
  }

  resize(tabId, cols, rows) {
    const e = this.conns.get(tabId);
    if (e && e.stream && cols > 0 && rows > 0) e.stream.setWindow(rows, cols, 0, 0);
  }

  disconnect(tabId) {
    this.cancelPending(tabId);
    const e = this.conns.get(tabId);
    if (!e) return;
    try { e.stream && e.stream.end(); } catch (_) {}
    try { e.client.end(); } catch (_) {}
    this._closed(tabId, e);
  }

  disconnectAll() {
    for (const id of [...this.conns.keys()]) this.disconnect(id);
  }

  // ---------- SFTP ----------
  _sftp(tabId) {
    const e = this._get(tabId);
    if (e.sftp) return Promise.resolve(e.sftp);
    if (e.sftpPending) return e.sftpPending;
    e.sftpPending = new Promise((resolve, reject) => {
      e.client.sftp((err, sftp) => {
        e.sftpPending = null;
        if (err) return reject(new Error('SFTP açılamadı: ' + err.message));
        e.sftp = sftp;
        sftp.on('close', () => { e.sftp = null; });
        resolve(sftp);
      });
    });
    return e.sftpPending;
  }

  async realpath(tabId, p = '.') {
    const sftp = await this._sftp(tabId);
    return new Promise((res, rej) => sftp.realpath(p, (err, abs) => err ? rej(err) : res(abs)));
  }

  async list(tabId, dir) {
    const sftp = await this._sftp(tabId);
    const items = await new Promise((res, rej) => sftp.readdir(dir, (err, list) => err ? rej(err) : res(list)));
    return items
      .filter(it => it.filename !== '.' && it.filename !== '..')
      .map(it => {
        const mode = it.attrs.mode;
        const isDir = (mode & 0o170000) === 0o040000;
        const isLink = (mode & 0o170000) === 0o120000;
        // longname: "drwxr-xr-x 2 owner group ..." — sahip/grup adlarını buradan alıyoruz
        const parts = (it.longname || '').split(/\s+/);
        return {
          name: it.filename,
          isDir,
          isLink,
          size: it.attrs.size,
          mtime: it.attrs.mtime * 1000,
          perms: (parts[0] && parts[0].length >= 10) ? parts[0] : (mode & 0o777).toString(8).padStart(3, '0'),
          owner: parts[2] || String(it.attrs.uid),
          group: parts[3] || String(it.attrs.gid),
        };
      })
      .sort((a, b) => (b.isDir - a.isDir) || a.name.localeCompare(b.name));
  }

  async stat(tabId, p) {
    const sftp = await this._sftp(tabId);
    const st = await new Promise((res, rej) => sftp.stat(p, (err, s) => err ? rej(err) : res(s)));
    return { isDir: st.isDirectory(), size: st.size };
  }

  /** Tek dosya indir. ctl.cancel() ile iptal edilebilir; yarım kalan yerel dosya silinir. */
  async download(tabId, remotePath, localPath, onProgress, ctl = new Transfer()) {
    ctl.check();
    const sftp = await this._sftp(tabId);
    const total = (await this.stat(tabId, remotePath)).size;
    await new Promise((resolve, reject) => {
      const rs = sftp.createReadStream(remotePath, { highWaterMark: 256 * 1024 });
      const ws = fs.createWriteStream(localPath);
      ctl.streams.add(rs); ctl.streams.add(ws);
      let done = 0;
      let finished = false;
      const end = err => {
        if (finished) return;
        finished = true;
        ctl.streams.delete(rs); ctl.streams.delete(ws);
        if (err) {
          rs.destroy(); ws.destroy();
          fs.rm(localPath, { force: true }, () => reject(ctl.cancelled ? cancelledError() : err));
        } else resolve();
      };
      rs.on('data', chunk => { done += chunk.length; onProgress && onProgress(done, total, remotePath); });
      rs.on('error', end);
      ws.on('error', end);
      ws.on('finish', () => end(ctl.cancelled ? cancelledError() : null));
      ws.on('close', () => { if (!finished && ctl.cancelled) end(cancelledError()); });
      rs.pipe(ws);
    });
  }

  /** Tek dosya yükle. İptal edilirse uzaktaki yarım dosya silinir. */
  async upload(tabId, localPath, remotePath, onProgress, ctl = new Transfer()) {
    ctl.check();
    const sftp = await this._sftp(tabId);
    const total = fs.statSync(localPath).size;
    await new Promise((resolve, reject) => {
      const rs = fs.createReadStream(localPath, { highWaterMark: 256 * 1024 });
      const ws = sftp.createWriteStream(remotePath);
      ctl.streams.add(rs); ctl.streams.add(ws);
      let done = 0;
      let finished = false;
      const end = err => {
        if (finished) return;
        finished = true;
        ctl.streams.delete(rs); ctl.streams.delete(ws);
        if (err) {
          rs.destroy(); ws.destroy();
          sftp.unlink(remotePath, () => reject(ctl.cancelled ? cancelledError() : err));
        } else resolve();
      };
      rs.on('data', chunk => { done += chunk.length; onProgress && onProgress(done, total, remotePath); });
      rs.on('error', end);
      ws.on('error', end);
      ws.on('close', () => end(ctl.cancelled ? cancelledError() : null));
      rs.pipe(ws);
    });
  }

  /** Yerel bir klasörü (alt klasörleriyle) uzak dizine yükler. */
  async uploadDir(tabId, localDir, remoteParent, onProgress, ctl = new Transfer()) {
    ctl.check();
    const remoteDir = remoteParent.replace(/\/$/, '') + '/' + path.basename(localDir);
    await this.mkdir(tabId, remoteDir).catch(() => {}); // zaten varsa sorun değil
    for (const name of fs.readdirSync(localDir)) {
      ctl.check();
      const lp = path.join(localDir, name);
      const st = fs.statSync(lp);
      if (st.isDirectory()) await this.uploadDir(tabId, lp, remoteDir, onProgress, ctl);
      else if (st.isFile()) await this.upload(tabId, lp, remoteDir + '/' + name, onProgress, ctl);
    }
  }

  /** Uzak bir klasörü (alt klasörleriyle) yerel bir dizinin içine indirir. */
  async downloadDir(tabId, remoteDir, localParent, onProgress, ctl = new Transfer()) {
    ctl.check();
    const localDir = path.join(localParent, path.posix.basename(remoteDir.replace(/\/$/, '')));
    fs.mkdirSync(localDir, { recursive: true });
    for (const it of await this.list(tabId, remoteDir)) {
      ctl.check();
      const rp = remoteDir.replace(/\/$/, '') + '/' + it.name;
      if (it.isDir) await this.downloadDir(tabId, rp, localDir, onProgress, ctl);
      else if (!it.isLink) await this.download(tabId, rp, path.join(localDir, it.name), onProgress, ctl);
    }
    return localDir;
  }

  /** Düzenleyici için dosya içeriğini oku (en fazla maxBytes). */
  async readFile(tabId, p, maxBytes = 5 * 1024 * 1024) {
    const { size, isDir } = await this.stat(tabId, p);
    if (isDir) throw new Error('Bu bir klasör');
    if (size > maxBytes) throw new Error(`Dosya düzenlemek için çok büyük (${Math.round(size / 1024 / 1024)} MB)`);
    const sftp = await this._sftp(tabId);
    return new Promise((res, rej) => sftp.readFile(p, (err, buf) => err ? rej(err) : res(buf)));
  }

  async writeFile(tabId, p, data) {
    const sftp = await this._sftp(tabId);
    return new Promise((res, rej) => sftp.writeFile(p, data, err => err ? rej(err) : res()));
  }

  async mkdir(tabId, p) {
    const sftp = await this._sftp(tabId);
    return new Promise((res, rej) => sftp.mkdir(p, err => err ? rej(err) : res()));
  }

  async rename(tabId, from, to) {
    const sftp = await this._sftp(tabId);
    return new Promise((res, rej) => sftp.rename(from, to, err => err ? rej(err) : res()));
  }

  async chmod(tabId, p, mode) {
    const sftp = await this._sftp(tabId);
    return new Promise((res, rej) => sftp.chmod(p, mode, err => err ? rej(err) : res()));
  }

  async remove(tabId, p, isDir) {
    const sftp = await this._sftp(tabId);
    if (!isDir) return new Promise((res, rej) => sftp.unlink(p, err => err ? rej(err) : res()));
    // Klasörü içeriğiyle birlikte sil
    for (const it of await this.list(tabId, p)) {
      const child = p.replace(/\/$/, '') + '/' + it.name;
      await this.remove(tabId, child, it.isDir && !it.isLink);
    }
    return new Promise((res, rej) => sftp.rmdir(p, err => err ? rej(err) : res()));
  }
}

module.exports = {
  SshManager, Transfer, DEFAULT_ALGORITHMS, buildAlgorithms, establish, openClient, effectiveTarget, describeTarget, fingerprint, expandHome,
};
