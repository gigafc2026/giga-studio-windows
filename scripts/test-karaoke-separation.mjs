#!/usr/bin/env node
/**
 * Uji objektif hasil `separate()` di karaoke/separate.ts.
 *
 * Sinyalnya disintesis, jadi jawabannya diketahui persis: vokal di tengah,
 * bass/kick di tengah, dan instrumen tersebar ke samping. Pemisahan bekerja di
 * domain frekuensi (STFT + HPSS), jadi yang diuji adalah hasil akhirnya: vokal
 * harmonik tengah hilang dari trek instrumen, sedangkan drum, bass, dan isi
 * samping tetap utuh. Setiap komponen lalu diukur dengan DFT satu bin
 * pada frekuensinya, sehingga kebocoran antar-trek bisa dinyatakan dalam dB
 * dan tidak bergantung pada selera mendengarkan.
 *
 * Pengukuran dinormalkan dengan `separation.gain`, jadi angkanya menggambarkan
 * kualitas pemisahan saja, bukan penurunan level anti-clipping.
 *
 * Skenario terakhir menambahkan drum di tengah (kick, snare, hat). Trek instrumen
 * harus tetap memuat drum itu; tanpa itu hasil panning terdengar kopong meskipun
 * kebocoran vokalnya sangat rendah.
 *
 * Jalankan: npm run test:karaoke
 */
import { separate } from '../karaoke/separate.ts';

const FS = 44_100;
const SECONDS = 4;
const N = FS * SECONDS;

/** Frekuensi komponen uji. */
const VOCAL_HZ = 220;
const BASS_HZ = 82.4;
const SIDE_HZ = 330;

function sine(freq, amp, phase = 0) {
  const out = new Float32Array(N);
  for (let i = 0; i < N; i += 1) {
    out[i] = amp * Math.sin(2 * Math.PI * freq * (i / FS) + phase);
  }
  return out;
}

function add(...signals) {
  const out = new Float32Array(N);
  for (const signal of signals) {
    for (let i = 0; i < N; i += 1) out[i] += signal[i];
  }
  return out;
}

function scaled(signal, factor) {
  const out = new Float32Array(N);
  for (let i = 0; i < N; i += 1) out[i] = signal[i] * factor;
  return out;
}

/** Salinan tertunda, untuk meniru ekor reverb yang membuat vokal tidak lagi mono. */
function delayed(signal, milliseconds) {
  const shift = Math.round((milliseconds / 1000) * FS);
  const out = new Float32Array(N);
  for (let i = shift; i < N; i += 1) out[i] = signal[i - shift];
  return out;
}

/** Amplitudo satu bin (Hann) — untuk sinus murni hasilnya ≈ amplitudo aslinya. */
function amplitudeAt(signal, freq) {
  const omega = (2 * Math.PI * freq) / FS;
  let re = 0;
  let im = 0;
  let norm = 0;
  for (let i = 0; i < signal.length; i += 1) {
    const window = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (signal.length - 1));
    re += signal[i] * window * Math.cos(omega * i);
    im -= signal[i] * window * Math.sin(omega * i);
    norm += window;
  }
  return (2 * Math.hypot(re, im)) / norm;
}

const db = (ratio) => 20 * Math.log10(ratio);

/* ------------------------------------------------------------------ */
/* Skenario                                                            */
/* ------------------------------------------------------------------ */

const vocalRef = add(sine(VOCAL_HZ, 0.3), sine(VOCAL_HZ * 2, 0.18), sine(VOCAL_HZ * 4, 0.1));
const bassRef = add(sine(BASS_HZ, 0.35), sine(BASS_HZ * 2, 0.15));
const leftInstrumentRef = add(sine(SIDE_HZ, 0.22), sine(SIDE_HZ * 4, 0.12));
const rightInstrumentRef = add(sine(SIDE_HZ * 1.19, 0.22), sine(SIDE_HZ * 4.75, 0.12));

const scenarios = [
  {
    name: 'vokal tengah (ideal)',
    // Kasus ideal: vokal benar-benar mono di tengah, seperti asumsi algoritmanya.
    expectSide: true,
    left: add(vocalRef, bassRef, leftInstrumentRef),
    right: add(vocalRef, bassRef, rightInstrumentRef),
  },
  {
    name: 'vokal melebar + reverb',
    expectSide: true,
    left: add(vocalRef, scaled(delayed(vocalRef, 15), 0.12), bassRef, leftInstrumentRef),
    right: add(scaled(vocalRef, 0.82), scaled(delayed(vocalRef, 23), 0.18), bassRef, rightInstrumentRef),
  },
  {
    name: 'sumber mono',
    // Tidak ada kanal samping sama sekali: trek instrumen hanya bisa berisi bass.
    expectSide: false,
    left: add(vocalRef, bassRef, leftInstrumentRef),
    right: add(vocalRef, bassRef, leftInstrumentRef),
  },
];

/* ------------------------------------------------------------------ */
/* Laporan                                                             */
/* ------------------------------------------------------------------ */

const rows = [];
let failures = 0;

function record(scenario, metric, value, rule, limit, note) {
  const passed = rule === 'info' ? null : rule === 'min' ? value >= limit : value <= limit;
  if (passed === false) failures += 1;
  rows.push({
    scenario,
    metric,
    value: `${value.toFixed(1)} dB`,
    verdict: passed === null ? 'info' : passed ? 'LULUS' : 'GAGAL',
    note,
  });
}

for (const { name, left, right, expectSide } of scenarios) {
  const separation = separate(left, right, FS);
  // Level kedua trek sama-sama dikalikan `gain`, jadi dibalik agar yang terukur
  // hanya kualitas pemisahan.
  const scale = 1 / separation.gain;
  const stem = (signal, freq) => amplitudeAt(signal, freq) * scale;

  const vocalStem = stem(separation.vocal, VOCAL_HZ);
  const vocalInInstrument = stem(separation.instrumental, VOCAL_HZ);
  const bassInVocal = stem(separation.vocal, BASS_HZ);
  const bassInInstrument = stem(separation.instrumental, BASS_HZ);
  const sideInInstrument = stem(separation.instrumental, SIDE_HZ);
  const sideInVocal = stem(separation.vocal, SIDE_HZ);

  record(name, 'audio penuh (kanal kanan)', db(vocalStem / amplitudeAt(vocalRef, VOCAL_HZ)), 'min', -2.5, 'audio asli tidak boleh ikut terpotong');
  record(name, 'vokal bocor ke trek instrumen', db(vocalInInstrument / vocalStem), 'max', -18, 'semakin kecil semakin baik');
  record(name, 'bass di audio penuh', db(bassInVocal / amplitudeAt(bassRef, BASS_HZ)), 'info', 0, 'audio penuh memang memuat bass');
  record(name, 'bass di trek instrumen (retensi)', db(bassInInstrument / amplitudeAt(bassRef, BASS_HZ)), 'min', -3, 'bass harus ikut trek instrumen');
  record(
    name,
    'instrumen samping di trek instrumen',
    db(sideInInstrument / amplitudeAt(leftInstrumentRef, SIDE_HZ)),
    expectSide ? 'min' : 'info',
    -2,
    expectSide ? 'SIDE_GAIN memulihkan level' : 'sumber mono tidak punya isi samping',
  );
  record(name, 'instrumen bocor ke audio penuh', db(sideInVocal / amplitudeAt(leftInstrumentRef, SIDE_HZ)), 'info', 0, 'audio penuh memang memuat instrumen');
}

/* ------------------------------------------------------------------ */
/* Perkusif tengah: drum tidak boleh hilang dari trek instrumen         */
/* ------------------------------------------------------------------ */

let seed = 20_240_517;
const noise = () => {
  seed = (seed * 1_103_515_245 + 12_345) & 0x7fffffff;
  return (seed / 0x7fffffff) * 2 - 1;
};

/** Pukulan berulang; `shape` menerima umur pukulan 0–1 dan indeks sampelnya. */
function hits(periodSec, decaySec, shape) {
  const out = new Float32Array(N);
  const period = Math.round(periodSec * FS);
  const decay = Math.round(decaySec * FS);
  for (let start = 0; start < N; start += period) {
    for (let k = 0; k < decay && start + k < N; k += 1) {
      out[start + k] += shape(k / decay, start + k);
    }
  }
  return out;
}

const kick = hits(0.5, 0.16, (u, i) => 0.6 * Math.exp(-u * 9) * Math.sin((2 * Math.PI * 62 * i) / FS));
const snare = hits(1, 0.12, (u) => 0.3 * Math.exp(-u * 12) * noise());
const hats = hits(0.25, 0.04, (u) => 0.12 * Math.exp(-u * 30) * noise());
const drums = add(kick, snare, hats);

const drumSep = separate(
  add(vocalRef, bassRef, drums, leftInstrumentRef),
  add(vocalRef, bassRef, drums, rightInstrumentRef),
  FS,
);

/** Seberapa besar sebuah komponen tetap hadir, diukur lewat inner product. */
function componentGain(signal, component) {
  let num = 0;
  let den = 0;
  for (let i = 0; i < signal.length; i += 1) {
    num += signal[i] * component[i];
    den += component[i] * component[i];
  }
  return Math.abs(num / den);
}

const drumRetention = componentGain(drumSep.instrumental, drums) / drumSep.gain;
const drumVocalLeak =
  componentGain(drumSep.instrumental, vocalRef) / componentGain(drumSep.vocal, vocalRef);

record(
  'drum tengah',
  'drum di trek instrumen (retensi)',
  db(drumRetention),
  'min',
  -18,
  'kick/snare/hat tidak boleh hilang',
);
record(
  'drum tengah',
  'vokal bocor ke trek instrumen',
  db(drumVocalLeak),
  'max',
  -15,
  'drum dipulihkan tanpa vokal ikut terbawa',
);

const width = Math.max(...rows.map((row) => row.scenario.length));
const metricWidth = Math.max(...rows.map((row) => row.metric.length));
console.log('\nUji pemisahan vokal/instrumen (sinyal sintetis, 44,1 kHz)\n');
for (const row of rows) {
  console.log(
    `${row.scenario.padEnd(width)}  ${row.metric.padEnd(metricWidth)}  ${row.value.padStart(9)}  ${row.verdict.padEnd(5)}  ${row.note}`,
  );
}
console.log(`\n${failures === 0 ? 'Semua ambang wajib terpenuhi.' : `${failures} ambang wajib tidak terpenuhi.`}\n`);
process.exit(failures === 0 ? 0 : 1);
