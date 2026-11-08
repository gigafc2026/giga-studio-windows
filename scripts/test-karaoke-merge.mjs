#!/usr/bin/env node
/**
 * Uji `mergeTwoTracks()` di karaoke/merge.ts (mode "Gabung 2 berkas").
 *
 * Jalur ini tidak memakai pemisahan otomatis, jadi yang perlu dibuktikan
 * sederhana tetapi harus tepat: durasi mengikuti berkas utama, instrumen
 * dipotong atau diisi senyap sesuai panjangnya, audio utama tidak diubah, gain
 * anti-clipping berlaku sama untuk kedua trek, dan kanal tetap
 * instrumen → kiri / audio utama → kanan.
 *
 * Jalankan: npm run test:karaoke
 */
import assert from 'node:assert/strict';

import { mergeTwoTracks } from '../karaoke/merge.ts';
import { toKaraokeStereo } from '../karaoke/separate.ts';

const FS = 44_100;

function tone(seconds, freq, amp) {
  const length = Math.round(seconds * FS);
  const out = new Float32Array(length);
  for (let i = 0; i < length; i += 1) out[i] = amp * Math.sin((2 * Math.PI * freq * i) / FS);
  return out;
}

let checks = 0;
function check(name, run) {
  run();
  checks += 1;
  console.log(`  LULUS  ${name}`);
}

console.log('\nUji gabung dua berkas (berkas utama + audio instrumen, 44,1 kHz)\n');

check('durasi hasil mengikuti berkas utama, instrumen pendek diisi senyap', () => {
  const full = tone(3, 440, 0.5);
  const instrument = tone(2, 220, 0.4);
  const { separation, report } = mergeTwoTracks(full, instrument, FS);

  assert.equal(separation.length, full.length);
  assert.equal(separation.instrumental.length, full.length);
  assert.equal(report.missingSeconds, 1);
  assert.equal(report.trimmedSeconds, 0);
  // Awal instrumen tersalin apa adanya…
  assert.equal(separation.instrumental[0], instrument[0]);
  assert.equal(separation.instrumental[instrument.length - 1], instrument[instrument.length - 1]);
  // …dan ekornya senyap, bukan berisi sisa data.
  for (let i = instrument.length; i < full.length; i += 1) {
    assert.equal(separation.instrumental[i], 0);
  }
});

check('instrumen lebih panjang dipotong di akhir', () => {
  const full = tone(2, 440, 0.5);
  const instrument = tone(3, 220, 0.4);
  const { separation, report } = mergeTwoTracks(full, instrument, FS);

  assert.equal(separation.length, full.length);
  assert.equal(separation.instrumental.length, full.length);
  assert.ok(Math.abs(report.trimmedSeconds - 1) < 1e-6);
  assert.equal(report.missingSeconds, 0);
  assert.equal(separation.instrumental[0], instrument[0]);
});

check('audio utama tidak diubah dan masuk kanal kanan', () => {
  const full = tone(1, 440, 0.5);
  const instrument = tone(1, 220, 0.4);
  const { separation } = mergeTwoTracks(full, instrument, FS);

  for (let i = 0; i < full.length; i += 97) assert.equal(separation.vocal[i], full[i]);

  const stereo = toKaraokeStereo(separation);
  assert.equal(stereo.left, separation.instrumental);
  assert.equal(stereo.right, separation.vocal);
  assert.equal(stereo.sampleRate, FS);
});

check('gain anti-clipping berlaku sama untuk kedua trek', () => {
  const full = tone(1, 440, 1.2);
  const instrument = tone(1, 220, 0.9);
  const { separation, report } = mergeTwoTracks(full, instrument, FS);

  assert.ok(Math.abs(report.peak - 1.2) < 1e-4);
  assert.ok(Math.abs(separation.gain - 1 / 1.2) < 1e-6);
  assert.ok(Math.abs(separation.vocal[1000] / full[1000] - separation.gain) < 1e-6);
  assert.ok(Math.abs(separation.instrumental[1000] / instrument[1000] - separation.gain) < 1e-6);
  assert.ok(Math.abs(separation.vocal[1000]) <= 1);
  assert.ok(Math.abs(separation.instrumental[1000]) <= 1);
});

check('tanpa clipping gain tetap 1 (tidak menurunkan level)', () => {
  const { separation } = mergeTwoTracks(tone(1, 440, 0.5), tone(1, 220, 0.4), FS);
  assert.equal(separation.gain, 1);
  // Nilai sinus float32 tidak persis 0,5, jadi dibandingkan dengan toleransi.
  assert.ok(Math.abs(separation.peak - 0.5) < 1e-6);
});

check('instrumen kosong menghasilkan kanal kiri senyap penuh', () => {
  const full = tone(1, 440, 0.5);
  const { separation, report } = mergeTwoTracks(full, new Float32Array(0), FS);
  assert.equal(separation.length, full.length);
  assert.equal(report.missingSeconds, 1);
  for (const value of separation.instrumental) assert.equal(value, 0);
});

console.log(`\n${checks} uji gabung dua berkas lolos.\n`);
