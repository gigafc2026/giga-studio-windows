/**
 * Mengubah ekspor mode Audio pada renderer bersama (`AudioEditor.tsx`) dari WAV
 * menjadi MP3, tanpa menduplikasi seluruh komponennya di repo ini.
 *
 * Setiap pola wajib ditemukan. Kalau renderer bersama berubah dan salah satu
 * pola hilang, sinkronisasi berhenti supaya build Windows tidak diam-diam
 * kembali mengekspor WAV.
 */

const REPLACEMENTS = [
  ['  encodeWav,\n', ''],
  [
    "import { isNativeApp, saveMedia } from '../lib/save';",
    "import { encodeMp3 } from '../lib/audio-mp3';\n" +
      "import { isNativeApp, saveMedia } from '../lib/save';",
  ],
  ['const blob = encodeWav(rendered);', 'const blob = encodeMp3(rendered);'],
  ['.wav`', '.mp3`'],
  ["'Ekspor & bagikan WAV' : 'Ekspor WAV'", "'Ekspor & bagikan MP3' : 'Ekspor MP3'"],
  ['(WAV)', '(MP3)'],
  ["'Menyusun berkas WAV…'", "'Menyusun berkas MP3…'"],
  [
    'lalu diekspor sebagai WAV',
    'lalu diekspor sebagai MP3 CBR 320 kbps, 44,1 kHz, stereo',
  ],
];

export function patchAudioExport(source) {
  let out = source;
  for (const [from, to] of REPLACEMENTS) {
    if (!out.includes(from)) {
      throw new Error(
        `Pola ekspor audio tidak ditemukan di AudioEditor.tsx: ${JSON.stringify(from)}`,
      );
    }
    out = out.split(from).join(to);
  }
  return out;
}
