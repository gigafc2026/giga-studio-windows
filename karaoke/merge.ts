/**
 * Mode "Gabung 2 berkas": dua audio yang sudah ada digabung menjadi satu
 * pasangan trek karaoke, tanpa pemisahan otomatis.
 *
 *  - berkas utama (audio penuh, atau trek audio sebuah video) → kanal kanan
 *  - berkas instrumen → kanal kiri
 *
 * Durasi hasil selalu mengikuti berkas utama karena kanal kanan adalah acuan
 * yang tidak boleh dipotong. Kalau instrumen lebih pendek, ekornya diisi senyap;
 * kalau lebih panjang, kelebihannya dipotong. Keduanya dilaporkan lewat
 * `report` supaya UI bisa memberi tahu pengguna, bukan diam-diam.
 */
import type { Pcm, Separation } from './separate';

export type MergeReport = {
  sampleRate: number;
  /** Panjang hasil dalam sampel; sama dengan panjang berkas utama. */
  length: number;
  /** Durasi instrumen yang hilang karena berkasnya lebih pendek (detik). */
  missingSeconds: number;
  /** Durasi instrumen yang dipotong karena berkasnya lebih panjang (detik). */
  trimmedSeconds: number;
  /** Puncak gabungan sebelum pembatasan level. */
  peak: number;
  /** Gain yang diterapkan ke kedua trek agar tidak clipping. */
  gain: number;
};

export type MergeResult = {
  separation: Separation;
  report: MergeReport;
};

/**
 * Fungsi murni: tidak menyentuh DOM, jadi bisa diuji langsung dengan sinyal
 * sintetis.
 */
export function mergeTwoTracks(
  full: Float32Array,
  instrument: Float32Array,
  sampleRate: number,
): MergeResult {
  const length = full.length;
  const vocal = new Float32Array(length);
  vocal.set(full.subarray(0, length));

  const instrumental = new Float32Array(length);
  const shared = Math.min(length, instrument.length);
  instrumental.set(instrument.subarray(0, shared));

  let peak = 0;
  for (let i = 0; i < length; i += 1) {
    const magnitude = Math.max(Math.abs(vocal[i]), Math.abs(instrumental[i]));
    if (magnitude > peak) peak = magnitude;
  }

  // Satu gain untuk kedua trek supaya keseimbangan audio penuh/instrumen tetap.
  const gain = peak > 1 ? 1 / peak : 1;
  if (gain < 1) {
    for (let i = 0; i < length; i += 1) {
      vocal[i] *= gain;
      instrumental[i] *= gain;
    }
  }

  return {
    separation: { sampleRate, length, vocal, instrumental, peak, gain },
    report: {
      sampleRate,
      length,
      missingSeconds: instrument.length < length ? (length - instrument.length) / sampleRate : 0,
      trimmedSeconds: instrument.length > length ? (instrument.length - length) / sampleRate : 0,
      peak,
      gain,
    },
  };
}

/** Rata-rata semua kanal menjadi mono; dipakai untuk kedua berkas masukan. */
export function downmix(buffer: AudioBuffer): Pcm {
  const { length, numberOfChannels } = buffer;
  const out = new Float32Array(length);
  for (let channel = 0; channel < numberOfChannels; channel += 1) {
    const data = buffer.getChannelData(channel);
    for (let i = 0; i < length; i += 1) out[i] += data[i] / numberOfChannels;
  }
  return out;
}
