// ~/.ssh/config okuyucusu (OpenSSH kuralları: ilk bulunan değer geçerlidir, Host desenleri, Include)
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

const MULTI = new Set(['identityfile', 'localforward', 'remoteforward', 'dynamicforward', 'certificatefile']);

function expandTilde(p) { return String(p || '').replace(/^~(?=\/|$)/, os.homedir()); }

function globToRe(g) {
  return new RegExp('^' + g.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.') + '$', 'i');
}

/** Host satırındaki desen listesi bu ada uyuyor mu? (! ile olumsuzlama) */
function hostMatches(patterns, host) {
  let ok = false;
  for (const raw of patterns) {
    const neg = raw.startsWith('!');
    const re = globToRe(neg ? raw.slice(1) : raw);
    if (re.test(host)) { if (neg) return false; ok = true; }
  }
  return ok;
}

function tokenize(line) {
  const out = [];
  const re = /"([^"]*)"|(\S+)/g;
  let m;
  while ((m = re.exec(line))) out.push(m[1] !== undefined ? m[1] : m[2]);
  return out;
}

/** Dosyayı (ve Include edilenleri) blok listesine çevirir: [{ patterns, opts: [[key, value]] }] */
function parseFile(file, depth = 0, blocks = [{ patterns: ['*'], opts: [], global: true }]) {
  if (depth > 8) return blocks;
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch (_) { return blocks; }
  let cur = blocks[blocks.length - 1];
  for (let line of text.split(/\r?\n/)) {
    line = line.trim();
    if (!line || line.startsWith('#')) continue;
    const m = line.match(/^(\S+?)\s*(?:=\s*|\s+)(.*)$/);
    if (!m) continue;
    const key = m[1].toLowerCase();
    const rest = m[2].trim();
    if (key === 'host') {
      cur = { patterns: tokenize(rest), opts: [] };
      blocks.push(cur);
    } else if (key === 'match') {
      // Match blokları desteklenmez: içindeki ayarları yok saymak için boş desenli blok aç
      cur = { patterns: [], opts: [], match: true };
      blocks.push(cur);
    } else if (key === 'include') {
      for (const pat of tokenize(rest)) {
        let p = expandTilde(pat);
        if (!path.isAbsolute(p)) p = path.join(os.homedir(), '.ssh', p);
        const dir = path.dirname(p);
        const re = globToRe(path.basename(p));
        let files = [];
        try { files = fs.readdirSync(dir).filter(n => re.test(n)).sort().map(n => path.join(dir, n)); } catch (_) {}
        for (const f of files) {
          // Include edilen dosyadaki ayarlar, bulunduğu bloğun koşuluna tabidir
          const before = blocks.length;
          const sub = [{ patterns: cur.patterns, opts: [], match: cur.match }];
          parseFile(f, depth + 1, sub);
          blocks.push(...sub);
          cur = { patterns: cur.patterns, opts: [], match: cur.match };
          blocks.push(cur);
          void before;
        }
      }
    } else {
      cur.opts.push([key, rest]);
    }
  }
  return blocks;
}

/**
 * Bir host adı için etkili ayarları döner (sadece bizim kullandıklarımız).
 * { hostname, port, user, identityFiles[], proxyJump, proxyCommand, connectTimeout, identitiesOnly, matched: bool }
 */
function resolve(host, file = path.join(os.homedir(), '.ssh', 'config')) {
  const blocks = parseFile(file);
  const res = { identityFiles: [] };
  let matched = false;
  for (const b of blocks) {
    if (b.match || !hostMatches(b.patterns, host)) continue;
    if (!b.global && !b.patterns.every(p => p === '*')) matched = true;
    for (const [k, v] of b.opts) {
      if (MULTI.has(k)) { if (k === 'identityfile') res.identityFiles.push(tokenize(v)[0]); continue; }
      if (k in res) continue; // ilk bulunan değer geçerli
      res[k] = v;
    }
  }
  const out = {
    matched,
    hostname: res.hostname ? res.hostname.replace(/%h/g, host) : host,
    port: res.port ? Number(res.port) : undefined,
    user: res.user ? tokenize(res.user)[0] : undefined,
    proxyJump: res.proxyjump && res.proxyjump.toLowerCase() !== 'none' ? res.proxyjump : undefined,
    proxyCommand: res.proxycommand && res.proxycommand.toLowerCase() !== 'none' ? res.proxycommand : undefined,
    connectTimeout: res.connecttimeout ? Number(res.connecttimeout) : undefined,
    identitiesOnly: /^yes$/i.test(res.identitiesonly || ''),
    identityFiles: [],
  };
  const tokens = (s, user) => s
    .replace(/%%/g, '\0')
    .replace(/%h/g, out.hostname).replace(/%n/g, host).replace(/%p/g, String(out.port || 22))
    .replace(/%r/g, user || out.user || os.userInfo().username).replace(/%u/g, os.userInfo().username)
    .replace(/%d/g, os.homedir()).replace(/\0/g, '%');
  out.identityFiles = res.identityFiles.map(f => expandTilde(tokens(f)));
  out.expand = tokens; // ProxyCommand için (%r kullanıcıya göre)
  return out;
}

/** "user@host:port,host2" → [{user, host, port}] */
function parseJumps(spec) {
  return String(spec || '').split(',').map(s => s.trim()).filter(Boolean).map(s => {
    const m = s.match(/^(?:ssh:\/\/)?(?:([^@]+)@)?(\[[^\]]+\]|[^:]+)(?::(\d+))?$/);
    if (!m) throw new Error('Geçersiz ProxyJump: ' + s);
    return { user: m[1], host: m[2].replace(/^\[|\]$/g, ''), port: m[3] ? Number(m[3]) : undefined };
  });
}

module.exports = { resolve, parseJumps, hostMatches };
