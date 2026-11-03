import { app, BrowserWindow, protocol, screen, session, shell } from 'electron';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { MIME, buildMenu, registerIpc } from './ipc.js';

/**
 * Main process: window lifecycle, window-state persistence and the `app://`
 * protocol that serves the built renderer.
 *
 * The renderer is served from a custom scheme instead of `file://` so responses
 * can carry explicit headers and the URL stays a normal, secure origin.
 */

const here = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.join(here, '..');
const distDir = path.join(rootDir, 'dist');
const preloadPath = path.join(rootDir, 'electron', 'preload.cjs');
const devUrl = process.env.GIGA_DEV_URL;
const isDev = Boolean(devUrl);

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

function registerAppProtocol(): void {
  protocol.handle('app', async (request) => {
    const relative = decodeURIComponent(new URL(request.url).pathname).replace(/^\/+/, '');
    const target = path.normalize(path.join(distDir, relative || 'index.html'));
    if (!target.startsWith(distDir)) return new Response('Forbidden', { status: 403 });

    try {
      const data = await fs.readFile(target);
      return new Response(data, {
        headers: {
          'content-type': MIME[path.extname(target).toLowerCase()] ?? 'application/octet-stream',
          // No COOP/COEP: cross-origin isolation would also apply to ONNX
          // Runtime's wasm loader, which the library fetches from the IMG.LY
          // CDN; under COEP that load is blocked and InferenceSession fails with
          // "no available backend found". Without isolation ORT runs WASM
          // single-threaded — the same trade-off the Android build makes.
          'cross-origin-resource-policy': 'cross-origin',
          'cache-control': 'no-cache',
        },
      });
    } catch {
      return new Response('Not found', { status: 404 });
    }
  });
}

/**
 * `@imgly/background-removal` resolves the ONNX runtime from its CDN
 * (`https://staticimgly.com/.../onnxruntime-web/ort-wasm-simd-threaded.jsep.*`).
 * Redirecting those requests to the bundled copies would be ideal, but Electron
 * refuses to redirect a network request to a custom scheme, so the fallback is
 * to let the CDN load happen (see registerAppProtocol: no COEP header is sent,
 * which is what used to block it).
 */
async function routeOrtAssets(): Promise<void> {
  const assets = await fs.readdir(path.join(distDir, 'assets')).catch(() => [] as string[]);
  const local = (extension: string) => {
    const file = assets.find(
      (name) => name.startsWith('ort-wasm-simd-threaded') && name.endsWith(extension),
    );
    return file ? `app://bundle/assets/${file}` : null;
  };
  const wasm = local('.wasm');
  const mjs = local('.mjs');
  if (!wasm || !mjs) return;

  session.defaultSession.webRequest.onBeforeRequest({ urls: ['*://*/*ort-wasm*'] }, (details, callback) => {
    if (details.url.startsWith('app://')) return callback({});
    const target = details.url.endsWith('.mjs') ? mjs : wasm;
    callback({ redirectURL: target });
  });
}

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
    await routeOrtAssets();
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
