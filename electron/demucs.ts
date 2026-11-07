/**
 * Inferensi htdemucs ONNX di proses Node (bukan renderer).
 *
 * Model memakai bentuk input tetap, jadi audio dipotong menjadi segmen 7,8 detik
 * yang saling tumpang-tindih seperempat, dijalankan satu per satu, lalu digabung
 * kembali dengan crossfade linear. Tata letak dan urutan stem mengikuti
 * referensi `infer.py` dari eksportir model.
 *
 * Semua keluaran model dipakai apa adanya: tidak ada normalisasi tambahan,
 * karena model memang dilatih menerima campuran pada skala aslinya.
 */
import { createRequire } from 'node:module';
import os from 'node:os';

import {
  MODEL_SAMPLE_RATE,
  SEGMENT_SAMPLES,
  crossfadeWindow,
  instrumentFromStems,
  planChunks,
  resampleToModelRate,
} from './demucs-dsp.js';

/** ONNX Runtime hanya menyediakan entry CommonJS. */
const require = createRequire(import.meta.url);

type OrtTensor = { data: Float32Array; dims: readonly number[] };
type OrtSession = {
  run(feeds: Record<string, unknown>): Promise<Record<string, OrtTensor>>;
};
type OrtModule = {
  Tensor: new (type: 'float32', data: Float32Array, dims: number[]) => unknown;
  InferenceSession: {
    create(
      modelPath: string,
      options?: Record<string, unknown>,
    ): Promise<OrtSession>;
  };
};

let runtime: OrtModule | null = null;
let session: OrtSession | null = null;

function ort(): OrtModule {
  runtime ??= require('onnxruntime-node') as OrtModule;
  return runtime;
}

/**
 * Sesi dibuat sekali saja lalu dipakai ulang: memuat model 166 MB memakan waktu
 * puluhan detik, jadi memuat ulang per berkas akan terasa sekali.
 */
async function loadSession(modelPath: string): Promise<OrtSession> {
  if (session) return session;
  session = await ort().InferenceSession.create(modelPath, {
    graphOptimizationLevel: 'basic',
    enableCpuMemArena: false,
    enableMemPattern: false,
    intraOpNumThreads: Math.max(1, Math.min(4, os.cpus().length)),
    interOpNumThreads: 1,
  });
  return session;
}

export type SeparationProgress = (done: number, total: number) => void;

export type ModelSeparation = {
  /** Instrumen mono (mono karena setiap kanal karaoke hanya satu kanal). */
  instrumental: Float32Array;
  /** Laju sampel hasil; selalu laju model. */
  sampleRate: number;
};

/**
 * Pisahkan vokal dari campuran memakai model, lalu kembalikan instrumen mono
 * (drums + bass + other). Vokal tidak dikembalikan karena kanal kanan karaoke
 * memakai audio asli utuh, bukan hasil pemisahan.
 */
export async function runSeparation(
  modelPath: string,
  left: Float32Array,
  right: Float32Array,
  sampleRate: number,
  onProgress?: SeparationProgress,
): Promise<ModelSeparation> {
  const active = await loadSession(modelPath);
  const leftModel = resampleToModelRate(left, sampleRate);
  const rightModel = resampleToModelRate(right, sampleRate);
  const length = Math.min(leftModel.length, rightModel.length);
  if (length === 0) return { instrumental: new Float32Array(0), sampleRate };

  const chunks = planChunks(length);
  const window = crossfadeWindow();
  const accumulator = new Float32Array(length);
  const weight = new Float32Array(length);
  const input = new Float32Array(2 * SEGMENT_SAMPLES);

  for (const [index, chunk] of chunks.entries()) {
    input.fill(0);
    input.set(leftModel.subarray(chunk.start, chunk.end), 0);
    input.set(rightModel.subarray(chunk.start, chunk.end), SEGMENT_SAMPLES);

    const runtime = ort();
    const tensor = new runtime.Tensor('float32', input, [1, 2, SEGMENT_SAMPLES]);
    const output = await active.run({ mix: tensor });
    const stems = output.stems;
    if (!stems) throw new Error('Model tidak mengembalikan keluaran "stems".');

    const instrumental = instrumentFromStems(stems.data, SEGMENT_SAMPLES);
    for (let i = 0; i < chunk.length; i += 1) {
      const gain = window[i];
      accumulator[chunk.start + i] += instrumental[i] * gain;
      weight[chunk.start + i] += gain;
    }

    onProgress?.(index + 1, chunks.length);
  }

  for (let i = 0; i < length; i += 1) {
    if (weight[i] > 1e-8) accumulator[i] /= weight[i];
  }

  return { instrumental: accumulator, sampleRate: MODEL_SAMPLE_RATE };
}
