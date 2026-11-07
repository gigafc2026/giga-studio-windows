/**
 * Pemisahan instrumen dari rekaman stereo tanpa model AI.
 *
 * Hampir semua rekaman stereo komersial menaruh vokal di tengah (mono) dan
 * menyebar instrumen ke kiri/kanan. Dari situ:
 *
 *   mid  = (L + R) / 2   → semua isi tengah: vokal, bass, kick
 *   side = (L - R) / 2   → isi samping; vokal saling meniadakan di sini
 *
 * Kanal kanan karaoke memakai `vocal` = mid apa adanya: seluruh isi rekaman
 * asli, tidak ada yang dibuang.
 *
 * Trek instrumen adalah side ditambah bass yang diambil kembali dari mid lewat
 * low-pass — tanpa itu backing track kehilangan bass dan kick, karena keduanya
 * juga berada di tengah. Drum (kick, snare, hat) juga berada di tengah, jadi
 * bagian tengah yang berbentuk transien dikembalikan utuh; tanpa itu trek
 * instrumen hanya berisi isi samping dan terdengar kopong.
 *
 * Batasannya jujur: ini bukan stem separation berbasis model. Vokal yang direkam
 * tidak di tengah, sumber mono, atau lagu yang instrumennya juga dipusatkan tidak
 * bisa dipisah dengan cara ini. Metode spektrogram (STFT + HPSS) sudah dicoba dan
 * hasilnya lebih buruk untuk musik nyata: mask keras menimbulkan noise dan
 * membuang semua isi tengah yang harmonik (piano, keys, string).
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

/**
 * Drum (kick, snare, hat) hampir selalu berada di tengah, jadi low-pass yang
 * memisahkan bass ikut membuangnya dan trek instrumen menjadi kopong. Bagian
 * tengah yang berupa transien pendek dikembalikan utuh, sementara vokal yang
 * berkelanjutan tetap tersaring karena tidak memicu deteksi transien.
 */
const TRANSIENT_FAST_MS = 4;
/**
 * Acuan level harus jauh lebih pendek daripada jeda antar-pukulan. Dengan 180 ms
 * pukulan hat tiap 250 ms nyaris tidak pernah terlihat sebagai lonjakan, karena
 * acuannya masih tinggi dari pukulan sebelumnya.
 */
const TRANSIENT_SLOW_MS = 60;
/** Berapa kali lipat di atas level rata-rata sebelum sebuah lonjakan dianggap drum. */
const TRANSIENT_RATIO = 1.6;
const DRUM_GAIN = 1.8;
/**
 * Deteksi transien dilakukan per pita, bukan pada seluruh isi tengah: hat yang
 * lembut akan selalu kalah oleh bass dan vokal kalau diukur bersama, padahal di
 * pitanya sendiri ia menonjol jelas.
 */
const BAND_SPLIT_HZ = 1500;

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
  /** Audio asli utuh (mono). Kanal kanan karaoke memakai ini tanpa dipotong. */
  vocal: Pcm;
  /** Isi samping + bass + drum yang dipulihkan dari tengah. */
  instrumental: Pcm;
  /** Puncak gabungan sebelum pembatasan; 1 berarti tidak ada penurunan gain. */
  peak: number;
  /** Gain yang diterapkan ke kedua trek agar tidak clipping. */
  gain: number;
};

/** Biquad low-pass RBJ orde-2 dengan faktor kualitas Q. */
function biquadLowpass(input: Float32Array, sampleRate: number, cutoff: number, q: number): Pcm {
  const w0 = (2 * Math.PI * cutoff) / sampleRate;
  const cos = Math.cos(w0);
  const alpha = Math.sin(w0) / (2 * q);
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
 * Dua biquad bertingkat = 24 dB/oktaf. Q-nya harus berbeda (0,5412 dan 1,3066)
 * untuk mendapatkan Butterworth orde-4: datar di passband. Kalau kedua tingkat
 * memakai Q yang sama, responsnya turun ~3 dB pada 0,75 × cutoff — bass 82 Hz
 * ikut melemah padahal seharusnya utuh.
 */
const BUTTERWORTH_Q = [0.541_196_1, 1.306_562_96];

function lowpass(input: Float32Array, sampleRate: number, cutoff: number): Pcm {
  let out: Pcm = input as Pcm;
  for (const q of BUTTERWORTH_Q) out = biquadLowpass(out, sampleRate, cutoff, q);
  return out;
}

/**
 * Kembalikan bagian sinyal yang berbentuk transien (drum) saja.
 *
 * Amplop cepat menangkap lonjakan, amplop lambat menjadi acuan level sesaat;
 * hanya lonjakan jauh di atas acuan yang dianggap pukulan drum. Vokal yang
 * berkelanjutan mengikuti acuan itu sehingga nyaris tidak ikut terbawa.
 */
function percussiveCenter(input: Float32Array, sampleRate: number): Pcm {
  const fastRelease = Math.exp(-1 / (sampleRate * (TRANSIENT_FAST_MS / 1000)));
  const slowAlpha = 1 - Math.exp(-1 / (sampleRate * (TRANSIENT_SLOW_MS / 1000)));
  const out = new Float32Array(input.length);
  let fast = 0;
  let slow = 0;

  for (let i = 0; i < input.length; i += 1) {
    const magnitude = Math.abs(input[i]);
    fast = magnitude > fast ? magnitude : fast * fastRelease;
    slow += (fast - slow) * slowAlpha;

    const excess = fast - slow * TRANSIENT_RATIO;
    if (excess <= 0) continue;

    // 0 → tidak ada lonjakan, 1 → seluruh isi tengah saat itu adalah drum.
    const amount = Math.min(1, excess / (fast + 1e-9)) * DRUM_GAIN;
    out[i] = input[i] * Math.min(1, amount);
  }
  return out;
}

/**
 * Pisahkan satu blok PCM stereo menjadi audio penuh (mono) dan instrumen tanpa
 * vokal. Fungsi murni: tidak menyentuh DOM, jadi bisa diuji langsung.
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
  const upToSplit = lowpass(mid, sampleRate, BAND_SPLIT_HZ);
  const lowMid = new Float32Array(length);
  const high = new Float32Array(length);
  for (let i = 0; i < length; i += 1) {
    lowMid[i] = upToSplit[i] - bass[i];
    high[i] = mid[i] - upToSplit[i];
  }
  const drumLow = percussiveCenter(lowMid, sampleRate);
  const drumHigh = percussiveCenter(high, sampleRate);
  const instrumental = new Float32Array(length);

  let peak = 0;
  for (let i = 0; i < length; i += 1) {
    const value = side[i] * SIDE_GAIN + bass[i] + drumLow[i] + drumHigh[i];
    instrumental[i] = value;
    const magnitude = Math.max(Math.abs(mid[i]), Math.abs(value));
    if (magnitude > peak) peak = magnitude;
  }

  // Satu gain untuk kedua trek: keseimbangan audio penuh/instrumen tetap, hanya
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

/** Panning keras: instrumen hanya di kiri, audio penuh hanya di kanan. */
export function toKaraokeStereo(separation: Separation): StereoPcm {
  return {
    left: separation.instrumental,
    right: separation.vocal,
    sampleRate: separation.sampleRate,
  };
}
