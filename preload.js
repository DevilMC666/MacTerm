'use strict';

const { contextBridge, ipcRenderer, webUtils } = require('electron');

const call = async (ch, ...args) => {
  const r = await ipcRenderer.invoke(ch, ...args);
  if (!r.ok) { const e = new Error(r.error); e.code = r.code; throw e; }
  return r.value;
};
const on = ch => cb => ipcRenderer.on(ch, (_e, ...a) => cb(...a));

contextBridge.exposeInMainWorld('api', {
  platform: process.platform,
  info: () => call('app:info'),
  readClipboard: () => call('clipboard:read'),
  writeClipboard: text => call('clipboard:write', text),
  pickDir: (title, def) => call('dialog:pickDir', title, def),
  sessions: {
    list: () => call('sessions:list'),
    save: s => call('sessions:save', s),
    remove: id => call('sessions:delete', id),
    forgetHost: (host, port) => call('sessions:forgetHost', host, port),
    pickKey: () => call('dialog:pickKey'),
  },
  ssh: {
    connect: (tabId, sessionId, cols, rows, overrides) => call('ssh:connect', tabId, sessionId, cols, rows, overrides),
    resolve: sessionId => call('ssh:resolve', sessionId),
    onPrompt: on('ssh:prompt'),
    answerPrompt: (reqId, answers) => call('ssh:prompt-answer', reqId, answers),
    startLocal: (tabId, cols, rows) => call('local:start', tabId, cols, rows),
    openSerial: (tabId, sessionId) => call('serial:open', tabId, sessionId),
    sendBreak: tabId => call('serial:break', tabId),
    listSerial: () => call('serial:list'),
    write: (tabId, data) => ipcRenderer.send('ssh:write', tabId, data),
    resize: (tabId, cols, rows) => ipcRenderer.send('ssh:resize', tabId, cols, rows),
    disconnect: tabId => ipcRenderer.send('ssh:disconnect', tabId),
    broadcast: (tabIds, data) => call('ssh:broadcast', tabIds, data),
    onData: on('ssh:data'),
    onClose: on('ssh:close'),
  },
  sftp: {
    home: (tabId, p) => call('sftp:home', tabId, p),
    list: (tabId, dir) => call('sftp:list', tabId, dir),
    mkdir: (tabId, p) => call('sftp:mkdir', tabId, p),
    rename: (tabId, a, b) => call('sftp:rename', tabId, a, b),
    remove: (tabId, p, isDir) => call('sftp:remove', tabId, p, isDir),
    chmod: (tabId, p, mode) => call('sftp:chmod', tabId, p, mode),
    readText: (tabId, p) => call('sftp:readText', tabId, p),
    writeText: (tabId, p, t) => call('sftp:writeText', tabId, p, t),
    download: (tabId, items) => call('sftp:download', tabId, items),
    upload: (tabId, remoteDir, localPaths) => call('sftp:upload', tabId, remoteDir, localPaths),
    cancel: id => call('xfer:cancel', id),
    onTransfer: on('xfer:update'),
  },
  tunnels: {
    list: () => call('tunnels:list'),
    save: t => call('tunnels:save', t),
    remove: id => call('tunnels:delete', id),
    start: (id, overrides) => call('tunnels:start', id, overrides),
    stop: id => call('tunnels:stop', id),
    onStatus: on('tunnel:status'),
    onLog: on('tunnel:log'),
  },
  servers: {
    list: () => call('servers:list'),
    start: (kind, cfg) => call('servers:start', kind, cfg),
    stop: kind => call('servers:stop', kind),
    onLog: on('server:log'),
    onStatus: on('server:status'),
  },
  tools: {
    portscan: (job, host, ports, timeout) => call('tool:portscan', job, host, ports, timeout),
    netscan: (job, range, resolveNames) => call('tool:netscan', job, range, resolveNames),
    ping: (job, host, count) => call('tool:ping', job, host, count),
    traceroute: (job, host) => call('tool:traceroute', job, host),
    keygen: opts => call('tool:keygen', opts),
    cancel: job => call('tool:cancel', job),
    onEvent: on('tool:event'),
  },
  // Finder'dan sürüklenen dosyanın gerçek yolunu al
  pathForFile: file => webUtils.getPathForFile(file),
  onMenu: on('menu'),
});
