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
  openRecordings: () => ipcRenderer.invoke('recordings:open'),
  remuxRecordings: (files) => ipcRenderer.invoke('recordings:remux', files),
  onRemuxProgress: (callback) => {
    const listener = (_event, msg) => callback(msg);
    ipcRenderer.on('recordings:remux-progress', listener);
    return () => ipcRenderer.removeListener('recordings:remux-progress', listener);
  },
  appMetrics: () => ipcRenderer.invoke('app:metrics'),
  // 0.19: profiles, setup wizard, projectors
  profileSwitch: (id) => ipcRenderer.invoke('profile:switch', id),
  profileCreate: (name) => ipcRenderer.invoke('profile:create', name),
  profileRename: (id, name) => ipcRenderer.invoke('profile:rename', id, name),
  profileDelete: (id) => ipcRenderer.invoke('profile:delete', id),
  bandwidthTest: (key) => ipcRenderer.invoke('wizard:bandwidth', key),
  projectorDisplays: () => ipcRenderer.invoke('projector:displays'),
  openProjector: (kind, displayId) => ipcRenderer.invoke('projector:open', kind, displayId),
  // 0.18: replay buffer and extra stream destinations
  replayStart: () => ipcRenderer.invoke('replay:start'),
  virtualCamStart: () => ipcRenderer.invoke('virtualcam:start'),
  virtualCamStop: () => ipcRenderer.invoke('virtualcam:stop'),
  virtualCamInstall: () => ipcRenderer.invoke('virtualcam:install'),
  replayStop: () => ipcRenderer.invoke('replay:stop'),
  replaySave: (source) => ipcRenderer.invoke('replay:save', source),
  // Live captions (0.23)
  vstList: () => ipcRenderer.invoke('vst:list'),
  vstStatus: () => ipcRenderer.invoke('vst:status'),
  vstOpen: (id) => ipcRenderer.invoke('vst:open', id),
  vstParams: (id) => ipcRenderer.invoke('vst:params', id),
  vstSetParam: (id, param, value) => ipcRenderer.invoke('vst:set-param', id, param, value),
  vstState: (id) => ipcRenderer.invoke('vst:state', id),
  vstAddFolder: () => ipcRenderer.invoke('vst:add-folder'),
  onVstStatus: (fn) => ipcRenderer.on('vst:status', (_e, list) => fn(list)),
  onVstState: (fn) => ipcRenderer.on('vst:state', (_e, msg) => fn(msg)),
  captionsStatus: () => ipcRenderer.invoke('captions:status'),
  captionsDownload: () => ipcRenderer.invoke('captions:download'),
  onCaptionsProgress: (fn) => ipcRenderer.on('captions:progress', (_e, st) => fn(st)),
  onCaptionsError: (fn) => ipcRenderer.on('captions:error', (_e, err) => fn(err)),
  // Save Clip (0.23)
  saveClip: (opts) => ipcRenderer.invoke('clip:save', opts),
  clipFolder: () => ipcRenderer.invoke('clip:folder'),
  chooseClipFolder: () => ipcRenderer.invoke('clip:choose-folder'),
  showClipFolder: () => ipcRenderer.invoke('clip:show-folder'),
  onClipSaved: (fn) => ipcRenderer.on('clip:saved', (_e, clip) => fn(clip)),
  replayOpenCutline: (file) => ipcRenderer.invoke('replay:open-cutline', file),
  destinationStart: (id) => ipcRenderer.invoke('destination:start', id),
  destinationStop: (id) => ipcRenderer.invoke('destination:stop', id),
  // Community (0.17): chat, alerts, events, goals, subathon
  multiviewState: (st) => ipcRenderer.send('multiview:state', st),
  onMultiviewProjectors: (callback) => ipcRenderer.on('multiview:projectors', (_e, n) => callback(n)),
  community: {
    snapshot: () => ipcRenderer.invoke('community:snapshot'),
    config: (cfg) => ipcRenderer.invoke('community:config', cfg),
    send: (text, replyTo, platform) => ipcRenderer.invoke('community:send', text, replyTo, platform),
    deleteMessage: (id, platform) => ipcRenderer.invoke('community:delete', id, platform),
    ban: (userId, seconds, reason, platform) => ipcRenderer.invoke('community:ban', userId, seconds, reason, platform),
    popOut: () => ipcRenderer.invoke('chat:popout'),
    test: (type) => ipcRenderer.invoke('community:test', type),
    replay: (id) => ipcRenderer.invoke('community:replay', id),
    skip: () => ipcRenderer.invoke('community:skip'),
    subathon: (action, seconds) => ipcRenderer.invoke('community:subathon', action, seconds),
    clearEvents: () => ipcRenderer.invoke('community:clear-events'),
    on: (callback) => {
      const channels = ['community:status', 'community:message', 'community:clear', 'community:emotes', 'community:look', 'community:pronoun', 'community:event', 'community:alert', 'community:counts', 'community:subathon'];
      const listeners = channels.map((ch) => {
        const l = (_e, data) => callback(ch, data);
        ipcRenderer.on(ch, l);
        return [ch, l];
      });
      return () => listeners.forEach(([ch, l]) => ipcRenderer.removeListener(ch, l));
    },
  },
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
  listEncoderDevices: () => ipcRenderer.invoke('encoders:devices'),
  encoderLoad: () => ipcRenderer.invoke('encoders:load'),
  onEncoderLoad: (fn) => ipcRenderer.on('encoder:load', (_e, list) => fn(list)),
  onEncoderGuard: (fn) => ipcRenderer.on('encoder:guard', (_e, msg) => fn(msg)),
  saveScreenshot: () => ipcRenderer.invoke('screenshot:save'),

  pickImage: () => ipcRenderer.invoke('dialog:image'),
  strataList: () => ipcRenderer.invoke('strata:list'),
  strataPrepare: (id) => ipcRenderer.invoke('strata:prepare', id),
  strataEdit: (id) => ipcRenderer.invoke('strata:edit', id),
  onStrataLinks: (fn) => ipcRenderer.on('strata:links', (_e, list) => fn(list)),
  // The stream restarting by itself without Dual Format / Enhanced Broadcasting (0.22.1).
  onStreamRestarting: (fn) => ipcRenderer.on('stream:restarting', (_e, info) => fn(info)),
  onStreamRestarted: (fn) => ipcRenderer.on('stream:restarted', (_e, info) => fn(info)),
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
  updateResult: () => ipcRenderer.invoke('update:result'),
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

// macOS menu bar: Edit → Undo / Copy / Paste… outside a text box act like the same keys pressed in
// the studio (undo the scene change, copy the selected item…), so one set of shortcuts serves both.
ipcRenderer.on('menu:key', (_e, { key, shift }) => {
  const target = document.activeElement || document.body;
  target.dispatchEvent(new KeyboardEvent('keydown', { key, code: `Key${key.toUpperCase()}`, metaKey: true, shiftKey: Boolean(shift), bubbles: true, cancelable: true }));
});

