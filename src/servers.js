// Gömülü sunucular: FTP, TFTP, HTTP. Hepsi saf Node.js, ek bağımlılık yok.
'use strict';

const net = require('net');
const dgram = require('dgram');
const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { EventEmitter } = require('events');

/** Sanal yolu kök klasörün içine sabitler; dışarı çıkmaya çalışırsa hata verir. */
function safeJoin(root, virtualPath) {
  const rootAbs = path.resolve(root);
  const target = path.resolve(rootAbs, '.' + path.posix.normalize('/' + String(virtualPath || '').replace(/\\/g, '/')));
  if (target !== rootAbs && !target.startsWith(rootAbs + path.sep)) throw new Error('Erişim reddedildi');
  // Sembolik linklerle kök dışına çıkılmasın
  try {
    const real = fs.realpathSync(target);
    const realRoot = fs.realpathSync(rootAbs);
    if (real !== realRoot && !real.startsWith(realRoot + path.sep)) throw new Error('Erişim reddedildi');
  } catch (e) { if (e.message === 'Erişim reddedildi') throw e; /* henüz yoksa sorun değil */ }
  return target;
}

function localIPv4s() {
  const out = [];
  for (const list of Object.values(os.networkInterfaces())) {
    for (const a of list || []) if (a.family === 'IPv4' && !a.internal) out.push(a.address);
  }
  return out;
}

class BaseServer extends EventEmitter {
  constructor(kind, opts) { super(); this.kind = kind; this.opts = opts; this.running = false; }
  log(msg) { this.emit('log', `[${new Date().toLocaleTimeString('tr-TR')}] ${msg}`); }
  checkRoot() {
    const root = this.opts.root;
    if (!root || !fs.existsSync(root) || !fs.statSync(root).isDirectory()) throw new Error('Kök klasör bulunamadı: ' + root);
  }
}

// ======================================================================= FTP
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
function lsLine(name, st) {
  const d = new Date(st.mtimeMs);
  const sixMonths = 180 * 24 * 3600 * 1000;
  const when = Math.abs(Date.now() - st.mtimeMs) < sixMonths
    ? `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
    : ` ${d.getFullYear()}`;
  const perm = (st.isDirectory() ? 'd' : '-') + 'rwxrwxrwx'.split('').map((c, i) => (st.mode & (1 << (8 - i))) ? c : '-').join('');
  return `${perm} 1 ftp ftp ${String(st.size).padStart(12)} ${MONTHS[d.getMonth()]} ${String(d.getDate()).padStart(2)} ${when} ${name}`;
}
const mdtm = ms => new Date(ms).toISOString().replace(/[-:T]/g, '').slice(0, 14);

class FtpServer extends BaseServer {
  /** opts: { port, root, user, password, anonymous, readOnly, pasvMin, pasvMax } */
  constructor(opts) { super('ftp', opts); this.server = null; this.clients = new Set(); }

  start() {
    this.checkRoot();
    return new Promise((resolve, reject) => {
      this.server = net.createServer(sock => this._session(sock));
      this.server.once('error', reject);
      this.server.listen(Number(this.opts.port) || 21, '0.0.0.0', () => {
        this.server.removeListener('error', reject);
        this.running = true;
        this.log(`FTP sunucusu ${this.opts.port} portunda başladı. Kök: ${this.opts.root}`);
        resolve();
      });
    });
  }

  stop() {
    for (const c of this.clients) c.destroy();
    this.clients.clear();
    if (this.server) this.server.close();
    this.server = null;
    if (this.running) this.log('FTP sunucusu durduruldu');
    this.running = false;
  }

  _session(sock) {
    this.clients.add(sock);
    sock.setEncoding('utf8');
    const peerIp = (sock.remoteAddress || '').replace('::ffff:', '');
    const peer = `${peerIp}:${sock.remotePort}`;
    this.log(`Bağlantı: ${peer}`);
    const o = this.opts;
    const s = { user: null, authed: false, cwd: '/', pasv: null, active: null, rnfr: null, rest: 0 };
    const reply = (code, msg) => { if (!sock.destroyed) sock.write(`${code} ${msg}\r\n`); };
    const resolveV = p => path.posix.resolve(s.cwd, p || '.');

    const closePasv = () => { if (s.pasv) { try { s.pasv.server.close(); } catch (_) {} s.pasv = null; } };

    /** Veri bağlantısını hazırla (pasif veya aktif). */
    const dataConn = () => new Promise((resolve, reject) => {
      if (s.active) {
        const { host, port } = s.active;
        s.active = null;
        const c = net.connect(port, host, () => resolve(c));
        c.once('error', reject);
        return;
      }
      if (!s.pasv) return reject(new Error('Önce PASV veya PORT gönderin'));
      const p = s.pasv;
      s.pasv = null;
      if (p.socket) { p.server.close(); return resolve(p.socket); }
      const t = setTimeout(() => { p.server.close(); reject(new Error('Veri bağlantısı zaman aşımı')); }, 15000);
      p.waiter = c => { clearTimeout(t); p.server.close(); resolve(c); };
    });

    const openPasv = () => new Promise((resolve, reject) => {
      closePasv();
      const srv = net.createServer();
      const p = { server: srv, socket: null, waiter: null };
      srv.on('connection', c => {
        if (p.socket || (p.waiter && p.used)) { c.destroy(); return; }
        if (p.waiter) { p.used = true; p.waiter(c); } else p.socket = c;
      });
      const min = Number(o.pasvMin) || 0;
      const max = Number(o.pasvMax) || 0;
      const port = min && max ? min + Math.floor(Math.random() * (max - min + 1)) : 0;
      srv.once('error', reject);
      srv.listen(port, '0.0.0.0', () => { s.pasv = p; resolve(srv.address().port); });
    });

    const send = async (data, label) => {
      let c;
      try { c = await dataConn(); } catch (e) { return reply(425, e.message); }
      reply(150, label || 'Veri gönderiliyor');
      c.end(data, () => reply(226, 'Aktarım tamam'));
      c.on('error', () => reply(426, 'Bağlantı koptu'));
    };

    const handlers = {
      USER: a => {
        s.user = a; s.authed = false;
        if (o.anonymous && /^(anonymous|ftp)$/i.test(a)) reply(331, 'Anonim giriş: herhangi bir parola girin');
        else reply(331, 'Parola gerekli');
      },
      PASS: a => {
        if (s.user == null) return reply(503, 'Önce USER');
        const anon = o.anonymous && /^(anonymous|ftp)$/i.test(s.user);
        if (anon || (o.user && s.user === o.user && a === (o.password || ''))) {
          s.authed = true; this.log(`${peer} giriş yaptı (${s.user})`); reply(230, 'Giriş başarılı');
        } else { this.log(`${peer} hatalı giriş (${s.user})`); reply(530, 'Giriş başarısız'); }
      },
      SYST: () => reply(215, 'UNIX Type: L8'),
      FEAT: () => { sock.write('211-Özellikler:\r\n UTF8\r\n SIZE\r\n MDTM\r\n PASV\r\n EPSV\r\n REST STREAM\r\n211 Son\r\n'); },
      OPTS: a => /^utf8/i.test(a) ? reply(200, 'UTF8 açık') : reply(501, 'Desteklenmiyor'),
      NOOP: () => reply(200, 'Tamam'),
      TYPE: () => reply(200, 'Tamam'),
      MODE: a => /^s$/i.test(a) ? reply(200, 'Tamam') : reply(504, 'Sadece stream'),
      STRU: a => /^f$/i.test(a) ? reply(200, 'Tamam') : reply(504, 'Sadece dosya'),
      ALLO: () => reply(202, 'Gerek yok'),
      PWD: () => reply(257, `"${s.cwd.replace(/"/g, '""')}" geçerli klasör`),
      CWD: a => {
        const v = resolveV(a);
        try {
          if (!fs.statSync(safeJoin(o.root, v)).isDirectory()) throw new Error();
          s.cwd = v; reply(250, 'Klasör değişti');
        } catch (_) { reply(550, 'Klasör bulunamadı'); }
      },
      CDUP: () => handlers.CWD('..'),
      PASV: async () => {
        try {
          const port = await openPasv();
          let ip = (sock.localAddress || '127.0.0.1').replace('::ffff:', '');
          if (ip === '::1' || ip.includes(':')) ip = '127.0.0.1';
          reply(227, `Pasif mod (${ip.split('.').join(',')},${port >> 8},${port & 255})`);
        } catch (e) { reply(421, e.message); }
      },
      EPSV: async () => {
        try { const port = await openPasv(); reply(229, `Genişletilmiş pasif mod (|||${port}|)`); }
        catch (e) { reply(421, e.message); }
      },
      PORT: a => {
        const n = a.split(',').map(Number);
        if (n.length !== 6 || n.some(x => isNaN(x))) return reply(501, 'Geçersiz PORT');
        const host = n.slice(0, 4).join('.');
        // FTP bounce saldırısını engelle: aktif mod yalnızca istemcinin kendi adresine bağlanabilir
        if (host !== peerIp) { this.log(`${peer} başka bir adrese (${host}) PORT istedi — reddedildi`); return reply(504, 'PORT yalnızca kendi adresinize izinli'); }
        closePasv();
        s.active = { host, port: n[4] * 256 + n[5] };
        reply(200, 'PORT tamam');
      },
      EPRT: a => {
        const parts = a.split(a[0]);
        if (parts.length < 4) return reply(501, 'Geçersiz EPRT');
        if (parts[2].replace('::ffff:', '') !== peerIp) { this.log(`${peer} başka bir adrese (${parts[2]}) EPRT istedi — reddedildi`); return reply(504, 'EPRT yalnızca kendi adresinize izinli'); }
        closePasv();
        s.active = { host: parts[2], port: Number(parts[3]) };
        reply(200, 'EPRT tamam');
      },
      LIST: a => {
        const arg = (a || '').split(/\s+/).filter(x => !x.startsWith('-')).join(' ');
        let lines;
        try {
          const p = safeJoin(o.root, resolveV(arg));
          const st = fs.statSync(p);
          lines = st.isDirectory()
            ? fs.readdirSync(p).map(n => { try { return lsLine(n, fs.statSync(path.join(p, n))); } catch (_) { return null; } }).filter(Boolean)
            : [lsLine(path.basename(p), st)];
        } catch (_) { return reply(550, 'Bulunamadı'); }
        send(lines.map(l => l + '\r\n').join(''), 'Liste gönderiliyor');
      },
      NLST: a => {
        try {
          const p = safeJoin(o.root, resolveV((a || '').split(/\s+/).filter(x => !x.startsWith('-')).join(' ')));
          send(fs.readdirSync(p).map(n => n + '\r\n').join(''), 'Liste gönderiliyor');
        } catch (_) { reply(550, 'Bulunamadı'); }
      },
      SIZE: a => {
        try { const st = fs.statSync(safeJoin(o.root, resolveV(a))); if (st.isDirectory()) throw new Error(); reply(213, String(st.size)); }
        catch (_) { reply(550, 'Bulunamadı'); }
      },
      MDTM: a => {
        try { reply(213, mdtm(fs.statSync(safeJoin(o.root, resolveV(a))).mtimeMs)); }
        catch (_) { reply(550, 'Bulunamadı'); }
      },
      REST: a => { s.rest = Math.max(0, parseInt(a, 10) || 0); reply(350, `${s.rest} konumundan devam`); },
      RETR: async a => {
        let p;
        try { p = safeJoin(o.root, resolveV(a)); if (!fs.statSync(p).isFile()) throw new Error(); }
        catch (_) { return reply(550, 'Dosya bulunamadı'); }
        let c;
        try { c = await dataConn(); } catch (e) { return reply(425, e.message); }
        const start = s.rest; s.rest = 0;
        reply(150, 'Dosya gönderiliyor');
        this.log(`${peer} indiriyor: ${resolveV(a)}`);
        const rs = fs.createReadStream(p, { start });
        rs.pipe(c);
        rs.on('error', () => { c.destroy(); reply(451, 'Okuma hatası'); });
        c.on('finish', () => reply(226, 'Aktarım tamam'));
        c.on('error', () => { rs.destroy(); reply(426, 'Bağlantı koptu'); });
      },
      STOR: async (a, append) => {
        if (o.readOnly) return reply(550, 'Sunucu salt okunur');
        let p;
        try { p = safeJoin(o.root, resolveV(a)); } catch (_) { return reply(553, 'Geçersiz ad'); }
        let c;
        try { c = await dataConn(); } catch (e) { return reply(425, e.message); }
        const start = s.rest; s.rest = 0;
        reply(150, 'Dosya alınıyor');
        this.log(`${peer} yüklüyor: ${resolveV(a)}`);
        const ws = fs.createWriteStream(p, append ? { flags: 'a' } : (start ? { flags: 'r+', start } : {}));
        c.pipe(ws);
        ws.on('finish', () => reply(226, 'Aktarım tamam'));
        ws.on('error', () => { c.destroy(); reply(451, 'Yazma hatası'); });
      },
      APPE: a => handlers.STOR(a, true),
      DELE: a => {
        if (o.readOnly) return reply(550, 'Sunucu salt okunur');
        try { fs.unlinkSync(safeJoin(o.root, resolveV(a))); this.log(`${peer} sildi: ${resolveV(a)}`); reply(250, 'Silindi'); }
        catch (_) { reply(550, 'Silinemedi'); }
      },
      MKD: a => {
        if (o.readOnly) return reply(550, 'Sunucu salt okunur');
        try { fs.mkdirSync(safeJoin(o.root, resolveV(a))); reply(257, `"${resolveV(a)}" oluşturuldu`); }
        catch (_) { reply(550, 'Oluşturulamadı'); }
      },
      RMD: a => {
        if (o.readOnly) return reply(550, 'Sunucu salt okunur');
        try { fs.rmdirSync(safeJoin(o.root, resolveV(a))); reply(250, 'Silindi'); }
        catch (_) { reply(550, 'Silinemedi (boş değil mi?)'); }
      },
      RNFR: a => {
        if (o.readOnly) return reply(550, 'Sunucu salt okunur');
        try { const p = safeJoin(o.root, resolveV(a)); fs.statSync(p); s.rnfr = p; reply(350, 'Yeni adı bekleniyor'); }
        catch (_) { reply(550, 'Bulunamadı'); }
      },
      RNTO: a => {
        if (!s.rnfr) return reply(503, 'Önce RNFR');
        try { fs.renameSync(s.rnfr, safeJoin(o.root, resolveV(a))); reply(250, 'Yeniden adlandırıldı'); }
        catch (_) { reply(550, 'Yeniden adlandırılamadı'); }
        s.rnfr = null;
      },
      ABOR: () => reply(226, 'İptal'),
      QUIT: () => { reply(221, 'Güle güle'); sock.end(); },
    };
    Object.assign(handlers, { XPWD: handlers.PWD, XCWD: handlers.CWD, XCUP: handlers.CDUP, XMKD: handlers.MKD, XRMD: handlers.RMD });
    const noAuth = new Set(['USER', 'PASS', 'QUIT', 'SYST', 'FEAT', 'OPTS', 'NOOP']);

    let buf = '';
    sock.on('data', chunk => {
      buf += chunk;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).replace(/\r$/, '');
        buf = buf.slice(i + 1);
        const sp = line.indexOf(' ');
        const cmd = (sp < 0 ? line : line.slice(0, sp)).toUpperCase();
        const arg = sp < 0 ? '' : line.slice(sp + 1);
        if (!cmd) continue;
        const h = handlers[cmd];
        if (!h) { reply(502, 'Komut desteklenmiyor'); continue; }
        if (!noAuth.has(cmd) && !s.authed) { reply(530, 'Önce giriş yapın'); continue; }
        try { h(arg); } catch (e) { reply(550, e.message); }
      }
      if (buf.length > 8192) sock.destroy();
    });
    sock.on('close', () => { closePasv(); this.clients.delete(sock); this.log(`Ayrıldı: ${peer}`); });
    sock.on('error', () => {});
    reply(220, 'MacTerm FTP sunucusu hazır');
  }
}

// ======================================================================= TFTP (RFC 1350 + 2347/2348/2349)
class TftpServer extends BaseServer {
  /** opts: { port, root, readOnly } */
  constructor(opts) { super('tftp', opts); this.sock = null; this.transfers = new Set(); }

  start() {
    this.checkRoot();
    return new Promise((resolve, reject) => {
      const sock = dgram.createSocket('udp4');
      sock.once('error', reject);
      sock.on('message', (msg, rinfo) => this._request(msg, rinfo));
      sock.bind(Number(this.opts.port) || 69, '0.0.0.0', () => {
        sock.removeListener('error', reject);
        sock.on('error', e => this.log('Hata: ' + e.message));
        this.sock = sock;
        this.running = true;
        this.log(`TFTP sunucusu ${this.opts.port} portunda başladı. Kök: ${this.opts.root}`);
        resolve();
      });
    });
  }

  stop() {
    for (const t of this.transfers) t.close();
    this.transfers.clear();
    if (this.sock) this.sock.close();
    this.sock = null;
    if (this.running) this.log('TFTP sunucusu durduruldu');
    this.running = false;
  }

  _request(msg, rinfo) {
    const op = msg.readUInt16BE(0);
    if (op !== 1 && op !== 2) return;
    const fields = msg.slice(2).toString('latin1').split('\0');
    const file = fields[0];
    const opts = {};
    for (let i = 2; i + 1 < fields.length; i += 2) if (fields[i]) opts[fields[i].toLowerCase()] = fields[i + 1];

    const t = dgram.createSocket('udp4');
    const peer = `${rinfo.address}:${rinfo.port}`;
    let closed = false;
    const xfer = { close: () => { if (!closed) { closed = true; clearTimeout(timer); try { t.close(); } catch (_) {} this.transfers.delete(xfer); } } };
    this.transfers.add(xfer);
    let timer = null;
    const sendErr = (code, text) => {
      const b = Buffer.concat([Buffer.from([0, 5, 0, code]), Buffer.from(text + '\0', 'latin1')]);
      t.send(b, rinfo.port, rinfo.address, () => xfer.close());
    };
    t.on('error', () => xfer.close());

    t.bind(0, () => {
      let p;
      try { p = safeJoin(this.opts.root, file); } catch (_) { return sendErr(2, 'Access violation'); }
      const blksize = Math.min(Math.max(parseInt(opts.blksize, 10) || 512, 8), 65464);
      const oack = {};
      if (opts.blksize) oack.blksize = String(blksize);
      const timeoutS = Math.min(Math.max(parseInt(opts.timeout, 10) || 0, 0), 255);
      if (opts.timeout && timeoutS) oack.timeout = String(timeoutS);
      const waitMs = (timeoutS || 1) * 1000;

      let lastPacket = null;
      let retries = 0;
      const transmit = pkt => {
        lastPacket = pkt;
        retries = 0;
        t.send(pkt, rinfo.port, rinfo.address);
        clearTimeout(timer);
        const retry = () => {
          if (closed) return;
          if (++retries > 5) { this.log(`${peer} zaman aşımı: ${file}`); return xfer.close(); }
          t.send(lastPacket, rinfo.port, rinfo.address);
          timer = setTimeout(retry, waitMs);
        };
        timer = setTimeout(retry, waitMs);
      };
      const oackPacket = () => {
        const parts = [Buffer.from([0, 6])];
        for (const [k, v] of Object.entries(oack)) parts.push(Buffer.from(`${k}\0${v}\0`, 'latin1'));
        return Buffer.concat(parts);
      };

      if (op === 1) { // RRQ: okuma
        let data;
        try { data = fs.readFileSync(p); } catch (_) { return sendErr(1, 'File not found'); }
        if ('tsize' in opts) oack.tsize = String(data.length);
        this.log(`${peer} indiriyor: ${file} (${data.length} bayt)`);
        let block = 0;
        const sendBlock = n => {
          const start = (n - 1) * blksize;
          const chunk = data.slice(start, start + blksize);
          const hdr = Buffer.alloc(4);
          hdr.writeUInt16BE(3, 0); hdr.writeUInt16BE(n & 0xffff, 2);
          transmit(Buffer.concat([hdr, chunk]));
          return chunk.length;
        };
        let lastLen = -1;
        t.on('message', (m, r) => {
          if (r.port !== rinfo.port || r.address !== rinfo.address) return;
          const mop = m.readUInt16BE(0);
          if (mop === 5) return xfer.close();
          if (mop !== 4) return;
          const ack = m.readUInt16BE(2);
          if (ack !== (block & 0xffff)) return;
          if (block > 0 && lastLen < blksize) { this.log(`${peer} tamamladı: ${file}`); return xfer.close(); }
          block++;
          lastLen = sendBlock(block);
        });
        if (Object.keys(oack).length) transmit(oackPacket()); // istemci ACK 0 gönderecek
        else { block = 1; lastLen = sendBlock(1); }
      } else { // WRQ: yazma
        if (this.opts.readOnly) return sendErr(2, 'Server is read-only');
        let fd;
        try { fd = fs.openSync(p, 'w'); } catch (_) { return sendErr(2, 'Cannot create file'); }
        this.log(`${peer} yüklüyor: ${file}`);
        let expected = 1;
        let total = 0;
        const ack = n => { const b = Buffer.alloc(4); b.writeUInt16BE(4, 0); b.writeUInt16BE(n & 0xffff, 2); return b; };
        t.on('message', (m, r) => {
          if (r.port !== rinfo.port || r.address !== rinfo.address) return;
          const mop = m.readUInt16BE(0);
          if (mop === 5) { fs.closeSync(fd); return xfer.close(); }
          if (mop !== 3) return;
          const n = m.readUInt16BE(2);
          if (n === ((expected - 1) & 0xffff)) { t.send(ack(n), rinfo.port, rinfo.address); return; } // tekrar gelen blok
          if (n !== (expected & 0xffff)) return;
          const chunk = m.slice(4);
          fs.writeSync(fd, chunk);
          total += chunk.length;
          expected++;
          if (chunk.length < blksize) {
            fs.closeSync(fd);
            clearTimeout(timer);
            t.send(ack(n), rinfo.port, rinfo.address, () => xfer.close());
            this.log(`${peer} yükledi: ${file} (${total} bayt)`);
          } else transmit(ack(n));
        });
        transmit(Object.keys(oack).length ? oackPacket() : ack(0));
      }
    });
  }
}

// ======================================================================= HTTP
const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

class HttpServer extends BaseServer {
  /** opts: { port, root } */
  constructor(opts) { super('http', opts); this.server = null; this.sockets = new Set(); }

  start() {
    this.checkRoot();
    return new Promise((resolve, reject) => {
      this.server = http.createServer((req, res) => this._handle(req, res));
      this.server.on('connection', s => { this.sockets.add(s); s.on('close', () => this.sockets.delete(s)); });
      this.server.once('error', reject);
      this.server.listen(Number(this.opts.port) || 8080, '0.0.0.0', () => {
        this.server.removeListener('error', reject);
        this.running = true;
        this.log(`HTTP sunucusu ${this.opts.port} portunda başladı. Kök: ${this.opts.root}`);
        resolve();
      });
    });
  }

  stop() {
    for (const s of this.sockets) s.destroy();
    if (this.server) this.server.close();
    this.server = null;
    if (this.running) this.log('HTTP sunucusu durduruldu');
    this.running = false;
  }

  _handle(req, res) {
    const peer = (req.socket.remoteAddress || '').replace('::ffff:', '');
    let vpath;
    try { vpath = decodeURIComponent(new URL(req.url, 'http://x').pathname); } catch (_) { res.writeHead(400); return res.end('Bad request'); }
    let p;
    try { p = safeJoin(this.opts.root, vpath); } catch (_) { res.writeHead(403); return res.end('Forbidden'); }
    fs.stat(p, (err, st) => {
      if (err) { res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }); return res.end('Bulunamadı'); }
      this.log(`${peer} ${req.method} ${vpath}`);
      if (st.isDirectory()) {
        if (!vpath.endsWith('/')) { res.writeHead(301, { Location: encodeURI(vpath + '/') }); return res.end(); }
        const items = fs.readdirSync(p, { withFileTypes: true })
          .sort((a, b) => (b.isDirectory() - a.isDirectory()) || a.name.localeCompare(b.name));
        const rows = items.map(d => {
          const name = d.name + (d.isDirectory() ? '/' : '');
          let size = '';
          try { if (!d.isDirectory()) size = fs.statSync(path.join(p, d.name)).size.toLocaleString('tr-TR') + ' B'; } catch (_) {}
          return `<tr><td><a href="${esc(encodeURIComponent(d.name))}${d.isDirectory() ? '/' : ''}">${esc(name)}</a></td><td>${size}</td></tr>`;
        }).join('');
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        return res.end(`<!doctype html><meta charset="utf-8"><title>${esc(vpath)}</title>
<style>body{font:14px -apple-system,sans-serif;margin:24px}td{padding:3px 16px 3px 0}a{text-decoration:none}</style>
<h2>${esc(vpath)}</h2><table>${vpath !== '/' ? '<tr><td><a href="../">../</a></td></tr>' : ''}${rows}</table>`);
      }
      res.writeHead(200, {
        'Content-Type': 'application/octet-stream',
        'Content-Length': st.size,
        'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(path.basename(p))}`,
      });
      if (req.method === 'HEAD') return res.end();
      fs.createReadStream(p).pipe(res);
    });
  }
}

const SERVER_TYPES = { ftp: FtpServer, tftp: TftpServer, http: HttpServer };

module.exports = { FtpServer, TftpServer, HttpServer, SERVER_TYPES, safeJoin, localIPv4s };
