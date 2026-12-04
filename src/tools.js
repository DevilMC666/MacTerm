// Ağ araçları: port tarayıcı, ağ tarayıcı, ping/traceroute, SSH anahtar üretici
'use strict';

const net = require('net');
const dns = require('dns').promises;
const { spawn } = require('child_process');
const fs = require('fs');
const { utils: sshUtils } = require('ssh2');

const COMMON_PORTS = {
  21: 'ftp', 22: 'ssh', 23: 'telnet', 25: 'smtp', 53: 'dns', 80: 'http', 110: 'pop3', 111: 'rpcbind',
  135: 'msrpc', 139: 'netbios', 143: 'imap', 161: 'snmp', 389: 'ldap', 443: 'https', 445: 'smb',
  465: 'smtps', 514: 'syslog', 587: 'submission', 636: 'ldaps', 873: 'rsync', 993: 'imaps', 995: 'pop3s',
  1433: 'mssql', 1521: 'oracle', 2049: 'nfs', 2375: 'docker', 3000: 'http-alt', 3306: 'mysql', 3389: 'rdp',
  5000: 'http-alt', 5432: 'postgres', 5601: 'kibana', 5900: 'vnc', 5985: 'winrm', 6379: 'redis',
  8000: 'http-alt', 8080: 'http-proxy', 8088: 'splunk-web', 8089: 'splunkd', 8443: 'https-alt',
  9000: 'http-alt', 9090: 'http-alt', 9200: 'elasticsearch', 9997: 'splunk-fwd', 11211: 'memcached', 27017: 'mongodb',
};
const DISCOVERY_PORTS = [22, 80, 443, 445, 139, 3389, 8080, 21, 23, 53, 5900, 8443];

/** "22,80,1000-1010" → [22,80,1000,...]; "yaygın" → yaygın portlar */
function parsePorts(spec) {
  const s = String(spec || '').trim();
  if (!s || /^(common|yayg[ıi]n)$/i.test(s)) return Object.keys(COMMON_PORTS).map(Number);
  const out = new Set();
  for (const part of s.split(/[,\s]+/).filter(Boolean)) {
    const m = part.match(/^(\d+)(?:-(\d+))?$/);
    if (!m) throw new Error('Geçersiz port: ' + part);
    const a = Number(m[1]); const b = Number(m[2] || m[1]);
    if (a < 1 || b > 65535 || a > b) throw new Error('Geçersiz aralık: ' + part);
    for (let p = a; p <= b; p++) out.add(p);
  }
  return [...out];
}

const ipToInt = ip => ip.split('.').reduce((a, o) => (a << 8) + Number(o), 0) >>> 0;
const intToIp = n => [24, 16, 8, 0].map(s => (n >>> s) & 255).join('.');
const isIPv4 = s => /^(\d{1,3})(\.\d{1,3}){3}$/.test(s) && s.split('.').every(o => Number(o) <= 255);

/** "192.168.1.0/24", "10.0.0.1-50", "10.0.0.1-10.0.0.20", tek IP → IP listesi */
function parseRange(spec) {
  const s = String(spec || '').trim();
  let m;
  if ((m = s.match(/^([\d.]+)\/(\d{1,2})$/)) && isIPv4(m[1])) {
    const bits = Number(m[2]);
    if (bits < 16 || bits > 32) throw new Error('En fazla /16 ağ taranabilir');
    const mask = bits === 0 ? 0 : (~0 << (32 - bits)) >>> 0;
    const base = ipToInt(m[1]) & mask;
    const size = 2 ** (32 - bits);
    const list = [];
    for (let i = 0; i < size; i++) list.push(intToIp(base + i));
    return size > 2 ? list.slice(1, -1) : list; // ağ ve yayın adresi hariç
  }
  if ((m = s.match(/^([\d.]+)-([\d.]+)$/))) {
    const a = ipToInt(m[1]);
    const b = isIPv4(m[2]) ? ipToInt(m[2]) : (a & 0xffffff00) + Number(m[2]);
    if (!isIPv4(m[1]) || b < a) throw new Error('Geçersiz aralık');
    if (b - a > 65535) throw new Error('Aralık çok büyük');
    const list = [];
    for (let i = a; i <= b; i++) list.push(intToIp(i));
    return list;
  }
  if (isIPv4(s)) return [s];
  throw new Error('Örnek: 192.168.1.0/24 veya 192.168.1.1-254');
}

/** TCP bağlantı denemesi: 'open' | 'closed' (RST geldi, host ayakta) | 'filtered' (cevap yok) */
function probe(host, port, timeout) {
  return new Promise(resolve => {
    const s = new net.Socket();
    let done = false;
    const end = r => { if (done) return; done = true; s.destroy(); resolve(r); };
    s.setTimeout(timeout);
    s.once('connect', () => end('open'));
    s.once('timeout', () => end('filtered'));
    s.once('error', e => end(e.code === 'ECONNREFUSED' ? 'closed' : 'filtered'));
    s.connect(port, host);
  });
}

async function pool(items, concurrency, fn, ctl) {
  let i = 0;
  const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (i < items.length && !(ctl && ctl.cancelled)) await fn(items[i++]);
  });
  await Promise.all(workers);
}

/** Port tarama. onResult({port, service}) yalnızca açık portlar için çağrılır. */
async function portScan(host, portSpec, { timeout = 1200, concurrency = 300, onResult, onProgress, ctl } = {}) {
  const ports = parsePorts(portSpec);
  let addr = host;
  if (!isIPv4(host)) {
    try { addr = (await dns.lookup(host, { family: 4 })).address; } catch (_) { throw new Error('Ad çözümlenemedi: ' + host); }
  }
  let done = 0;
  const open = [];
  await pool(ports, concurrency, async port => {
    const r = await probe(addr, port, timeout);
    done++;
    if (r === 'open') { const item = { port, service: COMMON_PORTS[port] || '' }; open.push(item); onResult && onResult(item); }
    if (onProgress && (done % 50 === 0 || done === ports.length)) onProgress(done, ports.length);
  }, ctl);
  return { address: addr, scanned: done, open: open.sort((a, b) => a.port - b.port) };
}

/** Ağ tarama: yaygın portlara TCP ile dokunarak ayaktaki cihazları bulur (ICMP root ister). */
async function netScan(rangeSpec, { timeout = 700, concurrency = 64, onResult, onProgress, ctl, resolveNames = false } = {}) {
  const ips = parseRange(rangeSpec);
  let done = 0;
  const found = [];
  await pool(ips, concurrency, async ip => {
    const results = await Promise.all(DISCOVERY_PORTS.map(p => probe(ip, p, timeout).then(r => [p, r])));
    const alive = results.some(([, r]) => r !== 'filtered');
    done++;
    if (alive) {
      let name = '';
      // Ad çözümleme, taranan IP'leri sistemin DNS sunucusuna sorar; bu yüzden varsayılan kapalı
      if (resolveNames) { try { name = (await dns.reverse(ip))[0] || ''; } catch (_) {} }
      const item = { ip, name, open: results.filter(([, r]) => r === 'open').map(([p]) => p) };
      found.push(item);
      onResult && onResult(item);
    }
    if (onProgress && (done % 8 === 0 || done === ips.length)) onProgress(done, ips.length);
  }, ctl);
  return found.sort((a, b) => ipToInt(a.ip) - ipToInt(b.ip));
}

/** ping / traceroute gibi sistem komutlarını çalıştırır; çıktıyı satır satır verir. */
function runCommand(cmd, args, { onData, ctl } = {}) {
  return new Promise((resolve, reject) => {
    let p;
    try { p = spawn(cmd, args, { env: { ...process.env, LANG: 'C' } }); } catch (e) { return reject(e); }
    if (ctl) ctl.kill = () => { try { p.kill('SIGINT'); } catch (_) {} };
    p.stdout.on('data', d => onData && onData(d.toString()));
    p.stderr.on('data', d => onData && onData(d.toString()));
    p.on('error', e => reject(e.code === 'ENOENT' ? new Error(cmd + ' komutu bulunamadı') : e));
    p.on('close', code => resolve(code));
  });
}

function ping(host, count, opts) {
  if (!/^[\w.:-]+$/.test(host)) return Promise.reject(new Error('Geçersiz adres'));
  const args = Number(count) > 0 ? ['-c', String(count), host] : [host];
  return runCommand('ping', args, opts);
}

function traceroute(host, opts) {
  if (!/^[\w.:-]+$/.test(host)) return Promise.reject(new Error('Geçersiz adres'));
  return runCommand('traceroute', ['-w', '2', '-q', '1', host], opts);
}

/** OpenSSH biçiminde anahtar çifti üretir ve isteğe bağlı olarak dosyaya yazar. */
function generateKey({ type = 'ed25519', bits = 4096, comment = '', passphrase = '', savePath = '' }) {
  const opts = { comment };
  if (type === 'rsa') opts.bits = Number(bits) || 4096;
  if (type === 'ecdsa') opts.bits = Number(bits) || 256;
  if (passphrase) { opts.passphrase = passphrase; opts.cipher = 'aes256-cbc'; }
  const k = sshUtils.generateKeyPairSync(type, opts);
  const pub = k.public.trim() + '\n';
  if (savePath) {
    if (fs.existsSync(savePath)) throw new Error('Dosya zaten var: ' + savePath);
    fs.writeFileSync(savePath, k.private, { mode: 0o600 });
    fs.writeFileSync(savePath + '.pub', pub, { mode: 0o644 });
  }
  return { private: k.private, public: pub, savePath };
}

module.exports = { portScan, netScan, ping, traceroute, generateKey, parsePorts, parseRange, COMMON_PORTS };
