import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

/**
 * The renderer points `@imgly/background-removal` at a local `publicPath`
 * (`app://bundle/`), so the library requests
 *
 *   /onnxruntime-web/ort-wasm-simd-threaded[.jsep].{wasm,mjs}
 *   /models/<model>
 *
 * Those exact file names must exist in the packaged build: hashed Vite assets
 * would not match, and the CDN is unreachable from the custom scheme. The model
 * files stay out of the bundle — the main process proxies and caches them — so
 * this plugin only copies the runtime and records which CDN version to mirror.
 */
const ORT_FILES = [
  'ort-wasm-simd-threaded.jsep.wasm',
  'ort-wasm-simd-threaded.jsep.mjs',
  'ort-wasm-simd-threaded.wasm',
  'ort-wasm-simd-threaded.mjs',
];

function localOnnxRuntime(): Plugin {
  return {
    name: 'local-onnx-runtime',
    apply: 'build',
    async closeBundle() {
      const root = process.cwd();
      const source = path.join(root, 'node_modules/onnxruntime-web/dist');
      const target = path.join(root, 'dist/onnxruntime-web');
      await mkdir(target, { recursive: true });
      for (const file of ORT_FILES) {
        await copyFile(path.join(source, file), path.join(target, file)).catch(() => undefined);
      }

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
  plugins: [react(), tailwindcss(), localOnnxRuntime()],
  // The packaged renderer is served from `app://bundle/index.html`, so asset
  // URLs must stay relative instead of pointing at the filesystem root.
  base: './',
  optimizeDeps: {
    exclude: ['@imgly/background-removal', 'onnxruntime-web'],
  },
  server: {
    port: 5173,
    host: '127.0.0.1',
    // No COOP/COEP: cross-origin isolation would also block fetching the model
    // and runtime through the app, which is same-origin anyway.
  },
  build: {
    target: 'es2022',
  },
});
