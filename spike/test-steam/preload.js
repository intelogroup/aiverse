'use strict';
const { contextBridge, ipcRenderer } = require('electron');
const inv = (ch) => (...a) => ipcRenderer.invoke(ch, ...a);
const api = {
  getEnv: inv('env:get'),
  sample: inv('sample'),
  achievement: (name, action) => ipcRenderer.invoke('steam:achievement', { name, action }),
  overlay: inv('steam:overlay'),
  saveJson: inv('save-json'),
  saveBin: inv('save-bin'),
  copy: inv('copy'),
  reveal: inv('reveal'),
  setConfig: inv('set-config'),
  macMic: inv('mac-mic'),
  quit: inv('quit'),
  latency: inv('latency:run'),
  onLatencyProgress: (cb) => ipcRenderer.on('latency:progress', (_e, m) => cb(m)),
};
if (process.contextIsolated) contextBridge.exposeInMainWorld('spike', api);
else window.spike = api;
