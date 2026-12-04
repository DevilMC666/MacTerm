// Seri port bağlantıları (switch/router konsolu, USB-seri dönüştürücüler)
'use strict';

const fs = require('fs');
const { EventEmitter } = require('events');
const { StringDecoder } = require('string_decoder');

let Binding = null;
let SerialPortStream = null;
function load() {
  if (Binding) return;
  const { autoDetect } = require('@serialport/bindings-cpp');
  ({ SerialPortStream } = require('@serialport/stream'));
  Binding = autoDetect();
}

const BAUD_RATES = [300, 1200, 2400, 4800, 9600, 14400, 19200, 38400, 57600, 115200, 230400, 460800, 921600];

/**
 * Sistemdeki seri portları listeler. macOS'ta /dev/cu.* aygıtlarını tercih ederiz:
 * /dev/tty.* aygıtları açılırken karşı taraftan taşıyıcı sinyali (DCD) bekleyip takılabilir.
 */
async function listPorts() {
  const out = new Map();
  try {
    load();
    for (const p of await Binding.list()) {
      const path = process.platform === 'darwin' ? p.path.replace(/^\/dev\/tty\./, '/dev/cu.') : p.path;
      out.set(path, {
        path,
        description: [p.manufacturer, p.friendlyName || p.pnpId].filter(Boolean).join(' · '),
        vendorId: p.vendorId || '', productId: p.productId || '', serialNumber: p.serialNumber || '',
      });
    }
  } catch (_) { /* liste alınamazsa /dev taramasına düş */ }
  // Kütüphanenin görmediği aygıtlar (ör. Bluetooth seri, sanal portlar)
  try {
    const re = process.platform === 'darwin' ? /^cu\./ : /^tty(USB|ACM|S\d|AMA)/;
    for (const n of fs.readdirSync('/dev')) {
      const path = '/dev/' + n;
      if (re.test(n) && !out.has(path)) out.set(path, { path, description: '' });
    }
  } catch (_) {}
  return [...out.values()].sort((a, b) => {
    const score = p => (/usb|serial|ACM|USB/i.test(p.path + p.description) ? 0 : 1);
    return score(a) - score(b) || a.path.localeCompare(b.path);
  });
}

class SerialManager extends EventEmitter {
  constructor() { super(); this.ports = new Map(); } // tabId -> { port, opts }

  has(tabId) { return this.ports.has(tabId); }

  async open(tabId, s) {
    load();
    if (this.ports.has(tabId)) this.close(tabId);
    if (!s.serialPath) throw new Error('Seri port seçilmedi');
    const opts = {
      binding: Binding,
      path: s.serialPath,
      baudRate: Number(s.baudRate) || 9600,
      dataBits: Number(s.dataBits) || 8,
      stopBits: Number(s.stopBits) || 1,
      parity: s.parity || 'none',
      rtscts: s.flowControl === 'rtscts',
      xon: s.flowControl === 'xonxoff',
      xoff: s.flowControl === 'xonxoff',
      autoOpen: false,
    };
    const port = new SerialPortStream(opts);
    await new Promise((res, rej) => port.open(err => (err ? rej(new Error(friendlyError(err, s.serialPath))) : res())));
    const entry = { port, s };
    this.ports.set(tabId, entry);
    const dec = new StringDecoder('utf8'); // parçalı gelen çok baytlı karakterleri bozmadan birleştirir
    port.on('data', d => { const t = dec.write(d); if (t) this.emit('data', tabId, t); });
    port.on('close', () => { if (this.ports.get(tabId) === entry) { this.ports.delete(tabId); this.emit('close', tabId); } });
    port.on('error', e => this.emit('data', tabId, `\r\n\x1b[31mSeri port hatası: ${e.message}\x1b[0m\r\n`));
    return { path: s.serialPath, baudRate: opts.baudRate };
  }

  write(tabId, data) {
    const e = this.ports.get(tabId);
    if (!e) return;
    let out = data;
    // Enter tuşu: cihazın beklediği satır sonu
    if (e.s.newline === 'crlf') out = out.replace(/\r/g, '\r\n');
    else if (e.s.newline === 'lf') out = out.replace(/\r/g, '\n');
    e.port.write(Buffer.from(out, 'utf8'));
    if (e.s.localEcho) this.emit('data', tabId, data.replace(/\r/g, '\r\n'));
  }

  /** BREAK sinyali (ör. Cisco/Juniper parola kurtarma, ROMMON) */
  sendBreak(tabId, ms = 300) {
    const e = this.ports.get(tabId);
    if (!e) return Promise.resolve(false);
    return new Promise(res => e.port.set({ brk: true }, () => setTimeout(() => e.port.set({ brk: false }, () => res(true)), ms)));
  }

  close(tabId) {
    const e = this.ports.get(tabId);
    if (!e) return;
    this.ports.delete(tabId);
    try { e.port.close(() => {}); } catch (_) {}
    this.emit('close', tabId);
  }

  closeAll() { for (const id of [...this.ports.keys()]) this.close(id); }
}

function friendlyError(err, path) {
  const m = err.message || String(err);
  if (/busy|EBUSY|Resource busy/i.test(m)) return `${path} başka bir program tarafından kullanılıyor (screen, minicom, başka bir sekme?)`;
  if (/ENOENT|No such file/i.test(m)) return `${path} bulunamadı. Kablo takılı mı? Listeyi yenileyin.`;
  if (/EACCES|Permission/i.test(m)) return `${path} için erişim izni yok`;
  return m;
}

module.exports = { SerialManager, listPorts, BAUD_RATES };
