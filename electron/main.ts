import { app, BrowserWindow, net, protocol, screen, shell } from 'electron';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { MIME, buildMenu, registerIpc } from './ipc.js';

/**
 * Main process: window lifecycle, window-state persistence and the `app://`
 * protocol that serves the built renderer plus the on-device AI assets.
 *
 * Everything the AI needs is same-origin here: `dist/onnxruntime-web` holds the
 * ONNX runtime, and `/models/<name>` is proxied from the IMG.LY CDN once and then
 * cached on disk. That removes the cross-origin load that used to fail with
 * "no available backend found" inside Electron.
 */

const here = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.join(here, '..');
const distDir = path.join(rootDir, 'dist');
const preloadPath = path.join(rootDir, 'electron', 'preload.cjs');
const devUrl = process.env.GIGA_DEV_URL;
const isDev = Boolean(devUrl);

const AI_CDN = 'https://staticimgly.com/@imgly/background-removal-data';

protocol.registerSchemesAsPrivileged([
  {
    scheme: 'app',
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      corsEnabled: true,
      stream: true,
    },
  },
]);

let mainWindow: BrowserWindow | null = null;
const getWindow = () => mainWindow;

type WindowState = { width: number; height: number; x?: number; y?: number; maximized?: boolean };

const stateFile = () => path.join(app.getPath('userData'), 'window-state.json');

async function readWindowState(): Promise<WindowState> {
  try {
    const parsed = JSON.parse(await fs.readFile(stateFile(), 'utf8')) as WindowState;
    if (typeof parsed.width !== 'number' || typeof parsed.height !== 'number') throw new Error('bad');
    return parsed;
  } catch {
    return { width: 1440, height: 900 };
  }
}

async function writeWindowState(window: BrowserWindow): Promise<void> {
  if (window.isDestroyed()) return;
  const bounds = window.isMaximized() ? window.getNormalBounds() : window.getBounds();
  try {
    await fs.mkdir(path.dirname(stateFile()), { recursive: true });
    await fs.writeFile(
      stateFile(),
      JSON.stringify({ ...bounds, maximized: window.isMaximized() }),
      'utf8',
    );
  } catch {
    // Losing the window position is not worth surfacing to the user.
  }
}

/* ------------------------------------------------------------------ */
/* AI assets                                                           */
/* ------------------------------------------------------------------ */

type AiMeta = { version?: string };

async function aiVersion(): Promise<string | null> {
  try {
    const meta = JSON.parse(await fs.readFile(path.join(distDir, 'ai.json'), 'utf8')) as AiMeta;
    return meta.version ?? null;
  } catch {
    return null;
  }
}

function modelResponse(data: Uint8Array): Response {
  return new Response(data, {
    headers: {
      'content-type': 'application/octet-stream',
      'cross-origin-resource-policy': 'cross-origin',
      'cache-control': 'public, max-age=31536000, immutable',
    },
  });
}

/**
 * `/models/<name>` — serve from the on-disk cache, otherwise download the blob
 * from the IMG.LY CDN and cache it. Doing the fetch in the main process avoids
 * CORS/COEP entirely and makes later runs work offline.
 */
async function serveModel(name: string): Promise<Response> {
  if (!/^[a-z0-9._-]+$/i.test(name)) return new Response('Bad model name', { status: 400 });

  const cacheDir = path.join(app.getPath('userData'), 'ai-models');
  const cacheFile = path.join(cacheDir, name);
  try {
    return modelResponse(await fs.readFile(cacheFile));
  } catch {
    // Not cached yet.
  }

  const version = await aiVersion();
  if (!version) return new Response('AI metadata missing (dist/ai.json)', { status: 500 });

  try {
    const upstream = await net.fetch(`${AI_CDN}/${version}/dist/models/${name}`);
    if (!upstream.ok) return new Response(`Model fetch failed (${upstream.status})`, { status: 502 });
    const buffer = new Uint8Array(await upstream.arrayBuffer());
    await fs.mkdir(cacheDir, { recursive: true });
    await fs.writeFile(cacheFile, buffer).catch(() => undefined);
    return modelResponse(buffer);
  } catch (error) {
    const message = error instanceof Error ? error.message : 'unknown error';
    return new Response(`Model fetch failed: ${message}`, { status: 502 });
  }
}

function registerAppProtocol(): void {
  protocol.handle('app', async (request) => {
    const relative = decodeURIComponent(new URL(request.url).pathname).replace(/^\/+/, '');

    if (relative.startsWith('models/')) {
      return serveModel(relative.slice('models/'.length));
    }

    const target = path.normalize(path.join(distDir, relative || 'index.html'));
    if (!target.startsWith(distDir)) return new Response('Forbidden', { status: 403 });

    try {
      const data = await fs.readFile(target);
      return new Response(data, {
        headers: {
          'content-type': MIME[path.extname(target).toLowerCase()] ?? 'application/octet-stream',
          // No COOP/COEP on purpose: cross-origin isolation would require CORP on
          // every subresource and is incompatible with the wasm loader's blob
          // workers; the AI assets are same-origin, so it buys nothing here.
          'cross-origin-resource-policy': 'cross-origin',
          'cache-control': 'no-cache',
        },
      });
    } catch {
      return new Response('Not found', { status: 404 });
    }
  });
}

/* ------------------------------------------------------------------ */
/* Window                                                              */
/* ------------------------------------------------------------------ */

async function createWindow(): Promise<void> {
  const state = await readWindowState();
  // Keep the window inside the visible work area: a size restored from a larger
  // monitor would otherwise open half off-screen and look broken.
  const workArea = screen.getPrimaryDisplay().workAreaSize;
  const width = Math.min(state.width, Math.max(1100, workArea.width - 80));
  const height = Math.min(state.height, Math.max(720, workArea.height - 80));
  const maxX = Math.max(0, workArea.width - width);
  const maxY = Math.max(0, workArea.height - height);
  const x = typeof state.x === 'number' ? Math.min(Math.max(state.x, 0), maxX) : undefined;
  const y = typeof state.y === 'number' ? Math.min(Math.max(state.y, 0), maxY) : undefined;

  const window = new BrowserWindow({
    width,
    height,
    x,
    y,
    minWidth: 1100,
    minHeight: 720,
    backgroundColor: '#0b0b12',
    title: 'Giga Studio',
    show: false,
    webPreferences: {
      preload: preloadPath,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
      spellcheck: false,
    },
  });

  mainWindow = window;
  if (state.maximized) window.maximize();
  window.once('ready-to-show', () => window.show());

  window.webContents.setWindowOpenHandler(({ url }) => {
    void shell.openExternal(url);
    return { action: 'deny' };
  });

  const remember = () => void writeWindowState(window);
  window.on('resize', remember);
  window.on('move', remember);
  window.on('maximize', remember);
  window.on('unmaximize', remember);
  window.on('close', remember);
  window.on('closed', () => {
    mainWindow = null;
  });

  if (devUrl) {
    await window.loadURL(devUrl);
    window.webContents.openDevTools({ mode: 'detach' });
  } else {
    await window.loadURL('app://bundle/index.html');
  }
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (!mainWindow) return;
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.focus();
  });

  app.commandLine.appendSwitch('enable-unsafe-webgpu');

  app.whenReady().then(async () => {
    registerAppProtocol();
    registerIpc(getWindow);
    buildMenu(getWindow, isDev);
    await createWindow();

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) void createWindow();
    });
  });

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit();
  });
}
