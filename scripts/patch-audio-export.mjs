/**
 * Mengubah ekspor mode Audio pada renderer bersama (`AudioEditor.tsx`) dari WAV
 * menjadi MP3, tanpa menduplikasi seluruh komponennya di repo ini.
 *
 * Pencocokan tidak bergantung pada format persis: baris baru CRLF (checkout
 * Windows) dinormalisasi dulu, dan impor `../lib/audio` diurai per nama
 * sehingga urutan maupun susunannya boleh berubah. Bagian penting tetap wajib
 * ditemukan — kalau renderer bersama berubah dan ekspornya tidak lagi bisa
 * dialihkan, sinkronisasi berhenti supaya build Windows tidak diam-diam
 * kembali mengekspor WAV.
 */

const AUDIO_IMPORT = /import\s*\{([\s\S]*?)\}\s*from\s*(['"])\.\.\/lib\/audio\2;?/;
const MP3_IMPORT = "import { encodeMp3 } from '../lib/audio-mp3';";

const TEXT_REPLACEMENTS = [
  [/Ekspor & bagikan WAV/g, 'Ekspor & bagikan MP3'],
  [/Ekspor WAV/g, 'Ekspor MP3'],
  [/\(WAV\)/g, '(MP3)'],
  [/Menyusun berkas WAV…/g, 'Menyusun berkas MP3…'],
  [
    /diekspor sebagai WAV[^.\n]*/g,
    'diekspor sebagai MP3 CBR 320 kbps, 44,1 kHz, stereo',
  ],
];

/** Baris yang menyebut WAV, untuk pesan galat yang bisa langsung ditindak. */
function wavLines(source) {
  return source
    .split('\n')
    .filter((line) => /wav/i.test(line))
    .slice(0, 12)
    .map((line) => `  ${line.trim()}`)
    .join('\n');
}

function fail(source, what) {
  const lines = wavLines(source);
  throw new Error(
    `Pola ekspor audio tidak ditemukan di AudioEditor.tsx: ${what}.\n` +
      (lines ? `Baris yang menyebut WAV saat ini:\n${lines}` : 'Tidak ada baris yang menyebut WAV.'),
  );
}

/**
 * Ganti impor `encodeWav` dengan impor `encodeMp3` di blok `../lib/audio`,
 * sambil mempertahankan nama lain dan gaya penulisan (satu baris / multibaris).
 */
function rewriteImports(source) {
  const match = source.match(AUDIO_IMPORT);
  if (!match) fail(source, "import ... from '../lib/audio'");

  const inner = match[1];
  const names = inner
    .split(',')
    .map((name) => name.trim())
    .filter(Boolean)
    .filter((name) => name !== 'encodeWav' && name !== 'encodeMp3');
  if (names.length === 0) fail(source, 'nama yang diimpor dari ../lib/audio');

  let rebuilt;
  if (inner.includes('\n')) {
    const indent = (inner.match(/\n(\s+)\S/) ?? [, '  '])[1];
    rebuilt = `import {\n${names.map((name) => `${indent}${name},`).join('\n')}\n} from '../lib/audio';`;
  } else {
    rebuilt = `import { ${names.join(', ')} } from '../lib/audio';`;
  }
  if (!/from\s*['"]\.\.\/lib\/audio-mp3['"]/.test(source)) rebuilt += `\n${MP3_IMPORT}`;

  return source.replace(AUDIO_IMPORT, rebuilt);
}

export function patchAudioExport(source) {
  const eol = source.includes('\r\n') ? '\r\n' : '\n';
  let out = source.replace(/\r\n/g, '\n');

  // 1. Alihkan pemanggilan encoder, apa pun nama variabel rendered-nya.
  if (/\bencodeWav\s*\(/.test(out)) {
    out = out.replace(/\bencodeWav\s*\(/g, 'encodeMp3(');
  } else if (!/\bencodeMp3\s*\(/.test(out)) {
    fail(source, 'pemanggilan encodeWav(rendered)');
  }

  // 2. Impor encoder MP3, buang impor encodeWav yang kini tak terpakai.
  out = rewriteImports(out);

  // 3. Nama berkas hasil ekspor.
  if (/\.wav(?=[`'"])/.test(out)) {
    out = out.replace(/\.wav(?=[`'"])/g, '.mp3');
  } else if (!/\.mp3(?=[`'"])/.test(out)) {
    fail(source, 'nama berkas `giga-audio-….wav`');
  }

  // 4. Teks antarmuka yang menyebut WAV.
  for (const [pattern, replacement] of TEXT_REPLACEMENTS) {
    out = out.replace(pattern, replacement);
  }

  return eol === '\n' ? out : out.replace(/\n/g, eol);
}
