// SSH tünelleri (yerel port yönlendirme, ssh -L karşılığı)
'use strict';

const net = require('net');
const { EventEmitter } = require('events');
const { openClient } = require('./ssh-manager');

class TunnelManager extends EventEmitter {
  constructor({ checkHostKey } = {}) {
    super();
    this.checkHostKey = checkHostKey;
    this.running = new Map(); // id -> { server, client, conns:Set }
  }

  status(id) { return this.running.has(id) ? 'running' : 'stopped'; }

  /**
   * t: { id, localPort, bindAddress, remoteHost, remotePort }
   * session: şifreleri çözülmüş SSH oturumu (atlama sunucusu)
   */
  async start(t, session) {
    if (this.running.has(t.id)) return;
    const { client, cleanup } = await openClient(session, this.checkHostKey);
    const entry = { client, cleanup, server: null, conns: new Set() };
    const log = msg => this.emit('log', t.id, msg);

    client.on('close', () => {
      if (this.running.get(t.id) === entry) { this.stop(t.id); log('SSH bağlantısı kapandı, tünel durdu'); }
    });

    const server = net.createServer(sock => {
      entry.conns.add(sock);
      sock.on('close', () => entry.conns.delete(sock));
      client.forwardOut(sock.remoteAddress || '127.0.0.1', sock.remotePort || 0, t.remoteHost, Number(t.remotePort), (err, ch) => {
        if (err) { log(`Yönlendirme hatası: ${err.message}`); sock.destroy(); return; }
        sock.pipe(ch).pipe(sock);
        ch.on('error', () => sock.destroy());
        sock.on('error', () => ch.close());
      });
    });
    entry.server = server;
    await new Promise((res, rej) => {
      server.once('error', err => { try { client.end(); } catch (_) {} rej(err); });
      server.listen(Number(t.localPort), t.bindAddress || '127.0.0.1', res);
    });
    server.on('error', err => log('Hata: ' + err.message));
    this.running.set(t.id, entry);
    log(`Çalışıyor: ${t.bindAddress || '127.0.0.1'}:${t.localPort} → ${session.host} → ${t.remoteHost}:${t.remotePort}`);
    this.emit('status', t.id, 'running');
  }

  stop(id) {
    const e = this.running.get(id);
    if (!e) return;
    this.running.delete(id);
    for (const s of e.conns) s.destroy();
    try { e.server.close(); } catch (_) {}
    try { e.client.end(); } catch (_) {}
    try { e.cleanup && e.cleanup(); } catch (_) {}
    this.emit('status', id, 'stopped');
  }

  stopAll() { for (const id of [...this.running.keys()]) this.stop(id); }
}

module.exports = { TunnelManager };
