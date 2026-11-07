import { app, BrowserWindow, net, protocol, screen, shell } from 'electron';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { MIME, buildMenu, registerIpc } from './ipc.js';
import { openKaraokeWindow } from './karaoke.js';

/**
 * Main process: window lifecycle, window-state persistence and the `app://`
 * protocol that serves the renderer plus the on-device AI assets.
 *
 * `@imgly/background-removal` does not fetch the ONNX runtime or the model as
 * plain files. It first reads `resources.json` — a manifest that splits every
 * asset into blobs named by a 64-hex hash — and then fetches each blob from
 * `publicPath`, reassembling the bytes itself. Inside Electron those CDN loads
 * are blocked, so both the manifest and the blobs are proxied here, same-origin,
 * and cached on disk. First run needs internet; later runs are offline.
 */

const here = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.join(here, '..');
const distDir = path.join(rootDir, 'dist');
const karaokeDir = path.join(rootDir, 'karaoke-dist');
const preloadPath = path.join(rootDir, 'electron', 'preload.cjs');
const devUrl = process.env.GIGA_DEV_URL;
const isDev = Boolean(devUrl);

const AI_CDN = 'https://staticimgly.com/@imgly/background-removal-data';
/** Asset blobs in `resources.json` are referenced by their 64-hex hash. */
const CHUNK_NAME = /^[a-f0-9]{64}$/i;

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

/**
 * Versions known to publish a data package, used when the build bundled none.
 * 1.5.8 and 1.4.1 are here because older installs ask for `small`/`medium`.
 */
const AI_VERSIONS = ['1.7.0', '1.5.8', '1.4.1'];

/** Base URLs to try for AI assets, best first: the one the build recorded, then known versions. */
async function aiBases(): Promise<string[]> {
  const bundled = await fs
    .readFile(path.join(distDir, 'ai.json'), 'utf8')
    .then((raw) => {
      const parsed = JSON.parse(raw) as { version?: string; base?: string };
      return parsed.base ?? (parsed.version ? `${AI_CDN}/${parsed.version}/dist` : null);
    })
    .catch(() => null);

  const bases = [bundled, ...AI_VERSIONS.map((version) => `${AI_CDN}/${version}/dist`)];
  return [...new Set(bases.filter((value): value is string => Boolean(value)))];
}

const assetHeaders = (contentType: string): Record<string, string> => ({
  'content-type': contentType,
  'cross-origin-resource-policy': 'cross-origin',
  'cache-control': 'public, max-age=31536000, immutable',
});

/**
 * Serve an AI asset (`resources.json` or a chunk blob) from the local cache,
 * downloading and caching it the first time. Fetching happens in the main
 * process, which has no CORS/CORP restrictions.
 */
async function serveAiAsset(relative: string): Promise<Response> {
  if (relative !== 'resources.json' && !CHUNK_NAME.test(relative)) {
    return new Response('Bad AI asset', { status: 400 });
  }

  const cacheDir = path.join(app.getPath('userData'), 'ai-assets');
  const cacheFile = path.join(cacheDir, relative === 'resources.json' ? 'resources.json' : relative);

  try {
    const cached = await fs.readFile(cacheFile);
    return new Response(cached, {
      headers: assetHeaders(relative === 'resources.json' ? 'application/json' : 'application/octet-stream'),
    });
  } catch {
    // Not cached yet.
  }

  const contentType = relative === 'resources.json' ? 'application/json' : 'application/octet-stream';
  let lastStatus = 0;

  for (const base of await aiBases()) {
    try {
      const upstream = await net.fetch(`${base}/${relative}`);
      if (!upstream.ok) {
        lastStatus = upstream.status;
        continue;
      }
      const buffer = new Uint8Array(await upstream.arrayBuffer());
      await fs.mkdir(cacheDir, { recursive: true });
      await fs.writeFile(cacheFile, buffer).catch(() => undefined);
      return new Response(buffer, { headers: assetHeaders(contentType) });
    } catch {
      // Try the next candidate version.
    }
  }

  // Leave a breadcrumb: without one, a missing asset is indistinguishable from a
  // broken manifest when the user only sees the library's error message.
  const bases = await aiBases();
  await fs
    .writeFile(
      path.join(app.getPath('userData'), 'ai-error.log'),
      JSON.stringify({ relative, bases, lastStatus, distDir }, null, 2),
      'utf8',
    )
    .catch(() => undefined);

  return new Response(`AI asset ${relative} tidak tersedia (${lastStatus || 'jaringan'})`, {
    status: 502,
  });
}

function registerAppProtocol(): void {
  protocol.handle('app', async (request) => {
    const url = new URL(request.url);
    const pathname = decodeURIComponent(url.pathname).replace(/^\/+/, '');

    // Karaoke Maker punya build Vite sendiri di karaoke-dist/, di luar dist/
    // supaya `npm run sync` tidak menghapusnya. Penting: `app://karaoke/index.html`
    // menaruh "karaoke" di host, jadi pathname-nya hanya `/index.html` — tanpa
    // memeriksa host, jendela karaoke akan memuat bundle utama.
    const isKaraoke = url.host === 'karaoke' || pathname.startsWith('karaoke/');
    if (isKaraoke) {
      const inner = url.host === 'karaoke' ? pathname : pathname.slice('karaoke/'.length);
      const file = path.normalize(path.join(karaokeDir, inner || 'index.html'));
      if (file === karaokeDir || file.startsWith(karaokeDir + path.sep)) {
        try {
          const data = await fs.readFile(file);
          return new Response(data, {
            headers: {
              'content-type': MIME[path.extname(file).toLowerCase()] ?? 'text/plain; charset=utf-8',
              'cache-control': 'no-store',
            },
          });
        } catch {
          return new Response('Not found', { status: 404 });
        }
      }
      return new Response('Not found', { status: 404 });
    }

    const relative = pathname;
    const target = path.normalize(path.join(distDir, relative || 'index.html'));

    // Bundled files first: `npm run dist` ships resources.json and every blob in
    // dist/, so the AI works with no network at all.
    if (target.startsWith(distDir)) {
      try {
        const data = await fs.readFile(target);
        return new Response(data, {
          headers: {
            'content-type': MIME[path.extname(target).toLowerCase()] ?? 'application/octet-stream',
            // No COOP/COEP: cross-origin isolation would require CORP on every
            // subresource and buys nothing here, since AI assets are same-origin.
            'cross-origin-resource-policy': 'cross-origin',
            'cache-control': 'no-cache',
          },
        });
      } catch {
        // Fall through: maybe it is an AI asset that was not bundled.
      }
    }

    // Fallback for builds made with GIGA_SKIP_AI_ASSETS=1.
    if (relative === 'resources.json' || CHUNK_NAME.test(relative)) {
      return serveAiAsset(relative);
    }

    return new Response('Not found', { status: 404 });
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
    buildMenu(getWindow, isDev, openKaraokeWindow);
    await createWindow();

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) void createWindow();
    });
  });

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit();
  });
}
