export {};

export type GigaDesktopFile = {
  path: string;
  name: string;
  mime: string;
  bytes: Uint8Array;
};

export type GigaDesktopSaveResult = {
  saved: boolean;
  path?: string;
  error?: string;
};

export type GigaDesktopBridge = {
  saveFile(name: string, mime: string, bytes: Uint8Array): Promise<GigaDesktopSaveResult>;
  revealFile(path: string): Promise<void>;
  readFile(path: string): Promise<GigaDesktopFile | null>;
  appInfo(): Promise<{ version: string; electron: string; chrome: string }>;
  onOpenPath(callback: (path: string) => void): () => void;
};

declare global {
  interface Window {
    /** Injected by `electron/preload.cjs`; absent in a plain browser. */
    giga?: GigaDesktopBridge;
  }
}
