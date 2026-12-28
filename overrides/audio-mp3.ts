import { Mp3Encoder } from '@breezystack/lamejs';

/**
 * Encoder MP3 untuk ekspor mode Audio.
 *
 * Format tetap: **MP3 CBR 320 kbps, 44,1 kHz, stereo**. Sumber mono digandakan
 * ke dua kanal, dan sumber dengan laju sampel lain (mis. 48 kHz) di-resample
 * lebih dulu supaya header MP3 dan isinya sama-sama 44,1 kHz.
 *
 * Modul ini ditimpa ke `src/lib/audio-mp3.ts` oleh `scripts/sync-renderer.mjs`.
 * Renderer bersama tetap memakai `encodeWav` untuk pilihan WAV lossless.
 */

/** Format ekspor mode Audio yang bisa dipilih di panel ekspor. */
export type AudioExportFormat = 'mp3' | 'wav';

export const MP3_BITRATE_KBPS = 320;
export const MP3_SAMPLE_RATE = 44_100;
export const MP3_CHANNELS = 2;

export type Mp3Input = {
  /** PCM planar; kanal kedua opsional karena berkas mono digandakan. */
  channels: Float32Array[];
  sampleRate: number;
};

/** Resample linear; cukup untuk mengubah 48 kHz menjadi 44,1 kHz. */
function resample(input: Float32Array, from: number, to: number): Float32Array {
  if (from === to || input.length === 0) return input;
  const ratio = to / from;
  const length = Math.max(1, Math.round(input.length * ratio));
  const out = new Float32Array(length);
  for (let i = 0; i < length; i += 1) {
    const position = i / ratio;
    const index = Math.floor(position);
    const fraction = position - index;
    const current = input[index] ?? 0;
    const next = input[index + 1] ?? current;
    out[i] = current + (next - current) * fraction;
  }
  return out;
}

function toInt16(input: Float32Array): Int16Array {
  const out = new Int16Array(input.length);
  for (let i = 0; i < input.length; i += 1) {
    const value = Math.max(-1, Math.min(1, input[i]));
    out[i] = value < 0 ? value * 0x8000 : value * 0x7fff;
  }
  return out;
}

export function encodeMp3(audio: Mp3Input): Blob {
  const first = audio.channels[0] ?? new Float32Array(0);
  const second = audio.channels[1] ?? first;
  const left = toInt16(resample(first, audio.sampleRate, MP3_SAMPLE_RATE));
  const right = toInt16(resample(second, audio.sampleRate, MP3_SAMPLE_RATE));

  // lamejs menulis CBR pada bitrate yang diminta, jadi 320 kbps di sini tetap
  // konstan untuk seluruh berkas.
  const encoder = new Mp3Encoder(MP3_CHANNELS, MP3_SAMPLE_RATE, MP3_BITRATE_KBPS);
  const block = 1152 * 16;
  const parts: BlobPart[] = [];

  for (let offset = 0; offset < left.length; offset += block) {
    const chunkLeft = left.subarray(offset, offset + block);
    const chunkRight = right.subarray(offset, offset + block);
    const encoded = encoder.encodeBuffer(chunkLeft, chunkRight);
    // lamejs mengetik hasilnya sebagai Uint8Array<ArrayBufferLike>; isinya tetap
    // byte MP3 biasa, jadi aman dijadikan bagian Blob.
    if (encoded.length > 0) parts.push(encoded as unknown as BlobPart);
  }

  const tail = encoder.flush();
  if (tail.length > 0) parts.push(tail as unknown as BlobPart);

  return new Blob(parts, { type: 'audio/mpeg' });
}
