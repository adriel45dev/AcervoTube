'use strict';
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('acervo', {
  state: () => ipcRenderer.invoke('app:state'),
  chooseDir: () => ipcRenderer.invoke('settings:chooseDir'),
  openDir: () => ipcRenderer.invoke('settings:openDir'),

  analyze: (url) => ipcRenderer.invoke('yt:analyze', url),

  account: () => ipcRenderer.invoke('account:status'),
  login: () => ipcRenderer.invoke('account:login'),
  logout: () => ipcRenderer.invoke('account:logout'),
  importCookies: () => ipcRenderer.invoke('account:import'),
  download: (videoId, optionId) => ipcRenderer.invoke('dl:start', { videoId, optionId }),
  cancel: (id) => ipcRenderer.invoke('dl:cancel', id),
  dismiss: (id) => ipcRenderer.invoke('dl:dismiss', id),
  onJob: (cb) => ipcRenderer.on('dl:update', (_e, job) => cb(job)),

  library: () => ipcRenderer.invoke('lib:list'),
  open: (id) => ipcRenderer.invoke('lib:open', id),
  reveal: (id) => ipcRenderer.invoke('lib:reveal', id),
  remove: (id, deleteFile) => ipcRenderer.invoke('lib:remove', { id, deleteFile }),
  openYoutube: (videoId) => ipcRenderer.invoke('lib:openYoutube', videoId),
  onLibraryChanged: (cb) => ipcRenderer.on('lib:changed', () => cb()),
});
