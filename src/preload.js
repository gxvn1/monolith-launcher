'use strict';

const { contextBridge, ipcRenderer } = require('electron');

// Explicit allow-list rather than exposing ipcRenderer: the renderer runs
// remote-ish content (our own HTML, but still) and should not be able to
// invoke arbitrary main-process channels.
contextBridge.exposeInMainWorld('monolith', {
  getConfig: () => ipcRenderer.invoke('config:get'),
  setConfig: (patch) => ipcRenderer.invoke('config:set', patch),
  resetConfig: () => ipcRenderer.invoke('config:reset'),
  appVersion: () => ipcRenderer.invoke('app:version'),
  openModFolder: () => ipcRenderer.invoke('mod:open'),

  validateKey: (key) => ipcRenderer.invoke('key:validate', key),
  checkUpdate: () => ipcRenderer.invoke('update:check'),
  installUpdate: () => ipcRenderer.invoke('update:install'),

  play: () => ipcRenderer.invoke('play'),
  launch: () => ipcRenderer.invoke('game:launch'),
  browseGame: () => ipcRenderer.invoke('game:browse'),
  detectGame: () => ipcRenderer.invoke('game:detect'),

  onStatus: (fn) => ipcRenderer.on('status', (_, msg) => fn(msg)),

  selfUpdate: {
    state: () => ipcRenderer.invoke('selfupdate:state'),
    check: () => ipcRenderer.invoke('selfupdate:check'),
    install: () => ipcRenderer.invoke('selfupdate:install'),
    onChange: (fn) => ipcRenderer.on('selfupdate', (_, s) => fn(s)),
  },
});
