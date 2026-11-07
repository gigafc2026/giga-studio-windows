import { BrowserWindow, app, ipcMain, shell } from 'electron';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Sisi orang tua (aplikasi Windows): klien relay + jendela "Pemantauan Keluarga".
 *
 * Semua data pemantauan masuk lewat relay yang sama dengan aplikasi anak; tidak
 * ada koneksi langsung ke perangkat. Handler di sini hanya meneruskan perintah
 * dan menyimpan salinan aktivitas terakhir supaya jendela master bisa dibuka
 * ulang tanpa kehilangan konteks.
 *
 * Catatan desain: fitur ini sengaja transparan. Aplikasi anak menampilkan
 * notifikasi tetap dan halaman "Tentang" yang menyebut pemantauan; perintah
 * kamera dan tangkapan layar memunculkan permintaan yang terlihat di perangkat
 * anak. Itu juga satu-satunya cara yang didukung Android 14+.
 */

const here = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.join(here, '..');
const preloadPath = path.join(rootDir, 'electron', 'preload.cjs');

type FamilyDevice = {
  id: string;
  name: string;
  platform: string;
  lastSeen: number;
  online: boolean;
};

type FamilyEvent = {
  seq: number;
  at: number;
  deviceId: string;
  kind: string;
  payload: unknown;
};

type Config = { relayUrl: string; familyKey: string };

const MAX_EVENTS = 300;
const POLL_MS = 4000;

let config: Config = { relayUrl: '', familyKey: '' };
let devices: FamilyDevice[] = [];
let events: FamilyEvent[] = [];
let lastSeq = 0;
let error: string | null = null;
let masterWindow: BrowserWindow | null = null;
let pollTimer: NodeJS.Timeout | null = null;
let polling = false;

const configFile = () => path.join(app.getPath('userData'), 'family.json');
const isConfigured = () => Boolean(config.relayUrl && config.familyKey);

async function loadConfig(): Promise<void> {
  try {
    const parsed = JSON.parse(await fs.readFile(configFile(), 'utf8')) as Partial<Config>;
    config = {
      relayUrl: typeof parsed.relayUrl === 'string' ? parsed.relayUrl : '',
      familyKey: typeof parsed.familyKey === 'string' ? parsed.familyKey : '',
    };
  } catch {
    // Belum pernah diatur.
  }
}

async function saveConfig(): Promise<void> {
  await fs.mkdir(path.dirname(configFile()), { recursive: true });
  await fs.writeFile(configFile(), JSON.stringify(config, null, 2), 'utf8');
}

async function call<T>(pathname: string, init?: RequestInit): Promise<T> {
  if (!isConfigured()) throw new Error('Relay belum diatur. Isi alamat relay dan kunci keluarga.');
  const url = `${config.relayUrl.replace(/\/+$/, '')}${pathname}`;
  const response = await fetch(url, {
    ...init,
    headers: {
      'content-type': 'application/json',
      'x-family-key': config.familyKey,
      ...(init?.headers ?? {}),
    },
  });
  const text = await response.text();
  const body = text ? (JSON.parse(text) as Record<string, unknown>) : {};
  if (!response.ok) {
    throw new Error(typeof body.error === 'string' ? body.error : `Relay menjawab ${response.status}`);
  }
  return body as T;
}

function snapshot() {
  return {
    configured: isConfigured(),
    relayUrl: config.relayUrl,
    hasKey: Boolean(config.familyKey),
    devices,
    events,
    error,
  };
}

function broadcast(): void {
  const payload = snapshot();
  for (const window of BrowserWindow.getAllWindows()) {
    if (!window.isDestroyed()) window.webContents.send('family:update', payload);
  }
}

async function pollOnce(): Promise<void> {
  if (polling || !isConfigured()) return;
  polling = true;
  try {
    const [devicePage, eventPage] = await Promise.all([
      call<{ devices: FamilyDevice[] }>('/api/devices'),
      call<{ seq: number; events: FamilyEvent[] }>(`/api/events?after=${lastSeq}`),
    ]);
    devices = devicePage.devices ?? [];
    if (eventPage.events?.length) {
      events = [...events, ...eventPage.events].slice(-MAX_EVENTS);
    }
    lastSeq = Math.max(lastSeq, eventPage.seq ?? 0);
    error = null;
    broadcast();
  } catch (caught) {
    const message = caught instanceof Error ? caught.message : String(caught);
    if (message !== error) {
      error = message;
      broadcast();
    }
  } finally {
    polling = false;
  }
}

function startPolling(): void {
  if (pollTimer) return;
  void pollOnce();
  pollTimer = setInterval(() => void pollOnce(), POLL_MS);
}

export function openMasterWindow(): void {
  if (masterWindow && !masterWindow.isDestroyed()) {
    if (masterWindow.isMinimized()) masterWindow.restore();
    masterWindow.focus();
    return;
  }

  masterWindow = new BrowserWindow({
    width: 1060,
    height: 780,
    minWidth: 880,
    minHeight: 620,
    backgroundColor: '#0b0b12',
    title: 'Pemantauan Keluarga',
    webPreferences: {
      preload: preloadPath,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
    },
  });

  masterWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) void shell.openExternal(url);
    return { action: 'deny' };
  });

  masterWindow.on('closed', () => {
    masterWindow = null;
  });

  void masterWindow.loadURL('app://master/index.html');
}

export function registerFamily(): void {
  void loadConfig().then(() => {
    if (isConfigured()) startPolling();
  });

  ipcMain.handle('family:snapshot', () => snapshot());

  ipcMain.handle(
    'family:configure',
    async (_event, payload: { relayUrl: string; familyKey: string }) => {
      const relayUrl = String(payload?.relayUrl ?? '').trim().replace(/\/+$/, '');
      const familyKey = String(payload?.familyKey ?? '').trim();
      if (relayUrl && !/^https?:\/\//i.test(relayUrl)) {
        throw new Error('Alamat relay harus diawali http:// atau https://');
      }
      config = { relayUrl, familyKey };
      await saveConfig();
      error = null;
      if (isConfigured()) {
        startPolling();
        await pollOnce();
      }
      broadcast();
      return snapshot();
    },
  );

  ipcMain.handle('family:pair-code', async () => {
    const result = await call<{ code: string; expiresAt: number }>('/api/codes', {
      method: 'POST',
      body: '{}',
    });
    return result;
  });

  ipcMain.handle(
    'family:command',
    async (_event, payload: { deviceId: string; action: string; args?: unknown }) => {
      if (!payload?.deviceId || !payload?.action) throw new Error('Perintah tidak lengkap.');
      const result = await call<{ queued: unknown }>('/api/command', {
        method: 'POST',
        body: JSON.stringify({
          deviceId: payload.deviceId,
          action: payload.action,
          args: payload.args ?? {},
        }),
      });
      return result.queued;
    },
  );
}
