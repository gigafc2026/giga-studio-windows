/**
 * Menambahkan pilihan format ekspor pada mode Audio di renderer bersama
 * (`AudioEditor.tsx`): MP3 (CBR 320 kbps, 44,1 kHz, stereo) atau WAV lossless.
 *
 * WAV tetap memakai `encodeWav` asli dari `../lib/audio` (renderer bersama);
 * MP3 memakai `encodeMp3` dari `overrides/audio-mp3.ts`. Komponennya tidak
 * diduplikasi di repo ini.
 *
 * Pencocokan tidak bergantung pada format persis: baris baru CRLF (checkout
 * Windows) dinormalisasi dulu, dan blok impor `../lib/audio` diurai per nama.
 * Bagian penting wajib ditemukan — kalau renderer bersama berubah dan tombol
 * ekspor tidak lagi bisa ditambal, sinkronisasi berhenti dengan pesan jelas
 * supaya build Windows tidak diam-diam kehilangan pilihan format.
 */

const AUDIO_IMPORT = /import\s*\{([\s\S]*?)\}\s*from\s*(['"])\.\.\/lib\/audio\2;?/;
const MP3_IMPORT = "import { encodeMp3, type AudioExportFormat } from '../lib/audio-mp3';";

/** Baris yang menyebut ekspor/WAV, untuk pesan galat yang bisa ditindak. */
function relatedLines(source) {
  return source
    .split('\n')
    .filter((line) => /encodeWav|encodeMp3|exportResult|Ekspor|handleExport|giga-audio-/i.test(line))
    .slice(0, 16)
    .map((line) => `  ${line.trim()}`)
    .join('\n');
}

function fail(source, what) {
  const lines = relatedLines(source);
  throw new Error(
    `Pola ekspor audio tidak ditemukan di AudioEditor.tsx: ${what}.\n` +
      (lines ? `Baris terkait saat ini:\n${lines}` : 'Tidak ada baris terkait.'),
  );
}

/** Ganti satu kemunculan persis; gagal bila jumlahnya bukan satu. */
function replaceOnce(source, pattern, replacement, what) {
  const matches = source.match(new RegExp(pattern.source, `${pattern.flags.replace('g', '')}g`));
  if (!matches || matches.length !== 1) {
    fail(source, `${what} (ditemukan ${matches ? matches.length : 0} kemunculan)`);
  }
  return source.replace(pattern, replacement);
}

/**
 * Pertahankan impor `../lib/audio` apa adanya (termasuk `encodeWav`), lalu
 * tambahkan impor encoder MP3.
 */
function ensureImports(source) {
  const match = source.match(AUDIO_IMPORT);
  if (!match) fail(source, "import ... from '../lib/audio'");

  const names = match[1]
    .split(',')
    .map((name) => name.trim())
    .filter(Boolean);
  if (!names.includes('encodeWav')) fail(source, 'encodeWav diimpor dari ../lib/audio');

  if (/from\s*['"]\.\.\/lib\/audio-mp3['"]/.test(source)) return source;
  return source.replace(AUDIO_IMPORT, `${match[0]}\n${MP3_IMPORT}`);
}

/** State format ekspor + tipe hasil ekspor yang menyimpan format dan nama berkas. */
function addFormatState(source) {
  const pattern = /const \[exportResult, setExportResult\] = useState<\{[\s\S]*?\} \| null>\(null\);/;
  return replaceOnce(
    source,
    pattern,
    `const [exportFormat, setExportFormat] = useState<AudioExportFormat>('mp3');
  const [exportResult, setExportResult] = useState<{
    blob: Blob;
    size: number;
    duration: number;
    format: AudioExportFormat;
    filename: string;
  } | null>(null);`,
    'state exportResult',
  );
}

/** handleExport: pilih encoder dan ekstensi sesuai format yang dipilih. */
function patchExportHandler(source) {
  const block =
    /const rendered = renderAudioPcm\(buffer, settings\);[\s\S]*?await saveMedia\(blob, `giga-audio-\$\{Date\.now\(\)\}\.wav`\);/;
  const next = replaceOnce(
    source,
    block,
    `const rendered = renderAudioPcm(buffer, settings);
      const format = exportFormat;
      setExportStage(\`Menyusun berkas \${format === 'wav' ? 'WAV' : 'MP3'}…\`);
      const blob = format === 'wav' ? encodeWav(rendered) : encodeMp3(rendered);
      const filename = \`giga-audio-\${Date.now()}.\${format}\`;
      setExportResult({ blob, size: blob.size, duration: rendered.duration, format, filename });
      setExportStage('Menyimpan…');
      await saveMedia(blob, filename);`,
    'blok ekspor di handleExport',
  );

  return replaceOnce(
    next,
    /\}, \[buffer, settings, stopPlayback\]\);/,
    '}, [buffer, exportFormat, settings, stopPlayback]);',
    'dependency array handleExport',
  );
}

/** Pemilih format (MP3 / WAV) tepat di atas tombol ekspor. */
function formatPickerJsx(indent) {
  const lines = [
    '<>',
    '  <div>',
    '    <SectionTitle hint="MP3 CBR 320 kbps · 44,1 kHz · stereo, atau WAV lossless 16-bit">',
    '      Format ekspor',
    '    </SectionTitle>',
    '    <div className="grid grid-cols-2 gap-2" role="radiogroup" aria-label="Format ekspor">',
    "      {(['mp3', 'wav'] as const).map((option) => (",
    '        <Button',
    '          key={option}',
    '          size="sm"',
    "          variant={exportFormat === option ? 'primary' : 'secondary'}",
    '          role="radio"',
    '          aria-checked={exportFormat === option}',
    '          className="w-full"',
    '          onClick={() => setExportFormat(option)}',
    '        >',
    "          {option === 'mp3' ? 'MP3 · 320 kbps' : 'WAV · lossless'}",
    '        </Button>',
    '      ))}',
    '    </div>',
    '  </div>',
    '  <Button',
    '    variant="primary"',
    '    size="lg"',
    '    className="w-full"',
    '    onClick={() => void handleExport()}',
    '    disabled={!buffer}',
    '    icon={<DownloadIcon className="h-4 w-4" />}',
    '  >',
    "    {native ? 'Ekspor & bagikan' : 'Ekspor'} {exportFormat === 'wav' ? 'WAV' : 'MP3'}",
    '  </Button>',
    '</>',
  ];
  return lines.map((line) => `${indent}${line}`).join('\n');
}

function patchExportUi(source) {
  const pattern =
    /(\) : \(\n)([ \t]*)(<Button\b[\s\S]*?\{native \? 'Ekspor & bagikan WAV' : 'Ekspor WAV'\}\n[ \t]*<\/Button>)(\n[ \t]*\)\})/;
  const matches = source.match(new RegExp(pattern.source, 'g'));
  if (!matches || matches.length !== 1) {
    fail(source, `tombol ekspor WAV (ditemukan ${matches ? matches.length : 0} kemunculan)`);
  }
  return source.replace(pattern, (_all, open, indent, _button, close) =>
    `${open}${formatPickerJsx(indent)}${close}`,
  );
}

/** Label hasil ekspor, tombol simpan ulang, dan catatan kaki. */
function patchResultUi(source) {
  let out = replaceOnce(
    source,
    /\(WAV\)/,
    "({exportResult.format === 'wav' ? 'WAV' : 'MP3'})",
    'label (WAV) pada hasil ekspor',
  );

  const wavName = /`giga-audio-\$\{Date\.now\(\)\}\.wav`/g;
  const leftovers = out.match(wavName);
  if (!leftovers || leftovers.length !== 1) {
    fail(out, `nama berkas .wav pada tombol simpan ulang (ditemukan ${leftovers ? leftovers.length : 0})`);
  }
  out = out.replace(wavName, 'exportResult.filename');

  return replaceOnce(
    out,
    /MP3\/WAV didekode lokal, diolah sebagai PCM 16-bit, lalu diekspor sebagai WAV\n([ \t]*)lossless\. Tidak ada berkas yang diunggah\./,
    'MP3/WAV didekode lokal, diolah sebagai PCM 16-bit, lalu diekspor sebagai MP3 $1CBR 320 kbps, 44,1 kHz, stereo atau WAV lossless. Tidak ada berkas yang diunggah.',
    'catatan kaki format ekspor',
  );
}

/** Penanda hasil akhir yang wajib ada dan wajib hilang. */
export const AUDIO_EXPORT_REQUIRED = [
  "from '../lib/audio-mp3'",
  'encodeWav(rendered)',
  'encodeMp3(rendered)',
  'exportFormat',
];
export const AUDIO_EXPORT_FORBIDDEN = [
  'Ekspor WAV',
  'Ekspor & bagikan WAV',
  'Menyusun berkas WAV…',
  'giga-audio-${Date.now()}.wav',
];

export function patchAudioExport(source) {
  // Sudah ditambal sebelumnya (mis. file hasil sync dijalankan ulang): biarkan.
  const alreadyPatched =
    AUDIO_EXPORT_REQUIRED.every((marker) => source.includes(marker)) &&
    AUDIO_EXPORT_FORBIDDEN.every((marker) => !source.includes(marker));
  if (alreadyPatched) return source;

  const eol = source.includes('\r\n') ? '\r\n' : '\n';
  let out = source.replace(/\r\n/g, '\n');

  out = ensureImports(out);
  out = addFormatState(out);
  out = patchExportHandler(out);
  out = patchExportUi(out);
  out = patchResultUi(out);

  const missing = AUDIO_EXPORT_REQUIRED.filter((marker) => !out.includes(marker));
  const stale = AUDIO_EXPORT_FORBIDDEN.filter((marker) => out.includes(marker));
  if (missing.length > 0 || stale.length > 0) {
    fail(
      source,
      `hasil tambalan belum lengkap (kurang: ${missing.join(', ') || '-'}; sisa: ${stale.join(', ') || '-'})`,
    );
  }

  return eol === '\n' ? out : out.replace(/\n/g, eol);
}
