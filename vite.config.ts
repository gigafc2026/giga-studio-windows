import { copyFile, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

const AI_CDN = 'https://staticimgly.com/@imgly/background-removal-data';

/**
 * Thrown for problems that make the packaged app unusable (a library that cannot
 * provide its model files, or a manifest shipped without its blobs). Those must
 * stop the build; assets that simply cannot be reached only produce a warning.
 */
class BuildBlocked extends Error {}

type SemVer = [number, number, number];

function parseVersion(value: string): SemVer {
  const parts = value.replace(/^[^\d]*/, '').split('.');
  return [
    Number.parseInt(parts[0] ?? '0', 10) || 0,
    Number.parseInt(parts[1] ?? '0', 10) || 0,
    Number.parseInt(parts[2] ?? '0', 10) || 0,
  ];
}

function compare(a: SemVer, b: SemVer): number {
  for (let i = 0; i < 3; i += 1) {
    if (a[i] !== b[i]) return a[i] < b[i] ? -1 : 1;
  }
  return 0;
}

/**
 * Minimal semver range check: package.json may declare `^1.1.5` or `~1.7.0`
 * instead of an exact pin, and comparing the strings directly reports a bogus
 * mismatch ("v1.1.5" vs "v^1.1.5") for a perfectly valid install.
 */
function satisfies(version: string, range: string): boolean {
  const target = parseVersion(version);
  return range
    .split('||')
    .map((part) => part.trim())
    .some((spec) => {
      if (!spec || spec === '*' || spec === 'latest') return true;
      const op = spec.startsWith('^') ? '^' : spec.startsWith('~') ? '~' : spec.startsWith('>=') ? '>=' : '=';
      const want = parseVersion(spec.slice(op === '=' ? 0 : op.length));
      const cmp = compare(target, want);
      if (op === '^') {
        if (want[0] > 0) return target[0] === want[0] && cmp >= 0;
        if (want[1] > 0) return target[0] === 0 && target[1] === want[1] && cmp >= 0;
        return compare(target, want) === 0;
      }
      if (op === '~') return target[0] === want[0] && target[1] === want[1] && cmp >= 0;
      if (op === '>=') return cmp >= 0;
      return cmp === 0;
    });
}

/**
 * 1.5+ names chunks `name`, while 1.4.x and older use `hash` for the very same
 * thing. Both are the 64-hex blob filename, so read whichever is present.
 */
type Chunk = { name?: string; hash?: string; offsets: number[] };
type Manifest = Record<string, { chunks: Chunk[] }>;

const chunkFile = (chunk: Chunk): string | undefined => chunk.name ?? chunk.hash;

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
 * The assets must come from the exact installed version: model names and the
 * manifest layout differ between generations, and mixing them fails at runtime
 * with "Failed to fetch /models/… ".
 */
async function bundleAiAssets(): Promise<void> {
  const root = process.cwd();
  const dist = path.join(root, 'dist');
  await mkdir(dist, { recursive: true });

  let declared: string | null = null;
  try {
    const pkg = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8')) as {
      dependencies?: Record<string, string>;
    };
    declared = pkg.dependencies?.['@imgly/background-removal'] ?? null;
  } catch {
    // No package.json: skip the alignment check.
  }

  let installed = '1.7.0';
  try {
    const pkg = JSON.parse(
      await readFile(path.join(root, 'node_modules/@imgly/background-removal/package.json'), 'utf8'),
    ) as { version?: string };
    installed = pkg.version ?? installed;
  } catch {
    // Fall back to the default version below.
  }

  if (declared && !satisfies(installed, declared)) {
    throw new BuildBlocked(
      `node_modules berisi @imgly/background-removal v${installed}, sedangkan package.json ` +
        `meminta ${declared}. Jalankan "npm install" (atau hapus node_modules lalu ` +
        '"npm install") agar pustaka dan aset AI berasal dari versi yang sama',
    );
  }

  const cache = path.join(root, 'node_modules/.cache/giga-ai', installed);
  // Published data packages do not agree on the layout: most use `<version>/dist`,
  // 1.4.x also answers `@<version>/dist`, and a few put the files under the
  // version itself.
  const prefixes = [
    `${AI_CDN}/${installed}/dist`,
    `${AI_CDN}/@${installed}/dist`,
    `${AI_CDN}/${installed}`,
    `${AI_CDN}/@${installed}`,
  ];

  let manifestText: string | null = null;
  let base = '';

  const cachedManifest = path.join(cache, 'resources.json');
  const cached = await readFile(cachedManifest, 'utf8').catch(() => null);
  if (cached && cached.trim() !== '{}') {
    manifestText = cached;
    base = `${AI_CDN}/${installed}/dist`;
  } else {
    for (const prefix of prefixes) {
      const url = `${prefix}/resources.json`;
      try {
        const bytes = await fetchWithRetry(url);
        if (!bytes) continue;
        const text = new TextDecoder().decode(bytes);
        if (text.trim() === '{}') continue;
        manifestText = text;
        base = prefix;
        await mkdir(cache, { recursive: true });
        await writeFile(cachedManifest, text, 'utf8');
        break;
      } catch (error) {
        console.warn(`[ai-assets] ${url}: ${error instanceof Error ? error.message : error}`);
      }
    }
  }

  if (!manifestText) {
    // Older releases (1.1.x, for example) never published a data package, so no
    // amount of retrying produces a working offline model for them. Say so
    // clearly instead of packaging an app that fails at the first inference.
    // Name the version package.json expects too: the usual cause is a stale
    // node_modules (or an old copy of package.json), not a missing CDN release,
    // and a fresh "npm install" fixes both in one step.
    throw new BuildBlocked(
      `@imgly/background-removal v${installed} tidak menyediakan data package AI di CDN ` +
        `(manifest 404), sehingga aset model tidak bisa dipaketkan. ` +
        (declared
          ? `package.json meminta ${declared}; jalankan "npm install" supaya ` +
            'node_modules mengikuti package.json (atau ' +
            '"npm install @imgly/background-removal@1.7.0") lalu build ulang. ' +
            'Jangan pakai "npm audit fix --force": ia menurunkan pustaka ini ke versi ' +
            'yang tidak punya data package.'
          : 'Jalankan "npm install @imgly/background-removal@1.7.0" lalu build ulang.'),
    );
  }

  await writeFile(path.join(dist, 'resources.json'), manifestText, 'utf8');
  await writeFile(path.join(dist, 'ai.json'), JSON.stringify({ version: installed, base }), 'utf8');

  const manifest = JSON.parse(manifestText) as Manifest;
  const sizes = new Map<string, number>();
  for (const entry of Object.values(manifest)) {
    for (const chunk of entry.chunks ?? []) {
      // The library itself validates `offsets[1] - offsets[0] === blob.size`, so
      // use exactly that: any other reading rejects blobs that are correct.
      const [start, end] = chunk.offsets ?? [];
      const size = typeof start === 'number' && typeof end === 'number' ? end - start : undefined;
      const file = chunkFile(chunk);
      if (file && typeof size === 'number') sizes.set(file, size);
    }
  }

  let downloaded = 0;
  let copied = 0;
  const missing: string[] = [];
  const queue = [...sizes.keys()];

  const worker = async () => {
    for (let name = queue.pop(); name; name = queue.pop()) {
      const cachedFile = path.join(cache, name);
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
        await mkdir(cache, { recursive: true });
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
    // A manifest without its blobs is worse than no manifest at all: at runtime
    // the library then reports "Failed to fetch … but got N". Drop the manifest so
    // the runtime proxy takes over, and stop the build so this cannot ship.
    await rm(path.join(dist, 'resources.json'), { force: true });
    await rm(path.join(dist, 'ai.json'), { force: true });
    throw new BuildBlocked(
      `${missing.length}/${sizes.size} blob aset AI v${installed} gagal diunduh. ` +
        'Periksa koneksi lalu build ulang — aplikasi tidak dipaketkan tanpa aset ini',
    );
  }

  console.log(
    `AI assets: ${sizes.size} blob (${downloaded} diunduh, ${copied} dari cache) → dist/ [v${installed}]`,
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
        if (error instanceof BuildBlocked) throw error;
        // Optional assets: the app still runs, it just needs the network for AI.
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
