import { copyFile, mkdir, readdir } from 'node:fs/promises';
import path from 'node:path';
import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

/**
 * onnxruntime-web loads its runtime as a pair (`.mjs` loader + `.wasm` binary).
 * Vite emits the wasm as an asset but not the loader, so copy the loader next to
 * it; the Electron main process rewrites ORT requests to these local files.
 */
function copyOrtLoader(): Plugin {
  const source = path.join(process.cwd(), 'node_modules/onnxruntime-web/dist');
  const target = path.join(process.cwd(), 'dist/assets');
  return {
    name: 'copy-ort-loader',
    apply: 'build',
    async closeBundle() {
      await mkdir(target, { recursive: true });
      const files = await readdir(source).catch(() => [] as string[]);
      for (const file of files) {
        if (!/^ort-wasm-simd-threaded(\.jsep)?\.mjs$/.test(file)) continue;
        await copyFile(path.join(source, file), path.join(target, file));
      }
    },
  };
}

/**
 * Electron build. Unlike the hosted web build, the ONNX Runtime wasm is kept in
 * `dist/assets` on purpose so a future same-origin route can serve it; for now
 * the library still loads its runtime from the IMG.LY CDN, which works because
 * the packaged renderer does not send COOP/COEP headers.
 */
export default defineConfig({
  plugins: [react(), tailwindcss(), copyOrtLoader()],
  // The packaged renderer is served from `app://bundle/index.html`, so asset
  // URLs must stay relative instead of pointing at the filesystem root.
  base: './',
  optimizeDeps: {
    exclude: ['@imgly/background-removal', 'onnxruntime-web'],
  },
  server: {
    port: 5173,
    host: '127.0.0.1',
    // Deliberately no COOP/COEP: cross-origin isolation blocks the ONNX Runtime
    // wasm loader that @imgly/background-removal fetches from the IMG.LY CDN.
    // Keeping dev and the packaged app on the same headers avoids "works in dev,
    // fails in the installer" surprises.
  },
  build: {
    target: 'es2022',
  },
});
