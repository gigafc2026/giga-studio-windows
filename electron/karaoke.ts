import { BrowserWindow, dialog, shell } from 'electron';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Jendela "Karaoke Maker".
 *
 * Halaman ini punya build Vite sendiri (`karaoke-dist/`) dan tinggal di luar
 * `dist/`, sehingga `npm run sync` — yang menimpa `src/`, `public/`, dan
 * `index.html` — tidak pernah menghapusnya. Seluruh pemrosesan media terjadi di
 * renderer; jendela ini hanya butuh preload untuk dialog "Simpan sebagai".
 */

const here = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.join(here, '..');
const preloadPath = path.join(rootDir, 'electron', 'preload.cjs');
const karaokeIndex = path.join(rootDir, 'karaoke-dist', 'index.html');

let karaokeWindow: BrowserWindow | null = null;

export function openKaraokeWindow(): void {
  if (karaokeWindow && !karaokeWindow.isDestroyed()) {
    if (karaokeWindow.isMinimized()) karaokeWindow.restore();
    karaokeWindow.focus();
    return;
  }

  // A checkout that was never built (`npm run build:karaoke`) would otherwise
  // open an empty window showing a bare "Not found" page.
  if (!existsSync(karaokeIndex)) {
    dialog.showErrorBox(
      'Karaoke Maker belum dibangun',
      `Halaman Karaoke Maker tidak ditemukan di ${path.dirname(karaokeIndex)}.\n\n` +
        'Jalankan "npm run build:karaoke" (atau "npm run build") lalu buka menu ini lagi.',
    );
    return;
  }

  karaokeWindow = new BrowserWindow({
    width: 1180,
    height: 860,
    minWidth: 980,
    minHeight: 680,
    backgroundColor: '#07070c',
    title: 'Karaoke Maker',
    webPreferences: {
      preload: preloadPath,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
    },
  });

  karaokeWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) void shell.openExternal(url);
    return { action: 'deny' };
  });

  karaokeWindow.on('closed', () => {
    karaokeWindow = null;
  });

  void karaokeWindow.loadURL('app://karaoke/index.html');
}
