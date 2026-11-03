import { Capacitor } from '@capacitor/core';
import { Directory, Filesystem } from '@capacitor/filesystem';
import { Share } from '@capacitor/share';
import { downloadBlob } from './editor';

export type SaveOutcome = {
  mode: 'download' | 'share' | 'dialog';
  location?: string;
  /** True when the user dismissed the native "Save as" dialog. */
  canceled?: boolean;
  error?: string;
};

/**
 * Export bridge with three backends:
 *
 *  - **Windows desktop (Electron)** — `window.giga` is injected by the preload
 *    script; the finished blob is handed to the main process, which opens a
 *    native "Save as" dialog and writes the file. That is the desktop
 *    replacement for the browser download and the Android share sheet.
 *  - **Android (Capacitor)** — the WebView ignores `blob:` downloads, so the
 *    file is written to the app cache and handed to the system share sheet.
 *  - **Plain browser** — an anchor download.
 */
export function isNativeApp(): boolean {
  return Capacitor.isNativePlatform();
}

export function isDesktopShell(): boolean {
  return typeof window !== 'undefined' && Boolean(window.giga);
}

function blobToBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = String(reader.result ?? '');
      const comma = result.indexOf(',');
      resolve(comma >= 0 ? result.slice(comma + 1) : result);
    };
    reader.onerror = () => reject(reader.error ?? new Error('Gagal membaca berkas.'));
    reader.readAsDataURL(blob);
  });
}

async function saveWithDesktopDialog(blob: Blob, filename: string): Promise<SaveOutcome> {
  const bridge = window.giga;
  if (!bridge) return { mode: 'download' };

  const bytes = new Uint8Array(await blob.arrayBuffer());
  const result = await bridge.saveFile(filename, blob.type || 'application/octet-stream', bytes);

  if (result.error) return { mode: 'dialog', error: result.error };
  if (!result.saved) return { mode: 'dialog', canceled: true };
  return { mode: 'dialog', location: result.path };
}

export async function saveMedia(blob: Blob, filename: string): Promise<SaveOutcome> {
  if (window.giga) return saveWithDesktopDialog(blob, filename);

  if (!isNativeApp()) {
    downloadBlob(blob, filename);
    return { mode: 'download' };
  }

  const data = await blobToBase64(blob);
  const written = await Filesystem.writeFile({
    path: `giga-studio/${filename}`,
    data,
    directory: Directory.Cache,
    recursive: true,
  });

  try {
    await Share.share({
      title: filename,
      dialogTitle: 'Simpan atau bagikan',
      files: [written.uri],
    });
  } catch {
    // The sheet can be dismissed; the file is already cached either way.
  }

  return { mode: 'share', location: written.uri };
}
