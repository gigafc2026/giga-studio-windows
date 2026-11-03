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
 * `dist/assets` on purpose: inside the `app://` protocol there is no CDN
 * fallback, and the cross-origin load is blocked by our COOP/COEP headers, which
 * made ORT fail with "no available backend found". Bundling the runtime locally
 * costs ~23 MB but also makes segmentation work on the first run offline.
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
    // Cross-origin isolation unlocks SharedArrayBuffer, which lets the ONNX
    // runtime use multi-threaded WASM (roughly 4x faster segmentation).
    headers: {
      'Cross-Origin-Opener-Policy': 'same-origin',
      'Cross-Origin-Embedder-Policy': 'credentialless',
    },
  },
  preview: {
    headers: {
      'Cross-Origin-Opener-Policy': 'same-origin',
      'Cross-Origin-Embedder-Policy': 'credentialless',
    },
  },
  build: {
    target: 'es2022',
  },
});
