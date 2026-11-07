/**
 * Bagian murni dari pipeline htdemucs ONNX: tanpa Electron, tanpa ONNX Runtime,
 * sehingga bisa diuji langsung dengan `node scripts/test-demucs-pipeline.mjs`.
 *
 * Model memakai bentuk input tetap dan urutan stem yang tetap:
 *
 *   input  `mix`   [1, 2, 343980]  — 7,8 detik stereo 44,1 kHz
 *   output `stems` [1, 4, 2, 343980] — drums, bass, other, vocals
 *
 * Audio yang lebih panjang dipotong menjadi segmen yang saling tumpang-tindih
 * seperempat segmen, lalu digabung lagi dengan jendela crossfade linear — sama
 * seperti referensi `infer.py` milik eksportir model.
 */

/** Laju sampel yang diwajibkan model. */
export const MODEL_SAMPLE_RATE = 44_100;

/** 7,8 detik @ 44,1 kHz: panjang tetap input model. */
export const SEGMENT_SAMPLES = 343_980;

/** Urutan stem pada output model. */
export const STEM_ORDER = ['drums', 'bass', 'other', 'vocals'] as const;
export type StemName = (typeof STEM_ORDER)[number];

/** Indeks stem yang membentuk instrumen (semuanya kecuali vokal). */
const INSTRUMENT_STEMS = [0, 1, 2] as const;

/** Panjang tumpang-tindih antar-segmen: seperempat segmen. */
export const OVERLAP_SAMPLES = SEGMENT_SAMPLES >> 2;

/** Jarak antar-awal segmen. */
export const STRIDE_SAMPLES = SEGMENT_SAMPLES - OVERLAP_SAMPLES;

export type ChunkPlan = {
  start: number;
  /** Akhir data asli di segmen ini (boleh kurang dari `SEGMENT_SAMPLES`). */
  end: number;
  /** Panjang data yang dipakai dari output model. */
  length: number;
};

/**
 * Bagi audio sepanjang `total` sampel menjadi segmen yang saling tumpang-tindih.
 *
 * Jumlah segmen dibuat seminimal mungkin yang masih menutup seluruh audio: satu
 * segmen tambahan hanya perlu kalau sisa audio melewati satu langkah. Referensi
 * `infer.py` memakai `ceil(total / stride)` yang membuat segmen terakhir berisi
 * beberapa milidetik saja untuk audio yang panjangnya tepat kelipatan.
 */
export function planChunks(total: number): ChunkPlan[] {
  if (total <= 0) return [];
  const count = Math.max(1, Math.ceil((total - OVERLAP_SAMPLES) / STRIDE_SAMPLES));
  const chunks: ChunkPlan[] = [];
  for (let index = 0; index < count; index += 1) {
    const start = index * STRIDE_SAMPLES;
    const end = Math.min(start + SEGMENT_SAMPLES, total);
    chunks.push({ start, end, length: Math.max(0, end - start) });
  }
  return chunks;
}

/**
 * Jendela crossfade: 1 di tengah, naik linear di awal dan turun linear di akhir
 * sepanjang tumpang-tindih. Dipakai juga sebagai bobot saat menjumlahkan segmen.
 */
export function crossfadeWindow(): Float32Array {
  const window = new Float32Array(SEGMENT_SAMPLES);
  window.fill(1);
  // Tidak dimulai dari nol: bobot nol di sampel pertama akan membuat sampel itu
  // hilang setelah pembagian dengan total bobot.
  for (let i = 0; i < OVERLAP_SAMPLES; i += 1) {
    const value = (i + 1) / (OVERLAP_SAMPLES + 1);
    window[i] = value;
    window[SEGMENT_SAMPLES - 1 - i] = value;
  }
  return window;
}

/**
 * Resample linear ke laju model. Dekode di jendela Karaoke sudah memakai
 * 44,1 kHz (`new AudioContext({ sampleRate: 44_100 })`), jadi jalur ini hanya
 * cadangan bila sumbernya tidak mengikuti laju itu.
 */
export function resampleToModelRate(input: Float32Array, sampleRate: number): Float32Array {
  if (sampleRate === MODEL_SAMPLE_RATE || input.length === 0) return input;
  const ratio = MODEL_SAMPLE_RATE / sampleRate;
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

/**
 * Jumlahkan stem instrumen (drums + bass + other) menjadi satu kanal mono.
 *
 * `stems` memakai tata letak keluaran model: [4][2][frames]. Rata-rata kanal
 * dipakai supaya isi yang di-pan kiri/kanan tidak menjadi dua kali lebih kuat
 * hanya karena kedua kanal dijumlahkan.
 */
export function instrumentFromStems(stems: Float32Array, frames: number): Float32Array {
  const out = new Float32Array(frames);
  const channelStride = frames;
  const stemStride = 2 * frames;

  for (const stem of INSTRUMENT_STEMS) {
    const base = stem * stemStride;
    for (let i = 0; i < frames; i += 1) {
      out[i] += (stems[base + i] + stems[base + channelStride + i]) / 2;
    }
  }
  return out;
}
