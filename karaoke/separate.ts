/**
 * Pemisahan instrumen dari rekaman stereo tanpa model AI.
 *
 * Cara lama (mid/side sederhana) membuang seluruh isi tengah di atas 110 Hz,
 * sehingga drum, body bass, dan instrumen yang di-pan di tengah ikut hilang dan
 * trek instrumen terdengar kopong.
 *
 * Cara sekarang bekerja di domain frekuensi:
 *
 *   mid  = (L + R) / 2   → semua isi tengah, termasuk vokal
 *   side = (L - R) / 2   → isi samping, vokal saling meniadakan di sini
 *
 * `mid` dianalisis dengan STFT. Di setiap bin, dua perkiraan dibuat:
 *
 *   H = median sepanjang waktu  → isi harmonik (nada berkelanjutan: vokal, bass,
 *                                  piano, string)
 *   P = median sepanjang frekuensi → isi perkusif (transien: kick, snare, hat)
 *
 * Vokal adalah isi tengah yang harmonik, jadi yang dibuang hanya bagian itu:
 *
 *   instrumen = IFFT(mid_bin × mask_perkusif) + side × 2
 *
 * Dengan begitu drum, bass, dan semua instrumen samping tetap utuh — drum bahkan
 * ketika berada tepat di tengah. Batasannya tetap jujur: instrumen harmonik yang
 * di-pan tepat di tengah (mis. piano tunggal) tidak bisa dibedakan dari vokal
 * tanpa model pemisah sungguhan, jadi ikut teredam.
 *
 * Kanal kanan karaoke memakai `vocal` = mid apa adanya: seluruh isi rekaman
 * asli, tidak ada yang dibuang.
 */

/** Di bawah frekuensi ini isi tengah selalu dianggap bass, bukan vokal. */
const BASS_CUTOFF_HZ = 110;
/**
 * side = (L - R) / 2, jadi instrumen yang hanya ada di satu sisi kehilangan
 * 6 dB dibanding aslinya. Dikembalikan agar trek instrumen tidak terdengar tipis.
 */
const SIDE_GAIN = 2;

/** Ukuran jendela STFT: 2048 sampel ≈ 46 ms, resolusi ≈ 21,5 Hz. */
const FFT_SIZE = 2048;
const HOP_SIZE = FFT_SIZE / 2;
/** Median sepanjang waktu: 9 bingkai ≈ 210 ms. */
const HARMONIC_FRAMES = 9;
/** Median sepanjang frekuensi: 9 bin ≈ 190 Hz. */
const PERCUSSIVE_BINS = 9;
/**
 * Sisa isi tengah yang dibiarkan lolos (−26 dB). Sedikit isi tengah membuat hasil
 * terdengar lebih wajar; vokal yang tersisa tetap jauh di bawah ambang terdengar.
 */
const MASK_FLOOR = 0.02;
/**
 * Mask dikuadratkan sebelum dipakai. Nada murni tetap menyisakan energi di beberapa
 * bin di sekitarnya (kebocoran jendela Hann), sehingga rasio perkusif/harmonik
 * untuk vokal tidak pernah benar-benar nol; mengkuadratkan menajamkan pemisahannya
 * tanpa mengubah banyak pada drum yang memang lebar pita.
 */
const MASK_SHARPNESS = 2;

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
  /** Instrumen tanpa vokal: drum + bass + isi samping. */
  instrumental: Pcm;
  /** Puncak gabungan sebelum pembatasan; 1 berarti tidak ada penurunan gain. */
  peak: number;
  /** Gain yang diterapkan ke kedua trek agar tidak clipping. */
  gain: number;
};

/* ------------------------------------------------------------------ */
/* FFT                                                                 */
/* ------------------------------------------------------------------ */

type Fft = {
  size: number;
  levels: number;
  reverse: Uint32Array;
  cos: Float64Array;
  sin: Float64Array;
};

function createFft(size: number): Fft {
  const levels = Math.round(Math.log2(size));
  const reverse = new Uint32Array(size);
  for (let i = 0; i < size; i += 1) {
    let value = 0;
    for (let bit = 0; bit < levels; bit += 1) value = (value << 1) | ((i >>> bit) & 1);
    reverse[i] = value;
  }

  const cos = new Float64Array(size / 2);
  const sin = new Float64Array(size / 2);
  for (let i = 0; i < size / 2; i += 1) {
    cos[i] = Math.cos((2 * Math.PI * i) / size);
    sin[i] = Math.sin((2 * Math.PI * i) / size);
  }
  return { size, levels, reverse, cos, sin };
}

/** FFT radix-2 di tempat; `inverse` membalik tanda eksponen dan membagi ukuran. */
function transform(fft: Fft, re: Float64Array, im: Float64Array, inverse: boolean): void {
  const { size, reverse, cos, sin } = fft;

  for (let i = 0; i < size; i += 1) {
    const j = reverse[i];
    if (j <= i) continue;
    const reTmp = re[i];
    const imTmp = im[i];
    re[i] = re[j];
    im[i] = im[j];
    re[j] = reTmp;
    im[j] = imTmp;
  }

  for (let span = 2; span <= size; span <<= 1) {
    const half = span >> 1;
    const step = size / span;
    for (let start = 0; start < size; start += span) {
      for (let k = 0; k < half; k += 1) {
        const twiddle = k * step;
        const wr = cos[twiddle];
        const wi = inverse ? sin[twiddle] : -sin[twiddle];
        const a = start + k;
        const b = a + half;
        const tr = re[b] * wr - im[b] * wi;
        const ti = re[b] * wi + im[b] * wr;
        re[b] = re[a] - tr;
        im[b] = im[a] - ti;
        re[a] += tr;
        im[a] += ti;
      }
    }
  }

  if (inverse) {
    for (let i = 0; i < size; i += 1) {
      re[i] /= size;
      im[i] /= size;
    }
  }
}

/* ------------------------------------------------------------------ */
/* Median kecil                                                        */
/* ------------------------------------------------------------------ */

/** Median dari `count` nilai pertama `values` (pengurutan di tempat). */
function median(values: Float64Array, count: number): number {
  for (let i = 1; i < count; i += 1) {
    const value = values[i];
    let j = i - 1;
    while (j >= 0 && values[j] > value) {
      values[j + 1] = values[j];
      j -= 1;
    }
    values[j + 1] = value;
  }
  return count === 0 ? 0 : values[count >> 1];
}

/* ------------------------------------------------------------------ */
/* Instrumen dari spektrogram                                          */
/* ------------------------------------------------------------------ */

/**
 * Susun ulang isi tengah tanpa bagian harmoniknya (vokal), lalu tambahkan isi
 * samping pada level penuh. Hasilnya satu kanal mono untuk panning kiri.
 */
function spectralInstrumental(mid: Float32Array, side: Float32Array, sampleRate: number): Pcm {
  const length = mid.length;
  const out = new Float32Array(length);
  const weight = new Float32Array(length);

  const fft = createFft(FFT_SIZE);
  const bins = FFT_SIZE / 2 + 1;
  const reIn = new Float64Array(FFT_SIZE);
  const imIn = new Float64Array(FFT_SIZE);
  const reOut = new Float64Array(FFT_SIZE);
  const imOut = new Float64Array(FFT_SIZE);
  const window = new Float64Array(FFT_SIZE);
  for (let i = 0; i < FFT_SIZE; i += 1) {
    window[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / FFT_SIZE);
  }

  const history: Float64Array[] = [];
  const scratch = new Float64Array(Math.max(HARMONIC_FRAMES, PERCUSSIVE_BINS));
  const magnitudes = new Float64Array(bins);

  const setMasked = (bin: number, keep: number): void => {
    reOut[bin] = reIn[bin] * keep;
    imOut[bin] = imIn[bin] * keep;
  };

  const half = (PERCUSSIVE_BINS - 1) / 2;

  for (let start = 0; start < length; start += HOP_SIZE) {
    for (let i = 0; i < FFT_SIZE; i += 1) {
      const index = start + i;
      reIn[i] = index < length ? mid[index] * window[i] : 0;
      imIn[i] = 0;
    }
    transform(fft, reIn, imIn, false);

    for (let bin = 0; bin < bins; bin += 1) {
      magnitudes[bin] = Math.hypot(reIn[bin], imIn[bin]);
    }
    history.push(Float64Array.from(magnitudes));
    if (history.length > HARMONIC_FRAMES) history.shift();

    for (let bin = 0; bin < bins; bin += 1) {
      for (let frame = 0; frame < history.length; frame += 1) scratch[frame] = history[frame][bin];
      const harmonic = median(scratch, history.length);

      let count = 0;
      for (let offset = -half; offset <= half; offset += 1) {
        const index = Math.min(bins - 1, Math.max(0, bin + offset));
        scratch[count] = magnitudes[index];
        count += 1;
      }
      const percussive = median(scratch, count);

      const harmonicEnergy = harmonic * harmonic;
      const percussiveEnergy = percussive * percussive;
      let keep =
        harmonicEnergy + percussiveEnergy > 0
          ? percussiveEnergy / (harmonicEnergy + percussiveEnergy)
          : 0.5;

      // Bass bukan vokal: isi tengah di bawah cutoff selalu dipertahankan, dengan
      // transisi halus sampai dua kali cutoff agar tidak ada garis patah di spektrum.
      const frequency = (bin * sampleRate) / FFT_SIZE;
      if (frequency <= BASS_CUTOFF_HZ) {
        keep = 1;
      } else if (frequency < BASS_CUTOFF_HZ * 2) {
        const blend = (frequency - BASS_CUTOFF_HZ) / BASS_CUTOFF_HZ;
        keep += (1 - keep) * (1 - blend);
      }

      keep = Math.max(MASK_FLOOR, Math.pow(keep, MASK_SHARPNESS));
      setMasked(bin, keep);
      if (bin > 0 && bin < bins - 1) setMasked(FFT_SIZE - bin, keep);
    }

    transform(fft, reOut, imOut, true);

    for (let i = 0; i < FFT_SIZE; i += 1) {
      const index = start + i;
      if (index >= length) break;
      out[index] += reOut[i] * window[i];
      weight[index] += window[i] * window[i];
    }
  }

  for (let i = 0; i < length; i += 1) {
    const scale = weight[i] > 1e-8 ? 1 / weight[i] : 0;
    out[i] = out[i] * scale + side[i] * SIDE_GAIN;
  }

  return out;
}

/* ------------------------------------------------------------------ */
/* API publik                                                          */
/* ------------------------------------------------------------------ */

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

  const instrumental = spectralInstrumental(mid, side, sampleRate);

  // Satu gain untuk kedua trek: keseimbangan audio penuh/instrumen tetap, hanya
  // level keseluruhan yang turun bila hasilnya akan melewati 0 dBFS.
  let peak = 0;
  for (let i = 0; i < length; i += 1) {
    const magnitude = Math.max(Math.abs(mid[i]), Math.abs(instrumental[i]));
    if (magnitude > peak) peak = magnitude;
  }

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
