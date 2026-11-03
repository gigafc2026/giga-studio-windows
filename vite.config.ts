import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

/**
 * The renderer points `@imgly/background-removal` at a local `publicPath`
 * (`app://bundle/`). The library then reads `resources.json` and reassembles its
 * assets from blobs named by hash; the Electron main process proxies and caches
 * those at that origin. The build only has to record which CDN version to
 * mirror, because the asset URLs are version-specific.
 */
function aiVersionManifest(): Plugin {
  return {
    name: 'ai-version-manifest',
    apply: 'build',
    async closeBundle() {
      const root = process.cwd();
      const pkg = JSON.parse(
        await readFile(path.join(root, 'node_modules/@imgly/background-removal/package.json'), 'utf8'),
      ) as { version: string };
      await writeFile(
        path.join(root, 'dist/ai.json'),
        JSON.stringify({ version: pkg.version }),
        'utf8',
      );
    },
  };
}

export default defineConfig({
  plugins: [react(), tailwindcss(), aiVersionManifest()],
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
