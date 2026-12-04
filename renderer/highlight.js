'use strict';
// Sözdizimi renklendirme: sunucudan gelen düz metne (zaten renkli olmayan kısımlara) ANSI renkleri ekler.
// Kaçış dizilerine dokunmaz, uygulamanın kendi renklendirdiği metni (ls --color, renkli istemler) bozmaz,
// tam ekran programlarda (vim, top, less) devre dışı kalır.

const C = {
  red: '\x1b[31m', redB: '\x1b[1;31m', green: '\x1b[32m', greenB: '\x1b[1;32m', yellow: '\x1b[33m', yellowB: '\x1b[1;33m',
  blue: '\x1b[94m', blueB: '\x1b[1;94m', magenta: '\x1b[35m', magentaB: '\x1b[1;35m', cyan: '\x1b[36m', cyanB: '\x1b[1;36m',
  gray: '\x1b[90m', ul: '\x1b[4;94m',
};
const RESET = '\x1b[22;24;39m'; // yalnızca bizim eklediklerimizi geri al

// Kural: [ad, regex kaynağı (yakalama grubu YOK, sadece (?:...)), renk]
const RULES = {
  generic: [
    ['url', String.raw`\bhttps?://[^\s'"<>]+`, C.ul],
    ['error', String.raw`\b(?:errors?|failed|failures?|fail|fatal|denied|refused|invalid|critical|crit|emerg(?:ency)?|alert|panic|timed?[ -]?out|unreachable|not found|no such \w+|cannot|can't|unable|corrupt(?:ed)?|segfault|exception|aborted|killed|rejected|hata|başarısız|reddedildi)\b`, C.redB],
    ['warn', String.raw`\b(?:warn(?:ing|ings)?|deprecated|retry(?:ing)?|degraded|notice|uyarı)\b`, C.yellowB],
    ['ok', String.raw`\b(?:ok|okay|success(?:ful(?:ly)?)?|succeeded|passed|completed?|done|accepted|established|listening|başarılı|tamam)\b`, C.greenB],
    ['mac', String.raw`\b(?:[0-9a-f]{2}[:-]){5}[0-9a-f]{2}\b|\b[0-9a-f]{4}\.[0-9a-f]{4}\.[0-9a-f]{4}\b`, C.cyan],
    ['ipv4', String.raw`\b(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)(?:\/\d{1,2})?(?::\d{1,5})?\b`, C.magenta],
    ['ipv6', String.raw`\b(?:[0-9a-f]{1,4}:){3,7}[0-9a-f]{1,4}\b|\bfe80::[0-9a-f:]+\b`, C.magenta],
  ],
  linux: [
    ['root', String.raw`\broot\b`, C.redB],
    ['sudo', String.raw`\bsudo\b`, C.yellow],
    ['level-err', String.raw`\b(?:ERR|ERROR|CRIT|CRITICAL|EMERG|ALERT|SEVERE)\b`, C.redB],
    ['level-info', String.raw`\b(?:INFO)\b`, C.green],
    ['level-debug', String.raw`\b(?:DEBUG|TRACE)\b`, C.gray],
    ['svc-ok', String.raw`\bactive \(running\)|\benabled\b`, C.greenB],
    ['svc-off', String.raw`\binactive \(dead\)|\bdisabled\b`, C.yellow],
    ['perm', String.raw`(?:^|(?<=\s))[-dlcbps][rwxsStT-]{9}[.+@]?(?=\s)`, C.yellow],
    ['path', String.raw`(?<![\w/~.-])(?:/(?:etc|var|usr|opt|home|root|tmp|dev|proc|sys|srv|mnt|bin|sbin|lib|boot|run)(?:/[\w.@%+-]+)*/?)`, C.blue],
  ],
  cisco: [
    ['syslog-crit', String.raw`%[A-Z0-9_]+-[0-3]-[A-Z0-9_]+`, C.redB],
    ['syslog-warn', String.raw`%[A-Z0-9_]+-4-[A-Z0-9_]+`, C.yellowB],
    ['syslog', String.raw`%[A-Z0-9_]+-[5-7]-[A-Z0-9_]+`, C.cyanB],
    ['prompt', String.raw`^[\w.-]+(?:\([\w./-]+\))?[#>](?=\s|$)`, C.blueB],
    ['iface', String.raw`\b(?:(?:Hundred|Forty|TwentyFive|Ten|Two)?Gig(?:abit)?E(?:thernet)?|FastEthernet|Ethernet|Port-channel|Vlan|Loopback|Tunnel|Serial|Management|mgmt|BDI|Bundle-Ether|ge-|xe-|et-|ae|irb|Hu|Fo|Twe|Te|Gi|Fa|Eth|Po|Vl|Lo|Tu|Se)\d+(?:\/\d+)*(?:[.:]\d+)?\b`, C.cyan],
    ['down', String.raw`\b(?:administratively down|err-disabled|notconnect|not connected|down|disabled|shutdown|blocking|BLK|inactive|suspended|deleted|idle|init|lowerlayerdown)\b`, C.redB],
    ['up', String.raw`\b(?:up|connected|forwarding|FWD|full|enabled|active|established|reachable)\b`, C.greenB],
    ['deny', String.raw`\bdeny\b`, C.red],
    ['permit', String.raw`\bpermit\b`, C.green],
    ['cfg', String.raw`^\s*(?:no |)(?:interface|router|ip|ipv6|vlan|hostname|switchport|spanning-tree|access-list|route-map|prefix-list|line|username|enable|logging|snmp-server|ntp|aaa|crypto|description|channel-group|standby|vrrp|banner|neighbor|network|redistribute|service|class-map|policy-map|object-group|nat|set|vrf|feature)\b`, C.yellow],
    ['bang', String.raw`^!.*$`, C.gray],
  ],
};

// Profil → kullanılacak kural grupları
const PROFILES = {
  auto: ['cisco', 'linux', 'generic'],
  linux: ['linux', 'generic'],
  cisco: ['cisco', 'generic'],
  generic: ['generic'],
  off: [],
};
const PROFILE_LABELS = {
  auto: 'Otomatik (Linux + Cisco + genel)',
  linux: 'Linux / Unix',
  cisco: 'Cisco / ağ cihazı',
  generic: 'Sadece genel (hata, uyarı, IP…)',
  off: 'Kapalı',
};

const compiled = {};
function compile(profile) {
  if (compiled[profile]) return compiled[profile];
  const rules = (PROFILES[profile] || []).flatMap(g => RULES[g]);
  if (!rules.length) return (compiled[profile] = null);
  const re = new RegExp(rules.map(([, src]) => `(${src})`).join('|'), 'gim');
  return (compiled[profile] = { re, colors: rules.map(([, , c]) => c) });
}

/** Düz metin parçasını renklendir */
function colorize(text, profile) {
  const c = compile(profile);
  if (!c || !text) return text;
  c.re.lastIndex = 0;
  let out = '';
  let last = 0;
  let m;
  while ((m = c.re.exec(text))) {
    if (!m[0]) { c.re.lastIndex++; continue; }
    let gi = 1;
    while (gi < m.length && m[gi] === undefined) gi++;
    out += text.slice(last, m.index) + c.colors[gi - 1] + m[0] + RESET;
    last = m.index + m[0].length;
  }
  return last ? out + text.slice(last) : text;
}

/**
 * Akış işlemcisi: her sekmenin kendi örneği vardır.
 * write(data) → renklendirilmiş veriyi sink'e verir. Parça sınırında bölünen
 * kaçış dizilerini ve kelimeleri kısa süre bekletip bir sonraki parçayla birleştirir.
 */
class Highlighter {
  constructor(sink, { profile = 'auto', isAltScreen = () => false } = {}) {
    this.sink = sink;
    this.profile = profile;
    this.isAltScreen = isAltScreen;
    this.pending = '';
    this.timer = null;
    this.styled = false; // uygulama kendi rengini/biçimini açtı mı?
  }

  setProfile(p) { this.profile = p; }

  write(data) {
    if (this.profile === 'off' && !this.pending) { this.track(data); this.sink(data); return; }
    let s = this.pending + data;
    this.pending = '';
    clearTimeout(this.timer);
    // Sonda yarım kalmış kaçış dizisi → bekle
    const esc = s.lastIndexOf('\x1b');
    if (esc >= 0 && !this.complete(s, esc)) { this.pending = s.slice(esc); s = s.slice(0, esc); }
    // Büyük çıktıda sonda yarım kalan kelime/IP → kısa süre bekle (yazarken tek karakterleri bekletmez)
    else if (data.length > 8) {
      const m = s.match(/[^\s\x1b]{1,64}$/);
      if (m && m.index > 0) { this.pending = m[0]; s = s.slice(0, m.index); }
    }
    if (this.pending) this.timer = setTimeout(() => { const p = this.pending; this.pending = ''; this.sink(this.process(p)); }, 8);
    if (s) this.sink(this.process(s));
  }

  /** s[i] == ESC; dizi tamam mı? */
  complete(s, i) {
    const n = s[i + 1];
    if (n === undefined) return false;
    if (n === '[') return /^\x1b\[[0-?]*[ -/]*[@-~]/.test(s.slice(i));
    if (n === ']' || n === 'P' || n === '_' || n === '^') return /\x07|\x1b\\/.test(s.slice(i + 2));
    if ('()*+-./#%'.includes(n)) return s[i + 2] !== undefined;
    return true;
  }

  /** SGR durumunu izle: uygulama renk/biçim açtıysa o metne dokunma */
  trackSgr(params) {
    const ps = params === '' ? ['0'] : params.split(/[;:]/);
    for (let i = 0; i < ps.length; i++) {
      const p = Number(ps[i] || 0);
      if (p === 0) this.styled = false;
      else if ([22, 23, 24, 25, 27, 28, 29, 39, 49, 59].includes(p)) { /* kapatma kodları: durumu değiştirmez */ }
      else { this.styled = true; if (p === 38 || p === 48) i += ps[i + 1] === '5' ? 2 : 4; }
    }
  }

  track(s) {
    const re = /\x1b\[([0-9;:]*)m/g;
    let m;
    while ((m = re.exec(s))) this.trackSgr(m[1]);
  }

  process(s) {
    const alt = this.isAltScreen();
    // Metin ve kaçış dizilerine ayır
    const re = /\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[P_^][^\x1b]*\x1b\\|[()*+\-./#%].|.)/g;
    let out = '';
    let last = 0;
    let m;
    while ((m = re.exec(s))) {
      if (m.index > last) out += this.text(s.slice(last, m.index), alt);
      const seq = m[0];
      const sgr = /^\x1b\[([0-9;:]*)m$/.exec(seq);
      if (sgr) this.trackSgr(sgr[1]);
      out += seq;
      last = m.index + seq.length;
    }
    if (last < s.length) out += this.text(s.slice(last), alt);
    return out;
  }

  text(t, alt) {
    if (alt || this.styled || this.profile === 'off') return t;
    return colorize(t, this.profile);
  }
}

window.Highlighter = Highlighter;
window.HL_PROFILE_LABELS = PROFILE_LABELS;
window.hlColorize = colorize;
