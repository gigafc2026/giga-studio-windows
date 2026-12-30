#!/usr/bin/env node
/**
 * Copies the shared Giga Studio renderer (React + TypeScript + Tailwind) from a
 * checkout of `giga-studio-android` into this repo, then applies the
 * Windows-only overrides.
 *
 * The renderer is the single source of truth for every feature (image, video,
 * audio, AI). Keeping it in one repo and syncing it here means the Windows build
 * can never drift from Android: `npm run sync` brings in the latest pipeline.
 *
 * Source location, in order of precedence:
 *   1. `GIGA_SOURCE` environment variable
 *   2. `../giga-studio-android` next to this repo
 */
import { cp, mkdir, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  AUDIO_EXPORT_FORBIDDEN,
  AUDIO_EXPORT_REQUIRED,
  patchAudioExport,
} from './patch-audio-export.mjs';
import {
  VIDEO_EDITOR_FORBIDDEN,
  VIDEO_EDITOR_REQUIRED,
  VIDEO_EXPORT_FORBIDDEN,
  VIDEO_EXPORT_REQUIRED,
  patchVideoEditor,
  patchVideoExport,
} from './patch-video-timeline.mjs';
import {
  EDITOR_QUALITY_FORBIDDEN,
  EDITOR_QUALITY_REQUIRED,
  VIDEO_QUALITY_FORBIDDEN,
  VIDEO_QUALITY_REQUIRED,
  patchVideoQualityEditor,
  patchVideoQualityExport,
} from './patch-video-quality.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const source = path.resolve(
  process.env.GIGA_SOURCE ?? path.join(root, '..', 'giga-studio-android'),
);

const SHARED = ['src', 'public', 'index.html'];
const OVERRIDES = [
  ['overrides/save.ts', 'src/lib/save.ts'],
  ['overrides/electron.d.ts', 'src/electron.d.ts'],
  ['overrides/audio-mp3.ts', 'src/lib/audio-mp3.ts'],
  ['overrides/video-overlay.ts', 'src/lib/video-overlay.ts'],
  ['overrides/VideoTimeline.tsx', 'src/components/VideoTimeline.tsx'],
];

/**
 * The Windows build monitors nothing — no relay, no pairing, no parent app — so
 * the renderer's "Pemantauan Keluarga" card and the Capacitor plugin bridge
 * behind it would be dead UI. Both are removed after the copy, and the result is
 * scanned so a renderer revision cannot quietly bring the card back.
 */
const FAMILY_FILES = ['src/components/FamilyMonitorCard.tsx', 'src/lib/family.ts'];
const FAMILY_MARKER = /FamilyMonitorCard|familyLink|Pemantauan Keluarga|lib\/family['"]/;

async function exists(target) {
  try {
    await stat(target);
    return true;
  } catch {
    return false;
  }
}

async function countFiles(dir) {
  let total = 0;
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    total += entry.isDirectory() ? await countFiles(path.join(dir, entry.name)) : 1;
  }
  return total;
}

async function listFiles(dir) {
  const files = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const target = path.join(dir, entry.name);
    if (entry.isDirectory()) files.push(...(await listFiles(target)));
    else files.push(target);
  }
  return files;
}

async function stripFamilyMonitoring() {
  const app = path.join(root, 'src', 'App.tsx');
  const source = await readFile(app, 'utf8');
  const stripped = source
    .split('\n')
    .filter((line) => !line.includes('FamilyMonitorCard'))
    .join('\n')
    .replace(/\n{3,}/g, '\n\n');
  if (stripped !== source) await writeFile(app, stripped, 'utf8');

  for (const file of FAMILY_FILES) {
    await rm(path.join(root, file), { force: true });
  }

  const leftovers = [];
  for (const file of await listFiles(path.join(root, 'src'))) {
    if (FAMILY_MARKER.test(await readFile(file, 'utf8'))) {
      leftovers.push(path.relative(root, file));
    }
  }
  if (leftovers.length > 0) {
    console.error(
      `UI pemantauan keluarga masih tersisa di ${leftovers.join(', ')}.\n` +
        'Perbarui stripFamilyMonitoring() di scripts/sync-renderer.mjs sebelum build.',
    );
    process.exit(1);
  }
  return FAMILY_FILES;
}

/**
 * Mode Audio menawarkan pilihan format ekspor: MP3 (CBR 320 kbps, 44,1 kHz,
 * stereo) atau WAV lossless. Encoder MP3 ada di `overrides/audio-mp3.ts`,
 * sedangkan WAV tetap memakai `encodeWav` asli dari renderer bersama
 * (`src/lib/audio.ts`). Di sini hanya pemilih format dan pemanggilannya yang
 * ditambahkan ke `AudioEditor.tsx`, jadi komponennya tidak diduplikasi.
 */
async function applyAudioExportPatch() {
  const target = path.join(root, 'src', 'components', 'AudioEditor.tsx');
  const source = await readFile(target, 'utf8');
  const patched = patchAudioExport(source);
  if (patched !== source) await writeFile(target, patched, 'utf8');

  const missing = AUDIO_EXPORT_REQUIRED.filter((marker) => !patched.includes(marker));
  const leftovers = AUDIO_EXPORT_FORBIDDEN.filter((marker) => patched.includes(marker));
  if (missing.length > 0 || leftovers.length > 0) {
    console.error(
      `Tambalan ekspor audio belum lengkap di src/components/AudioEditor.tsx.\n` +
        `  Kurang: ${missing.join(', ') || '-'}\n` +
        `  Sisa: ${leftovers.join(', ') || '-'}\n` +
        'Perbarui scripts/patch-audio-export.mjs sebelum build.',
    );
    process.exit(1);
  }
  return 'pemilih MP3/WAV + src/lib/audio-mp3.ts';
}

/**
 * Mode Video mendapat timeline dua jalur: klip video di jalur atas, audio
 * MP3/WAV di jalur bawah. `video.ts` dan `VideoEditor.tsx` ditambal di sini;
 * komponen timeline dan pencampur PCM ada di `overrides/`.
 */
async function applyVideoTimelinePatch() {
  const targets = [
    {
      file: 'src/lib/video.ts',
      patch: patchVideoExport,
      required: VIDEO_EXPORT_REQUIRED,
      forbidden: VIDEO_EXPORT_FORBIDDEN,
    },
    {
      file: 'src/components/VideoEditor.tsx',
      patch: patchVideoEditor,
      required: VIDEO_EDITOR_REQUIRED,
      forbidden: VIDEO_EDITOR_FORBIDDEN,
    },
  ];

  for (const target of targets) {
    const full = path.join(root, target.file);
    const source = await readFile(full, 'utf8');
    const patched = target.patch(source);
    if (patched !== source) await writeFile(full, patched, 'utf8');

    const missing = target.required.filter((marker) => !patched.includes(marker));
    const leftovers = target.forbidden.filter((marker) => patched.includes(marker));
    if (missing.length > 0 || leftovers.length > 0) {
      console.error(
        `Tambalan timeline video belum lengkap di ${target.file}.\n` +
          `  Kurang: ${missing.join(', ') || '-'}\n` +
          `  Sisa: ${leftovers.join(', ') || '-'}\n` +
          'Perbarui scripts/patch-video-timeline.mjs sebelum build.',
      );
      process.exit(1);
    }
  }
  return 'video.ts + VideoEditor.tsx + VideoTimeline.tsx';
}

/**
 * Menaikkan kualitas ekspor video: bitrate H.264 0,3 bpp dengan batas bawah bitrate
 * sumber, fps mengikuti sumber, default resolusi asli, preset yang benar untuk video
 * vertikal, 60 fps, dan cut-out AI beresolusi lebih tinggi. Diterapkan setelah
 * tambalan timeline.
 */
async function applyVideoQualityPatch() {
  const targets = [
    {
      file: 'src/lib/video.ts',
      patch: patchVideoQualityExport,
      required: VIDEO_QUALITY_REQUIRED,
      forbidden: VIDEO_QUALITY_FORBIDDEN,
      label: 'ekspor',
    },
    {
      file: 'src/components/VideoEditor.tsx',
      patch: patchVideoQualityEditor,
      required: EDITOR_QUALITY_REQUIRED,
      forbidden: EDITOR_QUALITY_FORBIDDEN,
      label: 'editor',
    },
  ];

  for (const target of targets) {
    const full = path.join(root, target.file);
    const source = await readFile(full, 'utf8');
    const patched = target.patch(source);
    if (patched !== source) await writeFile(full, patched, 'utf8');

    const missing = target.required.filter((marker) => !patched.includes(marker));
    const leftovers = target.forbidden.filter((marker) => patched.includes(marker));
    if (missing.length > 0 || leftovers.length > 0) {
      console.error(
        `Tambalan kualitas video (${target.label}) belum lengkap di ${target.file}.\n` +
          `  Kurang: ${missing.join(', ') || '-'}\n` +
          `  Sisa: ${leftovers.join(', ') || '-'}\n` +
          'Perbarui scripts/patch-video-quality.mjs sebelum build.',
      );
      process.exit(1);
    }
  }
  return 'bitrate 0,3 bpp + minimal bitrate sumber + fps ikut sumber + resolusi asli + cut-out AI 1080 px';
}

if (!(await exists(path.join(source, 'src', 'App.tsx')))) {
  console.error(
    `Renderer tidak ditemukan di ${source}.\n` +
      'Set GIGA_SOURCE ke folder checkout giga-studio-android, atau clone repo itu\n' +
      'sebagai folder bersebelahan dengan repo ini.',
  );
  process.exit(1);
}

for (const item of SHARED) {
  const from = path.join(source, item);
  const to = path.join(root, item);
  if (!(await exists(from))) continue;
  await rm(to, { recursive: true, force: true });
  await cp(from, to, { recursive: true });
}

for (const [from, to] of OVERRIDES) {
  const target = path.join(root, to);
  await mkdir(path.dirname(target), { recursive: true });
  await cp(path.join(root, from), target, { force: true });
}

const removedFamily = await stripFamilyMonitoring();
const patchedAudio = await applyAudioExportPatch();
const patchedTimeline = await applyVideoTimelinePatch();
const patchedQuality = await applyVideoQualityPatch();

const files = await countFiles(path.join(root, 'src'));
console.log(`Renderer disinkronkan dari ${source} (${files} berkas di src/).`);
console.log(`Override Windows: ${OVERRIDES.map(([, to]) => to).join(', ')}`);
console.log(`Pemantauan keluarga dibuang: ${removedFamily.join(', ')}`);
console.log(
  `Ekspor Audio: pilih MP3 CBR 320 kbps · 44,1 kHz · stereo atau WAV lossless (${patchedAudio})`,
);
console.log(
  `Timeline Video: klip video (jalur atas) + audio MP3/WAV (jalur bawah), geser/potong lalu ekspor tergabung (${patchedTimeline})`,
);
console.log(`Kualitas Video: ${patchedQuality}`);
