// The pop-out chat window: the same community feed and actions as the main window's chat panel.
const { contextBridge, ipcRenderer } = require('electron');

const CHANNELS = ['community:status', 'community:message', 'community:clear', 'community:emotes', 'community:look', 'community:pronoun'];

contextBridge.exposeInMainWorld('chatWindow', {
  community: {
    snapshot: () => ipcRenderer.invoke('community:snapshot'),
    config: (cfg) => ipcRenderer.invoke('community:config', cfg),
    send: (text, replyTo, platform) => ipcRenderer.invoke('community:send', text, replyTo, platform),
    deleteMessage: (id, platform) => ipcRenderer.invoke('community:delete', id, platform),
    ban: (userId, seconds, reason, platform) => ipcRenderer.invoke('community:ban', userId, seconds, reason, platform),
    on: (callback) => {
      for (const ch of CHANNELS) ipcRenderer.on(ch, (_e, data) => callback(ch, data));
    },
  },
  pin: (on) => ipcRenderer.invoke('chat:pin', on),
});
