import { copyFile, mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

const AI_CDN = 'https://staticimgly.com/@imgly/background-removal-data';

type Chunk = { name: string; offsets: number[] };
type Manifest = Record<string, { chunks: Chunk[] }>;

/**
 * `@imgly/background-removal` fetches `resources.json` from `publicPath` and then
 * reassembles each asset from blobs named by a 64-hex hash. Fetching that at
 * runtime inside Electron is fragile (custom-scheme CORS, COEP, offline), so the
 * manifest and every blob are downloaded here and shipped inside `dist/`.
 *
 * Downloads are cached in `node_modules/.cache/giga-ai/<version>` so repeated
 * builds are instant. Set `GIGA_SKIP_AI_ASSETS=1` to skip (the app then falls
 * back to the runtime proxy in the main process).
 */
async function bundleAiAssets(): Promise<void> {
  const root = process.cwd();
  const pkg = JSON.parse(
    await readFile(path.join(root, 'node_modules/@imgly/background-removal/package.json'), 'utf8'),
  ) as { version: string };
  const version = pkg.version;
  const base = `${AI_CDN}/${version}/dist`;
  const cache = path.join(root, 'node_modules/.cache/giga-ai', version);
  const dist = path.join(root, 'dist');

  await mkdir(cache, { recursive: true });
  await mkdir(dist, { recursive: true });

  const cacheManifest = path.join(cache, 'resources.json');
  const manifestText = await readFile(cacheManifest, 'utf8').catch(async () => {
    const response = await fetch(`${base}/resources.json`);
    if (!response.ok) throw new Error(`manifest HTTP ${response.status}`);
    const text = await response.text();
    await writeFile(cacheManifest, text, 'utf8');
    return text;
  });
  await writeFile(path.join(dist, 'resources.json'), manifestText, 'utf8');

  const manifest = JSON.parse(manifestText) as Manifest;
  const names = new Set<string>();
  for (const entry of Object.values(manifest)) {
    for (const chunk of entry.chunks ?? []) names.add(chunk.name);
  }

  const queue = [...names];
  let downloaded = 0;
  let failed = 0;
  const worker = async () => {
    for (let name = queue.pop(); name; name = queue.pop()) {
      const cachedFile = path.join(cache, name);
      const target = path.join(dist, name);
      if (await stat(cachedFile).then(() => true).catch(() => false)) {
        await copyFile(cachedFile, target);
        continue;
      }
      const response = await fetch(`${base}/${name}`);
      if (!response.ok) {
        failed += 1;
        continue;
      }
      const bytes = new Uint8Array(await response.arrayBuffer());
      await writeFile(cachedFile, bytes);
      await writeFile(target, bytes);
      downloaded += 1;
    }
  };
  await Promise.all(Array.from({ length: 6 }, worker));

  if (failed > 0) {
    throw new Error(
      `${failed} blob aset AI gagal diunduh; build dibatalkan agar tidak menghasilkan aplikasi rusak.`,
    );
  }
  console.log(
    `AI assets: ${names.size} blob (${downloaded} diunduh, ${names.size - downloaded} dari cache) → dist/`,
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
      await bundleAiAssets();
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
