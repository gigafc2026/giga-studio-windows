const { contextBridge, ipcRenderer } = require('electron');

/**
 * Minimal, explicit bridge. The renderer only gets what it needs to save a
 * finished export, reveal it in Explorer, read a path chosen from the native
 * menu, show its own version info, and drive the Keluarga master window.
 */
contextBridge.exposeInMainWorld('giga', {
  saveFile: (name, mime, bytes) => ipcRenderer.invoke('giga:save-file', { name, mime, bytes }),
  revealFile: (path) => ipcRenderer.invoke('giga:reveal', path),
  readFile: (path) => ipcRenderer.invoke('giga:read-file', path),
  appInfo: () => ipcRenderer.invoke('giga:app-info'),
  onOpenPath: (callback) => {
    const listener = (_event, path) => callback(path);
    ipcRenderer.on('giga:open-path', listener);
    return () => ipcRenderer.removeListener('giga:open-path', listener);
  },
  family: {
    snapshot: () => ipcRenderer.invoke('family:snapshot'),
    configure: (payload) => ipcRenderer.invoke('family:configure', payload),
    pairCode: () => ipcRenderer.invoke('family:pair-code'),
    command: (deviceId, action, args) =>
      ipcRenderer.invoke('family:command', { deviceId, action, args }),
    onUpdate: (callback) => {
      const listener = (_event, state) => callback(state);
      ipcRenderer.on('family:update', listener);
      return () => ipcRenderer.removeListener('family:update', listener);
    },
  },
});
