/**
 * Worker thread untuk inferensi htdemucs.
 *
 * Pemisahan memakan beberapa menit dan beberapa GB RAM; kalau dijalankan di
 * proses utama, seluruh UI Electron ikut membeku. Worker ini hanya menerima
 * PCM, menjalankan model, melaporkan progres, lalu mengirim instrumen kembali.
 */
import { parentPort, workerData } from 'node:worker_threads';

import { runSeparation } from './demucs.js';

type Payload = {
  modelPath: string;
  left: Float32Array;
  right: Float32Array;
  sampleRate: number;
};

const payload = workerData as Payload;

try {
  const result = await runSeparation(
    payload.modelPath,
    payload.left,
    payload.right,
    payload.sampleRate,
    (done, total) => parentPort?.postMessage({ type: 'progress', done, total }),
  );
  const buffer = result.instrumental.buffer as ArrayBuffer;
  parentPort?.postMessage(
    { type: 'done', instrumental: result.instrumental, sampleRate: result.sampleRate },
    [buffer],
  );
} catch (error) {
  parentPort?.postMessage({
    type: 'error',
    message: error instanceof Error ? error.message : String(error),
  });
}
