import { app, BrowserWindow, Menu, dialog, ipcMain, shell } from 'electron';
import { promises as fs } from 'node:fs';
import path from 'node:path';

import { separateWithModel } from './demucs-host.js';

/**
 * Native menu, IPC handlers and the extension → MIME table.
 *
 * Everything here is Windows/desktop glue: the renderer is the shared Giga
 * Studio app and keeps doing all the media work.
 */

/** Extension → MIME map (also used by the `app://` protocol handler). */
export const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.wasm': 'application/wasm',
  '.woff2': 'font/woff2',
  '.avif': 'image/avif',
  '.mp4': 'video/mp4',
  '.m4v': 'video/mp4',
  '.webm': 'video/webm',
  '.mov': 'video/quicktime',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
};

const FILTERS = {
  image: [{ name: 'Gambar', extensions: ['jpg', 'jpeg', 'png', 'webp', 'avif'] }],
  video: [{ name: 'Video', extensions: ['mp4', 'webm', 'mov', 'm4v'] }],
  audio: [{ name: 'Audio', extensions: ['mp3', 'wav'] }],
} as const;

type MediaKind = keyof typeof FILTERS;

function filtersForName(name: string, mime: string): Electron.FileFilter[] {
  const ext = path.extname(name).replace('.', '').toLowerCase();
  const label = mime.startsWith('image/')
    ? 'Gambar'
    : mime.startsWith('video/')
      ? 'Video'
      : mime.startsWith('audio/')
        ? 'Audio'
        : 'Berkas';
  return [
    { name: label, extensions: [ext || 'bin'] },
    { name: 'Semua berkas', extensions: ['*'] },
  ];
}

export function registerIpc(getWindow: () => BrowserWindow | null): void {
  ipcMain.handle(
    'giga:save-file',
    async (
      _event,
      payload: { name: string; mime: string; bytes: Uint8Array },
    ): Promise<{ saved: boolean; path?: string; error?: string }> => {
      const { name, mime, bytes } = payload ?? ({} as typeof payload);
      if (!name || !bytes) return { saved: false, error: 'Berkas hasil ekspor tidak valid.' };

      const options: Electron.SaveDialogOptions = {
        title: 'Simpan hasil',
        defaultPath: path.join(app.getPath('downloads'), name),
        filters: filtersForName(name, mime ?? ''),
      };
      const window = getWindow();
      const result = window
        ? await dialog.showSaveDialog(window, options)
        : await dialog.showSaveDialog(options);
      if (result.canceled || !result.filePath) return { saved: false };

      try {
        await fs.writeFile(result.filePath, Buffer.from(bytes));
        return { saved: true, path: result.filePath };
      } catch (error) {
        return {
          saved: false,
          error: error instanceof Error ? error.message : 'Gagal menulis berkas.',
        };
      }
    },
  );

  ipcMain.handle('giga:reveal', async (_event, filePath: string): Promise<void> => {
    if (typeof filePath === 'string' && filePath) shell.showItemInFolder(filePath);
  });

  ipcMain.handle('giga:read-file', async (_event, filePath: string) => {
    try {
      const data = await fs.readFile(filePath);
      return {
        path: filePath,
        name: path.basename(filePath),
        mime: MIME[path.extname(filePath).toLowerCase()] ?? '',
        bytes: new Uint8Array(data),
      };
    } catch {
      return null;
    }
  });

  ipcMain.handle(
    'giga:karaoke-separate',
    async (
      event,
      payload: { left: Float32Array; right: Float32Array; sampleRate: number },
    ): Promise<{ ok: boolean; instrumental?: Float32Array; sampleRate?: number; error?: string }> => {
      const { left, right, sampleRate } = payload ?? ({} as typeof payload);
      if (!left || !right || !sampleRate) return { ok: false, error: 'Data audio tidak valid.' };

      try {
        const result = await separateWithModel(left, right, sampleRate, (update) => {
          if (!event.sender.isDestroyed()) event.sender.send('giga:karaoke-separation', update);
        });
        return {
          ok: true,
          instrumental: new Float32Array(result.instrumental),
          sampleRate: result.sampleRate,
        };
      } catch (error) {
        return { ok: false, error: error instanceof Error ? error.message : String(error) };
      }
    },
  );

  ipcMain.handle('giga:app-info', () => ({
    version: app.getVersion(),
    electron: process.versions.electron,
    chrome: process.versions.chrome,
  }));
}

async function pickAndSend(kind: MediaKind, getWindow: () => BrowserWindow | null): Promise<void> {
  const window = getWindow();
  if (!window) return;
  const result = await dialog.showOpenDialog(window, {
    title: 'Buka berkas media',
    properties: ['openFile'],
    filters: FILTERS[kind].map((filter) => ({ ...filter, extensions: [...filter.extensions] })),
  });
  if (!result.canceled && result.filePaths[0]) {
    window.webContents.send('giga:open-path', result.filePaths[0]);
  }
}

export function buildMenu(
  getWindow: () => BrowserWindow | null,
  isDev: boolean,
  openKaraoke: () => void,
): void {
  const template: Electron.MenuItemConstructorOptions[] = [
    {
      label: 'Berkas',
      submenu: [
        {
          label: 'Buka gambar…',
          accelerator: 'CmdOrCtrl+O',
          click: () => void pickAndSend('image', getWindow),
        },
        {
          label: 'Buka video…',
          accelerator: 'CmdOrCtrl+Shift+O',
          click: () => void pickAndSend('video', getWindow),
        },
        {
          label: 'Buka audio…',
          accelerator: 'CmdOrCtrl+Alt+O',
          click: () => void pickAndSend('audio', getWindow),
        },
        { type: 'separator' },
        {
          label: 'Karaoke Maker…',
          accelerator: 'CmdOrCtrl+K',
          click: () => openKaraoke(),
        },
        { type: 'separator' },
        { role: 'quit', label: 'Keluar' },
      ],
    },
    {
      label: 'Edit',
      submenu: [
        { role: 'undo', label: 'Urungkan' },
        { role: 'redo', label: 'Ulangi' },
        { type: 'separator' },
        { role: 'cut', label: 'Potong' },
        { role: 'copy', label: 'Salin' },
        { role: 'paste', label: 'Tempel' },
        { role: 'selectAll', label: 'Pilih semua' },
      ],
    },
    {
      label: 'Tampilan',
      submenu: [
        { role: 'resetZoom', label: 'Ukuran normal' },
        { role: 'zoomIn', label: 'Perbesar' },
        { role: 'zoomOut', label: 'Perkecil' },
        { type: 'separator' },
        { role: 'togglefullscreen', label: 'Layar penuh' },
        ...(isDev
          ? ([
              { type: 'separator' },
              { role: 'reload', label: 'Muat ulang' },
              { role: 'toggleDevTools', label: 'Alat pengembang' },
            ] as Electron.MenuItemConstructorOptions[])
          : []),
      ],
    },
    {
      label: 'Bantuan',
      submenu: [
        {
          label: 'Tentang Giga Studio',
          click: () => {
            const options: Electron.MessageBoxOptions = {
              type: 'info',
              title: 'Tentang Giga Studio',
              message: `Giga Studio ${app.getVersion()}`,
              detail:
                'Editor foto, video & audio dengan AI yang berjalan di perangkat.\n\n' +
                `Electron ${process.versions.electron} · Chromium ${process.versions.chrome}\n` +
                'Tidak ada berkas yang diunggah ke server.',
              buttons: ['Tutup'],
            };
            const window = getWindow();
            if (window) void dialog.showMessageBox(window, options);
            else void dialog.showMessageBox(options);
          },
        },
      ],
    },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}
