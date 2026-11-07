/**
 * Berkas model htdemucs ONNX.
 *
 * Modelnya 166 MB, jadi tidak ikut di dalam installer: diunduh sekali ke folder
 * data aplikasi, diverifikasi SHA-256, lalu dipakai selamanya secara offline.
 * Setelah ada, tidak ada lagi koneksi keluar dari aplikasi.
 */
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { createWriteStream, promises as fs } from 'node:fs';
import path from 'node:path';

import { app } from 'electron';

export const MODEL_FILE = 'htdemucs_fp16weights.onnx';
export const MODEL_BYTES = 165_612_636;
export const MODEL_SHA256 = 'd05c269d0178d2a72ad484b10b11dd370193fc923201c3b27a99f848745db70a';

/** Sumber resmi (MIT) — ONNX export htdemucs 4-stem, bobot fp16. */
export const MODEL_URL =
  'https://huggingface.co/Best-Practice/htdemucs-onnx/resolve/main/htdemucs_fp16weights.onnx';

export type DownloadProgress = (received: number, total: number) => void;

/** Bisa ditimpa lewat `GIGA_DEMUCS_MODEL` untuk pengembangan/pengujian lokal. */
export function modelPath(): string {
  const override = process.env.GIGA_DEMUCS_MODEL;
  if (override) return path.resolve(override);
  return path.join(app.getPath('userData'), 'models', MODEL_FILE);
}

async function existsWithSize(file: string): Promise<boolean> {
  try {
    const stat = await fs.stat(file);
    return stat.isFile() && stat.size === MODEL_BYTES;
  } catch {
    return false;
  }
}

/**
 * Pastikan model tersedia, unduh bila belum. Berkas sementara dipakai supaya
 * unduhan yang terputus tidak pernah terlihat seperti model yang sah.
 */
export async function ensureModel(onProgress?: DownloadProgress): Promise<string> {
  const target = modelPath();
  if (await existsWithSize(target)) return target;

  const directory = path.dirname(target);
  await fs.mkdir(directory, { recursive: true });

  const partial = `${target}.part`;
  const hash = createHash('sha256');
  const handle = createWriteStream(partial);
  let received = 0;

  try {
    const response = await fetch(MODEL_URL, { redirect: 'follow' });
    if (!response.ok || !response.body) {
      throw new Error(`Gagal mengunduh model AI (HTTP ${response.status}). Periksa koneksi internet.`);
    }

    const total = Number(response.headers.get('content-length') ?? MODEL_BYTES) || MODEL_BYTES;
    const reader = response.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      hash.update(value);
      received += value.byteLength;
      if (!handle.write(value)) await once(handle, 'drain');
      onProgress?.(received, total);
    }
    await new Promise<void>((resolve, reject) => {
      handle.end((error?: Error | null) => (error ? reject(error) : resolve()));
    });
  } catch (error) {
    handle.destroy();
    await fs.rm(partial, { force: true });
    throw error;
  }

  const digest = hash.digest('hex');
  if (digest !== MODEL_SHA256) {
    await fs.rm(partial, { force: true });
    throw new Error('Model AI yang terunduh rusak (checksum tidak cocok). Coba unduh ulang.');
  }

  await fs.rename(partial, target);
  return target;
}
