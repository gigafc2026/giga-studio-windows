/**
 * Bagian `window.giga` yang dipakai jendela Karaoke Maker. Preload
 * (`electron/preload.cjs`) yang menyuntikkannya; di luar Electron nilainya
 * undefined dan halaman jatuh ke unduhan biasa.
 */
export type GigaDesktopSaveResult = {
  saved: boolean;
  path?: string;
  error?: string;
};

export type GigaDesktopBridge = {
  saveFile(name: string, mime: string, bytes: Uint8Array): Promise<GigaDesktopSaveResult>;
  revealFile(path: string): Promise<void>;
};

declare global {
  interface Window {
    giga?: GigaDesktopBridge;
  }
}
