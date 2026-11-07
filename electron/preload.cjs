const { contextBridge, ipcRenderer } = require('electron');

/**
 * Minimal, explicit bridge. The renderer only gets what it needs to save a
 * finished export, reveal it in Explorer, read a path chosen from the native
 * menu, and show its own version info. Tidak ada kanal kendali perangkat lain:
 * aplikasi ini berdiri sendiri, tanpa hubungan ke aplikasi Android.
 */
contextBridge.exposeInMainWorld('giga', {
  saveFile: (name, mime, bytes) => ipcRenderer.invoke('giga:save-file', { name, mime, bytes }),
  revealFile: (path) => ipcRenderer.invoke('giga:reveal', path),
  readFile: (path) => ipcRenderer.invoke('giga:read-file', path),
  appInfo: () => ipcRenderer.invoke('giga:app-info'),
  /** Pemisahan vokal dengan model ONNX di proses utama; progres lewat kanal terpisah. */
  separateKaraoke: (left, right, sampleRate, onProgress) => {
    const listener = (_event, update) => onProgress?.(update);
    ipcRenderer.on('giga:karaoke-separation', listener);
    return ipcRenderer
      .invoke('giga:karaoke-separate', { left, right, sampleRate })
      .finally(() => ipcRenderer.removeListener('giga:karaoke-separation', listener));
  },
  onOpenPath: (callback) => {
    const listener = (_event, path) => callback(path);
    ipcRenderer.on('giga:open-path', listener);
    return () => ipcRenderer.removeListener('giga:open-path', listener);
  },
});
