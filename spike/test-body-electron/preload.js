'use strict';
const { contextBridge, ipcRenderer } = require('electron');
// MessagePort handed over by the main process: forward it into the page (standard Electron pattern with contextIsolation).
ipcRenderer.on('port', (e) => window.postMessage('spike-port', '*', e.ports));
contextBridge.exposeInMainWorld('spike', {
  onConfig: (cb) => ipcRenderer.on('config', (_e, c) => cb(c)),
  send: (m) => ipcRenderer.send('cmd', m),                       // relay mode
  onMsg: (cb) => ipcRenderer.on('msg', (_e, m) => cb(m)),         // relay mode
  done: (r) => ipcRenderer.send('done', r),
});
