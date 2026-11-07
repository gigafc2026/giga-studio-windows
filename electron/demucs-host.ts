/**
 * Sisi proses utama untuk pemisahan vokal dengan model.
 *
 * Urutannya: pastikan model tersedia (unduh sekali bila belum), jalankan worker
 * thread yang memuat ONNX Runtime, teruskan progres ke renderer, lalu kirim
 * instrumen kembali. Worker selalu dihentikan setelah selesai supaya RAM model
 * dilepas.
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';

import { ensureModel } from './demucs-model.js';

const workerPath = path.join(path.dirname(fileURLToPath(import.meta.url)), 'demucs-worker.js');

export type SeparationPhase = 'download' | 'separate';

export type SeparationUpdate = {
  phase: SeparationPhase;
  done: number;
  total: number;
};

export type SeparationResult = {
  instrumental: ArrayBuffer;
  sampleRate: number;
};

type WorkerMessage =
  | { type: 'progress'; done: number; total: number }
  | { type: 'done'; instrumental: Float32Array; sampleRate: number }
  | { type: 'error'; message: string };

export async function separateWithModel(
  left: Float32Array,
  right: Float32Array,
  sampleRate: number,
  onUpdate?: (update: SeparationUpdate) => void,
): Promise<SeparationResult> {
  const modelPath = await ensureModel((received, total) =>
    onUpdate?.({ phase: 'download', done: received, total }),
  );

  return new Promise<SeparationResult>((resolve, reject) => {
    const worker = new Worker(workerPath, {
      workerData: { modelPath, left, right, sampleRate },
    });

    const finish = (action: () => void): void => {
      worker.removeAllListeners();
      void worker.terminate();
      action();
    };

    worker.on('message', (message: WorkerMessage) => {
      if (message.type === 'progress') {
        onUpdate?.({ phase: 'separate', done: message.done, total: message.total });
        return;
      }
      if (message.type === 'done') {
        finish(() =>
          resolve({
            instrumental: message.instrumental.buffer as ArrayBuffer,
            sampleRate: message.sampleRate,
          }),
        );
        return;
      }
      finish(() => reject(new Error(message.message)));
    });

    worker.on('error', (error) => finish(() => reject(error)));
    worker.on('exit', (code) => {
      if (code !== 0) finish(() => reject(new Error(`Worker pemisahan berhenti (kode ${code}).`)));
    });
  });
}
