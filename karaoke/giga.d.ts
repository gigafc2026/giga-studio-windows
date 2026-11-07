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

export type GigaSeparationUpdate = {
  /** `download` = model AI sedang diunduh (sekali saja), `separate` = pemrosesan. */
  phase: 'download' | 'separate';
  done: number;
  total: number;
};

export type GigaSeparationResult = {
  ok: boolean;
  instrumental?: Float32Array;
  sampleRate?: number;
  error?: string;
};

export type GigaDesktopBridge = {
  saveFile(name: string, mime: string, bytes: Uint8Array): Promise<GigaDesktopSaveResult>;
  revealFile(path: string): Promise<void>;
  /**
   * Pisahkan vokal memakai model htdemucs ONNX di proses utama. Hasilnya
   * instrumen mono; kanal kanan tetap memakai audio asli utuh.
   */
  separateKaraoke?(
    left: Float32Array,
    right: Float32Array,
    sampleRate: number,
    onProgress?: (update: GigaSeparationUpdate) => void,
  ): Promise<GigaSeparationResult>;
};

declare global {
  interface Window {
    giga?: GigaDesktopBridge;
  }
}
