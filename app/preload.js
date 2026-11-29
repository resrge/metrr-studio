// The only bridge between the UI and the main process.
const { contextBridge, ipcRenderer, webUtils } = require('electron');

contextBridge.exposeInMainWorld('studio', {
  init: () => ipcRenderer.invoke('app:init'),
  listDisplays: () => ipcRenderer.invoke('displays:list'),
  saveCollection: (collection) => ipcRenderer.invoke('collection:save', collection),
  setCollection: (json) => ipcRenderer.invoke('engine:set-collection', json),
  setHotkeys: (list) => ipcRenderer.invoke('hotkeys:set', list),
  chatJoin: (channel) => ipcRenderer.invoke('chat:join', channel),
  playSound: (file, volume) => ipcRenderer.invoke('sound:play', file, volume),
  stopSounds: () => ipcRenderer.invoke('sound:stop'),
  soundsPlaying: () => ipcRenderer.invoke('sound:playing'),
  exitApp: () => ipcRenderer.invoke('app:exit'),
  remoteGet: () => ipcRenderer.invoke('remote:get'),
  remoteConfigure: (patch) => ipcRenderer.invoke('remote:configure', patch),
  installStreamDeck: () => ipcRenderer.invoke('remote:install-streamdeck'),
  onRemoteStatus: (fn) => ipcRenderer.on('remote:status', (_e, st) => fn(st)),
  remoteState: (json) => ipcRenderer.send('remote:state', json),
  onRemoteCommand: (fn) =>
    ipcRenderer.on('remote:command', async (_e, { id, cmd }) => {
      try {
        const result = await fn(cmd);
        ipcRenderer.send('remote:reply', { id, ok: true, result: result ?? null });
      } catch (err) {
        ipcRenderer.send('remote:reply', { id, ok: false, error: String(err?.message || err) });
      }
    }),
  onExiting: (fn) => ipcRenderer.on('app:exiting', (_e, info) => fn(info)),
  onExitStep: (fn) => ipcRenderer.on('app:exit-step', (_e, st) => fn(st)),
  onFlush: (fn) =>
    ipcRenderer.on('app:flush', async () => {
      try {
        await fn();
      } finally {
        ipcRenderer.send('app:flushed');
      }
    }),
  pathForFile: (file) => webUtils.getPathForFile(file),
  onChatMessage: (fn) => ipcRenderer.on('chat:message', (_e, m) => fn(m)),
  onChatStatus: (fn) => ipcRenderer.on('chat:status', (_e, s) => fn(s)),
  onHotkey: (fn) => ipcRenderer.on('hotkey', (_e, ids) => fn(ids)),
  listCameras: () => ipcRenderer.invoke('cameras:list'),
  listAudioDevices: () => ipcRenderer.invoke('audio:devices'),
  listAudioApps: () => ipcRenderer.invoke('audio:apps'),
  setAudio: (json) => ipcRenderer.invoke('audio:set', json),
  audioLevels: () => ipcRenderer.invoke('audio:levels'),
  status: () => ipcRenderer.invoke('engine:status'),
  updateSettings: (patch) => ipcRenderer.invoke('settings:update', patch),

  startRecording: () => ipcRenderer.invoke('record:start'),
  stopRecording: () => ipcRenderer.invoke('record:stop'),
  startStream: () => ipcRenderer.invoke('stream:start'),
  stopStream: () => ipcRenderer.invoke('stream:stop'),
  startVerticalStream: () => ipcRenderer.invoke('vstream:start'),
  stopVerticalStream: () => ipcRenderer.invoke('vstream:stop'),
  startVerticalRecording: () => ipcRenderer.invoke('vrecord:start'),
  stopVerticalRecording: () => ipcRenderer.invoke('vrecord:stop'),
  checkShader: (code) => ipcRenderer.invoke('shader:check', code),
  infoStatus: () => ipcRenderer.invoke('info:status'),
  infoSignIn: (platform) => ipcRenderer.invoke('info:signin', platform),
  infoCancel: () => ipcRenderer.invoke('info:cancel'),
  infoSignOut: () => ipcRenderer.invoke('info:signout'),
  infoGet: () => ipcRenderer.invoke('info:get'),
  infoUpdate: (patch) => ipcRenderer.invoke('info:update', patch),
  infoSearch: (q) => ipcRenderer.invoke('info:search', q),
  onInfoChanged: (callback) => {
    const listener = (_event, msg) => callback(msg);
    ipcRenderer.on('info:changed', listener);
    return () => ipcRenderer.removeListener('info:changed', listener);
  },
  setStreamBitrate: (kbps) => ipcRenderer.invoke('stream:set-bitrate', kbps),
  listEncoders: () => ipcRenderer.invoke('encoders:list'),
  saveScreenshot: () => ipcRenderer.invoke('screenshot:save'),

  pickImage: () => ipcRenderer.invoke('dialog:image'),
  pickFiles: (kind, multi = false) => ipcRenderer.invoke('dialog:open', kind, multi),
  listWindows: () => ipcRenderer.invoke('windows:list'),
  listFonts: () => ipcRenderer.invoke('fonts:list'),
  chooseOutputDir: () => ipcRenderer.invoke('output:choose'),
  openOutputDir: () => ipcRenderer.invoke('output:open'),
  revealFile: (file) => ipcRenderer.invoke('output:reveal', file),

  about: () => ipcRenderer.invoke('app:about'),
  openSite: () => ipcRenderer.invoke('app:open-site'),
  openLogs: () => ipcRenderer.invoke('app:open-logs'),
  bugReport: () => ipcRenderer.invoke('app:bug-report'),
  saveReport: (text) => ipcRenderer.invoke('app:save-report', text),
  vaultSnapshots: () => ipcRenderer.invoke('vault:snapshots'),
  vaultSnapshotNow: (label) => ipcRenderer.invoke('vault:snapshot-now', label),
  obsCollections: () => ipcRenderer.invoke('import:obs-list'),
  obsBrowse: () => ipcRenderer.invoke('import:obs-browse'),
  pickFolder: () => ipcRenderer.invoke('import:pick-folder'),
  obsImport: (file, options) => ipcRenderer.invoke('import:obs-run', file, options),
  vaultRestoreSnapshot: (name) => ipcRenderer.invoke('vault:restore-snapshot', name),
  vaultOpen: () => ipcRenderer.invoke('vault:open'),
  vaultExport: (sceneIds) => ipcRenderer.invoke('vault:export', sceneIds),
  vaultImport: () => ipcRenderer.invoke('vault:import'),
  onVaultRestored: (callback) => {
    const listener = (_event, report) => callback(report);
    ipcRenderer.on('vault:restored', listener);
    return () => ipcRenderer.removeListener('vault:restored', listener);
  },
  refreshBrowser: (id) => ipcRenderer.invoke('browser:refresh', id),
  interactBrowser: (id) => ipcRenderer.invoke('browser:interact', id),
  browserInput: (id, event) => ipcRenderer.invoke('browser:input', id, event),
  onBrowserFrame: (callback) => {
    const listener = (_event, frame) => callback(frame);
    ipcRenderer.on('browser:frame', listener);
    return () => ipcRenderer.removeListener('browser:frame', listener);
  },
  updateState: () => ipcRenderer.invoke('update:state'),
  checkForUpdates: () => ipcRenderer.invoke('update:check'),
  installUpdate: () => ipcRenderer.invoke('update:install'),
  onUpdateState: (callback) => {
    const listener = (_event, st) => callback(st);
    ipcRenderer.on('update:state', listener);
    return () => ipcRenderer.removeListener('update:state', listener);
  },
  onPreviewFrame: (callback) => {
    const listener = (_event, frame) => callback(frame);
    ipcRenderer.on('preview:frame', listener);
    return () => ipcRenderer.removeListener('preview:frame', listener);
  },
});
