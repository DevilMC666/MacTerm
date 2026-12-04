'use strict';
/* global api, $, $$, storageGet, storageSet, state, refit, editSession, openLocal, setMulti, pasteAll, closeTab, openServers,
   openTunnels, openSettings, openHelp, openPortScan, openNetScan, openPing, openKeygen, setFont, settings, menuItems, menuBelow,
   toolMenuItems, renderToolList, initSessionForm, initSftp, initMultibar, initHome, loadSessions, showHome, sftpOpen */
// Başlangıç: paneller, araç çubuğu, menüler, kısayollar

function showPanel(name, reveal = true) {
  if (reveal && $('#app').classList.contains('no-side')) toggleSidebar();
  $$('.vtab').forEach(v => v.classList.toggle('active', v.dataset.panel === name));
  $$('#side .panel').forEach(p => p.classList.toggle('active', p.dataset.panel === name));
  storageSet('panel', name);
}

function toggleSidebar() {
  const app = $('#app');
  app.classList.toggle('no-side');
  storageSet('sideHidden', app.classList.contains('no-side'));
  requestAnimationFrame(() => state.tabs.forEach(refit));
}

function runAction(act, anchor) {
  switch (act) {
    case 'new-session': return editSession();
    case 'local-terminal': return openLocal();
    case 'close-tab': return state.active && closeTab(state.active);
    case 'toggle-multiexec': return setMulti(!state.multi);
    case 'paste-all': return pasteAll();
    case 'toggle-sidebar': return toggleSidebar();
    case 'servers': return openServers();
    case 'tunnels': return openTunnels();
    case 'settings': return openSettings();
    case 'help': return openHelp();
    case 'font-up': return setFont(settings.fontSize + 1);
    case 'font-down': return setFont(settings.fontSize - 1);
    case 'tool:portscan': return openPortScan();
    case 'tool:netscan': return openNetScan();
    case 'tool:ping': return openPing('ping');
    case 'tool:keygen': return openKeygen();
    case 'tools-menu': return menuBelow(anchor, toolMenuItems());
    case 'sessions-menu': return menuBelow(anchor, menuItems('sessions'));
    case 'view-menu': return menuBelow(anchor, menuItems('view'));
    case 'quit': return window.close();
  }
}

function initChrome() {
  // Araç çubuğu
  $$('#tbar .tb').forEach(b => b.addEventListener('click', () => runAction(b.dataset.act, b)));

  // Metin menüleri (biri açıkken diğerlerinin üzerine gelince geçiş yapar)
  $$('#mbar .mi').forEach(mi => {
    const open = () => { $$('#mbar .mi').forEach(x => x.classList.remove('open')); mi.classList.add('open'); menuBelow(mi, menuItems(mi.dataset.menu)); };
    mi.addEventListener('mousedown', e => { e.preventDefault(); if (mi.classList.contains('open')) { mi.classList.remove('open'); $('#ctxmenu').hidden = true; } else open(); });
    mi.addEventListener('mouseenter', () => { if ($$('#mbar .mi.open').length && !mi.classList.contains('open')) open(); });
  });

  // Sol dikey sekmeler
  $$('.vtab').forEach(v => v.addEventListener('click', () => {
    if (v.classList.contains('active') && !$('#app').classList.contains('no-side')) toggleSidebar();
    else showPanel(v.dataset.panel);
  }));

  // Panel genişliği
  const split = $('#splitter');
  const setW = w => { document.documentElement.style.setProperty('--sidew', Math.max(200, Math.min(700, w)) + 'px'); };
  setW(storageGet('sideW', 320));
  split.addEventListener('mousedown', e => {
    e.preventDefault();
    const startX = e.clientX;
    const startW = $('#side').offsetWidth;
    const mv = ev => setW(startW + ev.clientX - startX);
    const up = () => {
      removeEventListener('mousemove', mv); removeEventListener('mouseup', up);
      storageSet('sideW', $('#side').offsetWidth);
      state.tabs.forEach(refit);
    };
    addEventListener('mousemove', mv); addEventListener('mouseup', up);
  });

  api.onMenu(action => runAction(action));

  // Pencereye bırakılan dosya uygulamayı terk ettirmesin; SFTP paneli dışına bırakılırsa SFTP'yi aç
  document.addEventListener('dragover', e => e.preventDefault());
  document.addEventListener('drop', e => e.preventDefault());

  showPanel(storageGet('panel', 'sessions'), false);
  if (storageGet('sideHidden', false)) toggleSidebar();
}

initChrome();
initSessionForm();
initSftp();
initMultibar();
initHome();
renderToolList();
loadSessions().then(() => { showHome(); sftpOpen(null); });
