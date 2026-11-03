import { copyFile, mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

const AI_CDN = 'https://staticimgly.com/@imgly/background-removal-data';
/** The data package does not publish every library version; try known good ones. */
const FALLBACK_VERSIONS = ['1.7.0', '1.6.0'];

type Chunk = { name: string; offsets: number[] };
type Manifest = Record<string, { chunks: Chunk[] }>;

/** `null` means "this URL does not exist"; a thrown error means "network trouble". */
async function fetchOnce(url: string): Promise<Uint8Array | null> {
  const response = await fetch(url);
  if (response.status === 404) return null;
  if (!response.ok) throw new Error(`HTTP ${response.status} for ${url}`);
  return new Uint8Array(await response.arrayBuffer());
}

async function fetchWithRetry(url: string, attempts = 3): Promise<Uint8Array | null> {
  let lastError: unknown;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      return await fetchOnce(url);
    } catch (error) {
      lastError = error;
      await new Promise((resolve) => setTimeout(resolve, 400 * attempt));
    }
  }
  throw lastError;
}

/**
 * `@imgly/background-removal` fetches `resources.json` from `publicPath` and then
 * reassembles each asset from blobs named by a 64-hex hash. Fetching that at
 * runtime inside Electron is fragile (custom-scheme CORS, COEP, offline), so the
 * manifest and every blob are downloaded here and shipped inside `dist/`.
 *
 * Nothing here may fail the build: a missing or unreachable data package only
 * means the app falls back to the runtime proxy in the main process.
 */
async function bundleAiAssets(): Promise<void> {
  const root = process.cwd();
  const dist = path.join(root, 'dist');
  await mkdir(dist, { recursive: true });

  let installed = '1.7.0';
  try {
    const pkg = JSON.parse(
      await readFile(path.join(root, 'node_modules/@imgly/background-removal/package.json'), 'utf8'),
    ) as { version?: string };
    installed = pkg.version ?? installed;
  } catch {
    // Fall back to the known version below.
  }

  const versions = [...new Set([installed, ...FALLBACK_VERSIONS])];
  const cache = path.join(root, 'node_modules/.cache/giga-ai');

  let manifestText: string | null = null;
  let resolvedVersion: string | null = null;
  let base = '';

  for (const version of versions) {
    const cachedManifest = path.join(cache, version, 'resources.json');
    const cached = await readFile(cachedManifest, 'utf8').catch(() => null);
    if (cached && cached.trim() !== '{}') {
      manifestText = cached;
      resolvedVersion = version;
      base = `${AI_CDN}/${version}/dist`;
      break;
    }

    for (const url of [`${AI_CDN}/${version}/dist/resources.json`, `${AI_CDN}/${version}/resources.json`]) {
      try {
        const bytes = await fetchWithRetry(url);
        if (!bytes) continue;
        const text = new TextDecoder().decode(bytes);
        if (text.trim() === '{}') continue;
        manifestText = text;
        resolvedVersion = version;
        base = url.slice(0, url.indexOf('/resources.json'));
        await mkdir(path.dirname(cachedManifest), { recursive: true });
        await writeFile(cachedManifest, text, 'utf8');
        break;
      } catch (error) {
        console.warn(`[ai-assets] ${url}: ${error instanceof Error ? error.message : error}`);
      }
    }
    if (manifestText) break;
  }

  if (!manifestText || !resolvedVersion) {
    console.warn(
      '[ai-assets] Manifest AI tidak dapat diunduh; build tetap dilanjutkan dan aplikasi ' +
        'memakai proxy runtime. Jalankan ulang build saat ada internet untuk mode offline.',
    );
    return;
  }

  await writeFile(path.join(dist, 'resources.json'), manifestText, 'utf8');
  await writeFile(
    path.join(dist, 'ai.json'),
    JSON.stringify({ version: resolvedVersion, base }),
    'utf8',
  );

  const manifest = JSON.parse(manifestText) as Manifest;
  const sizes = new Map<string, number>();
  for (const entry of Object.values(manifest)) {
    for (const chunk of entry.chunks ?? []) {
      // The library itself validates `offsets[1] - offsets[0] === blob.size`, so
      // use exactly that: any other reading rejects blobs that are correct.
      const [start, end] = chunk.offsets ?? [];
      const size = typeof start === 'number' && typeof end === 'number' ? end - start : undefined;
      if (chunk.name && typeof size === 'number') sizes.set(chunk.name, size);
    }
  }

  let downloaded = 0;
  let copied = 0;
  const missing: string[] = [];
  const queue = [...sizes.keys()];

  const worker = async () => {
    for (let name = queue.pop(); name; name = queue.pop()) {
      const cachedFile = path.join(cache, resolvedVersion!, name);
      const target = path.join(dist, name);
      const expected = sizes.get(name);
      const cachedSize = await stat(cachedFile).then((info) => info.size).catch(() => -1);

      if (expected !== undefined && cachedSize === expected) {
        await copyFile(cachedFile, target);
        copied += 1;
        continue;
      }

      try {
        const bytes = await fetchWithRetry(`${base}/${name}`);
        if (!bytes) {
          missing.push(name);
          continue;
        }
        if (expected !== undefined && bytes.byteLength !== expected) {
          console.warn(
            `[ai-assets] ${name}: ukuran ${bytes.byteLength} != ${expected} di manifest, dilewati`,
          );
          missing.push(name);
          continue;
        }
        await mkdir(path.dirname(cachedFile), { recursive: true });
        await writeFile(cachedFile, bytes);
        await writeFile(target, bytes);
        downloaded += 1;
      } catch (error) {
        missing.push(name);
        console.warn(`[ai-assets] ${name}: ${error instanceof Error ? error.message : error}`);
      }
    }
  };
  await Promise.all(Array.from({ length: 6 }, worker));

  if (missing.length > 0) {
    console.warn(
      `[ai-assets] ${missing.length}/${sizes.size} blob gagal diunduh; aplikasi akan mengambil ` +
        'berkas tersebut lewat proxy runtime saat dibutuhkan.',
    );
  }
  console.log(
    `AI assets: ${sizes.size} blob (${downloaded} diunduh, ${copied} dari cache) → dist/ [v${resolvedVersion}]`,
  );
}

function bundleAiPlugin(): Plugin {
  return {
    name: 'bundle-ai-assets',
    apply: 'build',
    async closeBundle() {
      if (process.env.GIGA_SKIP_AI_ASSETS === '1') {
        this.warn('GIGA_SKIP_AI_ASSETS=1 — aset AI tidak dibundel, mengandalkan proxy runtime.');
        return;
      }
      try {
        await bundleAiAssets();
      } catch (error) {
        // Never fail a build over optional assets: the app still works online.
        console.warn(
          `[ai-assets] Dilewati: ${error instanceof Error ? error.message : error}. ` +
            'Aplikasi memakai proxy runtime untuk aset AI.',
        );
      }
    },
  };
}

export default defineConfig({
  plugins: [react(), tailwindcss(), bundleAiPlugin()],
  // The packaged renderer is served from `app://bundle/index.html`, so asset
  // URLs must stay relative instead of pointing at the filesystem root.
  base: './',
  optimizeDeps: {
    exclude: ['@imgly/background-removal', 'onnxruntime-web'],
  },
  server: {
    port: 5173,
    host: '127.0.0.1',
  },
  build: {
    target: 'es2022',
  },
});
