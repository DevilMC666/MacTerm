// Yerel terminal. Native modül (node-pty) kullanmamak için gerçek bir PTY'yi küçük bir
// Python yardımcısıyla açar; Python yoksa macOS'un `script` komutuna düşer.
'use strict';

const { spawn, execFileSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const { EventEmitter } = require('events');

const PY_HELPER = `
import os, pty, sys, select, fcntl, termios, struct
shell, rows, cols, cwd = sys.argv[1], int(sys.argv[2]), int(sys.argv[3]), sys.argv[4]
pid, fd = pty.fork()
if pid == 0:
    try: os.chdir(cwd)
    except Exception: pass
    os.environ['TERM'] = 'xterm-256color'
    os.environ['COLORTERM'] = 'truecolor'
    os.execvp(shell, [shell, '-l'])
def setsize(r, c):
    try: fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack('HHHH', r, c, 0, 0))
    except Exception: pass
setsize(rows, cols)
watch = [0, fd, 3]
ctlbuf = b''
while True:
    try: r, _, _ = select.select(watch, [], [])
    except InterruptedError: continue
    if fd in r:
        try: data = os.read(fd, 65536)
        except OSError: break
        if not data: break
        os.write(1, data)
    if 0 in r:
        data = os.read(0, 65536)
        if not data: break
        while data:
            n = os.write(fd, data); data = data[n:]
    if 3 in r:
        d = os.read(3, 1024)
        if not d: watch.remove(3); continue
        ctlbuf += d
        while b'\\n' in ctlbuf:
            line, ctlbuf = ctlbuf.split(b'\\n', 1)
            try:
                a, b = line.split()
                setsize(int(a), int(b))
            except Exception: pass
try: os.kill(pid, 9)
except Exception: pass
`;

let cachedPython;
function findPython() {
  if (cachedPython !== undefined) return cachedPython;
  const candidates = ['/opt/homebrew/bin/python3', '/usr/local/bin/python3'];
  // macOS'ta /usr/bin/python3 sadece Command Line Tools kuruluysa gerçek; değilse kurulum penceresi açar
  if (process.platform !== 'darwin') candidates.unshift('/usr/bin/python3');
  else {
    try { execFileSync('/usr/bin/xcode-select', ['-p'], { stdio: 'ignore' }); candidates.push('/usr/bin/python3'); } catch (_) {}
  }
  cachedPython = candidates.find(p => fs.existsSync(p)) || null;
  return cachedPython;
}

class LocalShells extends EventEmitter {
  constructor() { super(); this.procs = new Map(); }

  start(tabId, { cols = 120, rows = 32 } = {}) {
    const shell = process.env.SHELL || (process.platform === 'darwin' ? '/bin/zsh' : '/bin/bash');
    const cwd = os.homedir();
    const py = findPython();
    let p;
    if (py) {
      p = spawn(py, ['-c', PY_HELPER, shell, String(rows), String(cols), cwd], {
        stdio: ['pipe', 'pipe', 'pipe', 'pipe'], cwd, env: { ...process.env, TERM: 'xterm-256color' },
      });
      p.mode = 'pty';
    } else if (process.platform === 'darwin') {
      // Yedek: `script` de gerçek bir PTY açar ama pencere boyutunu güncelleyemez
      p = spawn('/usr/bin/script', ['-q', '/dev/null', shell, '-l'], { cwd, env: { ...process.env, TERM: 'xterm-256color', COLUMNS: String(cols), LINES: String(rows) } });
      p.mode = 'script';
    } else {
      throw new Error('Yerel terminal için python3 gerekli');
    }
    this.procs.set(tabId, p);
    p.stdout.on('data', d => this.emit('data', tabId, d.toString('utf8')));
    p.stderr.on('data', d => this.emit('data', tabId, d.toString('utf8')));
    p.on('close', () => { if (this.procs.get(tabId) === p) { this.procs.delete(tabId); this.emit('close', tabId); } });
    p.on('error', e => this.emit('data', tabId, `\r\n${e.message}\r\n`));
    return { mode: p.mode };
  }

  has(tabId) { return this.procs.has(tabId); }
  write(tabId, data) { const p = this.procs.get(tabId); if (p && p.stdin.writable) p.stdin.write(data); }
  resize(tabId, cols, rows) {
    const p = this.procs.get(tabId);
    if (p && p.mode === 'pty' && p.stdio[3] && p.stdio[3].writable) p.stdio[3].write(`${rows} ${cols}\n`);
  }
  kill(tabId) {
    const p = this.procs.get(tabId);
    if (!p) return;
    this.procs.delete(tabId);
    try { p.kill('SIGHUP'); } catch (_) {}
    setTimeout(() => { try { p.kill('SIGKILL'); } catch (_) {} }, 500);
    this.emit('close', tabId);
  }
  killAll() { for (const id of [...this.procs.keys()]) this.kill(id); }
}

module.exports = { LocalShells, findPython };
