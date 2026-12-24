/**
 * Secure preload bridge for the primary Dorabora UI renderer (`contextIsolation: true`).
 */
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('doraboraBridge', {
  invoke(command, args = {}) {
    return ipcRenderer.invoke(`dorabora:${command}`, args);
  },
  send(command, args = {}) {
    ipcRenderer.send(`dorabora:${command}`, args);
  },
  on(eventName, callback) {
    const channel = `dorabora-event:${eventName}`;
    const handler = (_event, payload) => callback(payload);
    ipcRenderer.on(channel, handler);
    return () => {
      ipcRenderer.removeListener(channel, handler);
    };
  },
});
