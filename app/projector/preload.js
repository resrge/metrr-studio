// Projector windows: just frames in, and close / fullscreen out.
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('projector', {
  onFrame: (callback) => ipcRenderer.on('projector:frame', (_e, frame) => callback(frame)),
  onMultiviewState: (callback) => ipcRenderer.on('projector:mvstate', (_e, st) => callback(st)),
  close: () => ipcRenderer.send('projector:close'),
  toggleFullscreen: () => ipcRenderer.send('projector:fullscreen'),
});
