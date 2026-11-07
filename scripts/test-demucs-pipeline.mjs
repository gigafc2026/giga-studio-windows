#!/usr/bin/env node
/**
 * Uji bagian murni pipeline htdemucs: perencanaan segmen, jendela crossfade,
 * rekonstruksi overlap-add, resampling, dan penggabungan stem menjadi instrumen.
 *
 * Yang diuji di sini bukan kualitas model (itu urusan audio sungguhan), tetapi
 * aritmetika yang kalau salah akan menghasilkan potongan/gap atau level yang
 * berubah-ubah di sambungan segmen.
 *
 * Jalankan: npm run test:demucs
 */
import assert from 'node:assert/strict';
import {
  SEGMENT_SAMPLES,
  OVERLAP_SAMPLES,
  STRIDE_SAMPLES,
  planChunks,
  crossfadeWindow,
  resampleToModelRate,
  instrumentFromStems,
  MODEL_SAMPLE_RATE,
} from '../electron/demucs-dsp.ts';

const failures = [];
function check(name, fn) {
  try {
    fn();
    console.log(`  LULUS  ${name}`);
  } catch (error) {
    failures.push(name);
    console.log(`  GAGAL  ${name}: ${error.message}`);
  }
}

console.log('\nUji pipeline htdemucs ONNX\n');

check('segmen menutup seluruh audio tanpa celah', () => {
  for (const total of [1, 1000, STRIDE_SAMPLES, SEGMENT_SAMPLES, SEGMENT_SAMPLES + 1, 10 * STRIDE_SAMPLES + 123]) {
    const chunks = planChunks(total);
    assert.ok(chunks.length > 0, `tidak ada segmen untuk ${total}`);
    assert.equal(chunks[0].start, 0);
    assert.equal(chunks.at(-1).end, total);
    for (let i = 1; i < chunks.length; i += 1) {
      assert.ok(chunks[i].start < chunks[i - 1].end, 'segmen berikutnya harus tumpang-tindih');
    }
    for (const chunk of chunks) {
      assert.ok(chunk.length > 0 && chunk.length <= SEGMENT_SAMPLES);
    }
  }
});

check('jumlah segmen mengikuti strategi stride 3/4 segmen', () => {
  assert.equal(STRIDE_SAMPLES, SEGMENT_SAMPLES - OVERLAP_SAMPLES);
  assert.equal(planChunks(SEGMENT_SAMPLES).length, 1);
  assert.equal(planChunks(SEGMENT_SAMPLES + 1).length, 2);
  assert.equal(planChunks(STRIDE_SAMPLES * 4).length, 4);
  assert.equal(planChunks(STRIDE_SAMPLES * 4 + 1).length, 4);
});

check('jendela crossfade naik di awal, datar di tengah, turun di akhir', () => {
  const window = crossfadeWindow();
  assert.equal(window.length, SEGMENT_SAMPLES);
  assert.ok(window[0] > 0, 'bobot sampel pertama harus positif');
  assert.ok(Math.abs(window[0] - 1 / (OVERLAP_SAMPLES + 1)) < 1e-6);
  assert.ok(Math.abs(window[OVERLAP_SAMPLES - 1] - OVERLAP_SAMPLES / (OVERLAP_SAMPLES + 1)) < 1e-6);
  assert.equal(window[SEGMENT_SAMPLES / 2], 1);
  for (let i = 0; i < OVERLAP_SAMPLES; i += 1) {
    assert.ok(Math.abs(window[i] - window[SEGMENT_SAMPLES - 1 - i]) < 1e-6, 'jendela harus simetris');
  }
});

check('overlap-add memberi level konstan untuk sinyal tetap', () => {
  const total = STRIDE_SAMPLES * 5 + 777;
  const window = crossfadeWindow();
  const sum = new Float32Array(total);
  const weight = new Float32Array(total);

  for (const chunk of planChunks(total)) {
    for (let i = 0; i < chunk.length; i += 1) {
      sum[chunk.start + i] += window[i];
      weight[chunk.start + i] += window[i];
    }
  }

  for (let i = 0; i < total; i += 1) {
    assert.ok(weight[i] > 0, `bobot nol di sampel ${i}`);
    const level = sum[i] / weight[i];
    assert.ok(Math.abs(level - 1) < 1e-5, `level ${level} di sampel ${i}`);
  }
});

check('resampling mempertahankan laju model dan panjang yang wajar', () => {
  const same = new Float32Array([0, 1, 2, 3]);
  assert.equal(resampleToModelRate(same, MODEL_SAMPLE_RATE), same);

  const source = new Float32Array(48_000);
  for (let i = 0; i < source.length; i += 1) source[i] = Math.sin((2 * Math.PI * 440 * i) / 48_000);
  const resampled = resampleToModelRate(source, 48_000);
  assert.equal(resampled.length, Math.round((48_000 * MODEL_SAMPLE_RATE) / 48_000));
  for (const value of resampled) assert.ok(Number.isFinite(value) && Math.abs(value) <= 1.001);
});

check('stem instrumen menjumlahkan drums, bass, other dan mengabaikan vokal', () => {
  const frames = 4;
  const stems = new Float32Array(4 * 2 * frames);
  const fill = (stem, left, right) => {
    const base = stem * 2 * frames;
    for (let i = 0; i < frames; i += 1) {
      stems[base + i] = left;
      stems[base + frames + i] = right;
    }
  };
  fill(0, 1, 1); // drums
  fill(1, 2, 2); // bass
  fill(2, 3, 3); // other
  fill(3, 100, 100); // vocals — harus diabaikan

  const mono = instrumentFromStems(stems, frames);
  assert.deepEqual([...mono], [6, 6, 6, 6]);

  // Isi yang hanya di kanan kiri harus dirata-ratakan, bukan dijumlahkan.
  const panned = new Float32Array(4 * 2 * frames);
  panned[0] = 1; // drums kanal kiri saja
  assert.equal(instrumentFromStems(panned, frames)[0], 0.5);
});

console.log(
  failures.length === 0
    ? `\nSemua uji pipeline lolos.\n`
    : `\n${failures.length} uji pipeline gagal.\n`,
);
process.exit(failures.length === 0 ? 0 : 1);
