/**
 * Secure preload bridge for the primary TSTFAASAOPWSW UI renderer (`contextIsolation: true`).
 */
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('tstBridge', {
  invoke(command, args = {}) {
    return ipcRenderer.invoke(`tst:${command}`, args);
  },
  send(command, args = {}) {
    ipcRenderer.send(`tst:${command}`, args);
  },
  on(eventName, callback) {
    const channel = `tst-event:${eventName}`;
    const handler = (_event, payload) => callback(payload);
    ipcRenderer.on(channel, handler);
    return () => {
      ipcRenderer.removeListener(channel, handler);
    };
  },
});
