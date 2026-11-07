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

/**
 * Batas atas trek bass. Vokal pria bisa turun sampai ~100 Hz, jadi filter ini
 * harus tajam: low-pass dangkal sempat meloloskan fundamental vokal dan itu
 * terdengar sebagai suara penyanyi yang masih jelas di trek instrumen.
 */
const BASS_CUTOFF_HZ = 110;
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

/** Biquad low-pass RBJ orde-2; dipakai bertingkat untuk mendapatkan 24 dB/oktaf. */
function biquadLowpass(input: Float32Array, sampleRate: number, cutoff: number): Pcm {
  const w0 = (2 * Math.PI * cutoff) / sampleRate;
  const cos = Math.cos(w0);
  const alpha = Math.sin(w0) / (2 * Math.SQRT1_2);
  const b0 = (1 - cos) / 2;
  const b1 = 1 - cos;
  const b2 = b0;
  const a0 = 1 + alpha;
  const a1 = -2 * cos;
  const a2 = 1 - alpha;

  const out = new Float32Array(input.length);
  let x1 = 0;
  let x2 = 0;
  let y1 = 0;
  let y2 = 0;
  for (let i = 0; i < input.length; i += 1) {
    const x = input[i];
    const y = (b0 * x + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2) / a0;
    out[i] = y;
    x2 = x1;
    x1 = x;
    y2 = y1;
    y1 = y;
  }
  return out;
}

/**
 * Dua biquad bertingkat = 24 dB/oktaf, tetap datar sampai ~80 Hz sehingga bass
 * dan kick tidak ikut melemah, tetapi komponen vokal di atas 200 Hz tertahan
 * jauh lebih dalam daripada filter satu-pole sebelumnya.
 */
function lowpass(input: Float32Array, sampleRate: number, cutoff: number): Pcm {
  return biquadLowpass(biquadLowpass(input, sampleRate, cutoff), sampleRate, cutoff);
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

/** Panning keras: instrumen hanya di kiri, vokal hanya di kanan. */
export function toKaraokeStereo(separation: Separation): StereoPcm {
  return {
    left: separation.instrumental,
    right: separation.vocal,
    sampleRate: separation.sampleRate,
  };
}
