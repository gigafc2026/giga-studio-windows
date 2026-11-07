/**
 * Pemisahan vokal/instrumen tanpa model AI.
 *
 * Hampir semua rekaman stereo komersial menaruh vokal di tengah (mono) dan
 * menyebar instrumen ke kiri/kanan. Dari situ:
 *
 *   mid  = (L + R) / 2   → semua isi tengah: vokal, bass, kick
 *   side = (L - R) / 2   → isi samping; vokal saling meniadakan di sini
 *
 * "Vokal" adalah mid apa adanya. "Instrumen" adalah side ditambah bass yang
 * diambil kembali dari mid lewat low-pass — tanpa itu backing track kehilangan
 * bass dan kick, karena keduanya juga berada di tengah.
 *
 * Batasannya jujur: ini bukan stem separation berbasis model. Vokal yang direkam
 * tidak di tengah, sumber mono, atau lagu yang instrumennya juga dipusatkan tidak
 * bisa dipisah dengan cara ini.
 */

const BASS_CUTOFF_HZ = 180;
/**
 * side = (L - R) / 2, jadi instrumen yang hanya ada di satu sisi kehilangan
 * 6 dB dibanding aslinya. Dikembalikan agar trek instrumen tidak terdengar tipis.
 */
const SIDE_GAIN = 2;

/** PCM yang dijamin berbasis `ArrayBuffer`, bukan `SharedArrayBuffer`: hanya
 *  bentuk itu yang bisa langsung dipakai `copyToChannel` dan `Blob`. */
export type Pcm = Float32Array<ArrayBuffer>;

export type StereoPcm = {
  left: Pcm;
  right: Pcm;
  sampleRate: number;
};

export type Separation = {
  sampleRate: number;
  length: number;
  /** Isi kanal tengah: vokal (plus bass/kick yang ikut di tengah). */
  vocal: Pcm;
  /** Isi kanal samping + bass yang dikembalikan. */
  instrumental: Pcm;
  /** Puncak gabungan sebelum pembatasan; 1 berarti tidak ada penurunan gain. */
  peak: number;
  /** Gain yang diterapkan ke kedua trek agar tidak clipping. */
  gain: number;
};

/** One-pole low-pass, dijalankan dua kali supaya kemiringannya ±12 dB/oktaf. */
function lowpass(input: Float32Array, sampleRate: number, cutoff: number): Pcm {
  const out = new Float32Array(input.length);
  const alpha = 1 - Math.exp((-2 * Math.PI * cutoff) / sampleRate);
  let y = 0;
  for (let i = 0; i < input.length; i += 1) {
    y += alpha * (input[i] - y);
    out[i] = y;
  }
  y = 0;
  for (let i = 0; i < out.length; i += 1) {
    y += alpha * (out[i] - y);
    out[i] = y;
  }
  return out;
}

/**
 * Pisahkan satu blok PCM stereo menjadi trek vokal (tengah) dan instrumen
 * (samping + bass). Fungsi murni: tidak menyentuh DOM, jadi bisa diuji langsung.
 */
export function separate(left: Float32Array, right: Float32Array, sampleRate: number): Separation {
  const length = Math.min(left.length, right.length);
  const mid = new Float32Array(length);
  const side = new Float32Array(length);

  for (let i = 0; i < length; i += 1) {
    const l = left[i];
    const r = right[i];
    mid[i] = (l + r) / 2;
    side[i] = (l - r) / 2;
  }

  const bass = lowpass(mid, sampleRate, BASS_CUTOFF_HZ);
  const instrumental = new Float32Array(length);

  let peak = 0;
  for (let i = 0; i < length; i += 1) {
    const value = side[i] * SIDE_GAIN + bass[i];
    instrumental[i] = value;
    const magnitude = Math.max(Math.abs(mid[i]), Math.abs(value));
    if (magnitude > peak) peak = magnitude;
  }

  // Satu gain untuk kedua trek: keseimbangan vokal/instrumen tetap, hanya
  // level keseluruhan yang turun bila hasilnya akan melewati 0 dBFS.
  const gain = peak > 1 ? 1 / peak : 1;
  if (gain < 1) {
    for (let i = 0; i < length; i += 1) {
      mid[i] *= gain;
      instrumental[i] *= gain;
    }
  }

  return { sampleRate, length, vocal: mid, instrumental, peak, gain };
}

/** Panning keras: vokal hanya di kiri, instrumen hanya di kanan. */
export function toKaraokeStereo(separation: Separation): StereoPcm {
  return {
    left: separation.vocal,
    right: separation.instrumental,
    sampleRate: separation.sampleRate,
  };
}
