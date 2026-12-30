/**
 * Menambahkan timeline multitrack (audio overlay / dubbing) ke mode Video di
 * renderer bersama:
 *
 *   - `src/lib/video.ts`     — opsi `audioOverlay`; ekspor mencampur audio asli
 *                              (volume + fade) dengan audio tambahan menjadi
 *                              satu trek AAC di dalam MP4, termasuk jalur
 *                              cadangan MediaRecorder.
 *   - `src/components/VideoEditor.tsx` — state overlay, pemutaran pratinjau
 *                              bersama video, dan panel `<VideoTimeline />`.
 *
 * Komponen timeline dan logika pencampurannya ada di `overrides/VideoTimeline.tsx`
 * dan `overrides/video-overlay.ts` (disalin ke `src/` oleh sync-renderer.mjs).
 * Pencocokan di sini menormalkan CRLF lebih dulu dan gagal keras bila pola
 * renderer berubah, jadi build Windows tidak diam-diam kehilangan fitur.
 */

function relatedLines(source) {
  return source
    .split('\n')
    .filter((line) =>
      /prepareAudio|audioOverlay|prepareTimelineAudio|VideoTimeline|overlayRef|exportVideo|includeAudio/.test(
        line,
      ),
    )
    .slice(0, 16)
    .map((line) => `  ${line.trim()}`)
    .join('\n');
}

function fail(source, file, what) {
  const lines = relatedLines(source);
  throw new Error(
    `Pola timeline video tidak ditemukan di ${file}: ${what}.\n` +
      (lines ? `Baris terkait saat ini:\n${lines}` : 'Tidak ada baris terkait.'),
  );
}

/** Ganti satu kemunculan persis; gagal bila jumlahnya bukan satu. */
function replaceOnce(source, file, pattern, replacement, what) {
  const matches = source.match(new RegExp(pattern.source, `${pattern.flags.replace('g', '')}g`));
  if (!matches || matches.length !== 1) {
    fail(source, file, `${what} (ditemukan ${matches ? matches.length : 0} kemunculan)`);
  }
  return source.replace(pattern, replacement);
}

const VIDEO_FILE = 'src/lib/video.ts';
const EDITOR_FILE = 'src/components/VideoEditor.tsx';

/* ------------------------------------------------------------------ */
/* src/lib/video.ts                                                    */
/* ------------------------------------------------------------------ */

export const VIDEO_EXPORT_REQUIRED = [
  "from './video-overlay'",
  'audioOverlay?: AudioOverlay | null',
  'prepareTimelineAudio({',
  'audio.data[ch].subarray(offset, offset + count)',
  'overlaySource.start()',
];

export const VIDEO_EXPORT_FORBIDDEN = [
  'async function prepareAudio(',
  'audio.buffer.numberOfChannels',
  'audio.startSample + offset',
];

export function patchVideoExport(source) {
  const alreadyPatched =
    VIDEO_EXPORT_REQUIRED.every((marker) => source.includes(marker)) &&
    VIDEO_EXPORT_FORBIDDEN.every((marker) => !source.includes(marker));
  if (alreadyPatched) return source;

  const eol = source.includes('\r\n') ? '\r\n' : '\n';
  let out = source.replace(/\r\n/g, '\n');

  // 1. Impor pencampur + hapus impor audioGainAt yang tidak lagi dipakai di sini.
  out = replaceOnce(
    out,
    VIDEO_FILE,
    /import \{\n {2}audioEnvelopeCurve,\n {2}audioGainAt,\n {2}normalizeAudio,\n {2}type AudioSettings,\n\} from '\.\/audio';/,
    `import {
  audioEnvelopeCurve,
  normalizeAudio,
  type AudioSettings,
} from './audio';
import { prepareTimelineAudio, type AudioOverlay } from './video-overlay';`,
    'impor ../lib/audio',
  );

  // 2. Opsi ekspor baru.
  out = replaceOnce(
    out,
    VIDEO_FILE,
    / {2}\/\*\* Volume and fade in\/out applied to the original audio track\. \*\/\n {2}audio\?: AudioSettings;\n/,
    `  /** Volume and fade in/out applied to the original audio track. */
  audio?: AudioSettings;
  /** Optional audio overlay (dubbing) placed on the timeline and mixed in. */
  audioOverlay?: AudioOverlay | null;
`,
    'opsi audio pada VideoExportOptions',
  );

  // 3. Ekspor utama: siapkan satu trek campuran (audio asli + overlay).
  out = replaceOnce(
    out,
    VIDEO_FILE,
    / {2}const audio = options\.includeAudio === false \? null : await prepareAudio\(file, start, end\);\n {2}const audioConfig = audio \? await pickAudioConfig\(audio\.sampleRate, audio\.channels\) : null;\n/,
    `  const audio = await prepareTimelineAudio({
    videoFile: options.includeAudio === false ? null : file,
    videoStart: start,
    videoDuration: duration,
    videoAudio: audioSettings,
    overlay: options.audioOverlay ?? null,
  });
  const audioConfig = audio ? await pickAudioConfig(audio.sampleRate, audio.channels) : null;
`,
    'pemanggilan prepareAudio di exportVideo',
  );

  // 4. prepareAudio lama tidak dipakai lagi (digantikan prepareTimelineAudio).
  out = replaceOnce(
    out,
    VIDEO_FILE,
    /type AudioSource = \{[\s\S]*?\nasync function pickVideoCodec\(/,
    'async function pickVideoCodec(',
    'blok type AudioSource + prepareAudio lama',
  );

  // 5. Loop encoder audio membaca PCM hasil campuran.
  out = replaceOnce(
    out,
    VIDEO_FILE,
    /const chunkSize = 1024;\n {6}const channels = audio\.buffer\.numberOfChannels;[\s\S]*?const audioData = new AudioData\(\{/,
    `const chunkSize = 1024;

      for (let offset = 0; offset < audio.frames; offset += chunkSize) {
        throwIfAborted(options.signal);
        const count = Math.min(chunkSize, audio.frames - offset);
        const planar = new Float32Array(count * audio.channels);
        for (let ch = 0; ch < audio.channels; ch++) {
          const slice = audio.data[ch].subarray(offset, offset + count);
          const base = ch * count;
          for (let i = 0; i < count; i++) {
            planar[base + i] = slice[i];
          }
        }
        const audioData = new AudioData({`,
    'loop encoder audio di exportVideo',
  );

  // 6. Jalur cadangan (MediaRecorder): overlay diputar lewat Web Audio.
  out = replaceOnce(
    out,
    VIDEO_FILE,
    / {2}let gainNode: GainNode \| null = null;\n\n {2}if \(options\.includeAudio !== false\) \{\n/,
    `  let gainNode: GainNode | null = null;
  let overlaySource: AudioBufferSourceNode | null = null;

  const overlay = options.audioOverlay ?? null;
  if (overlay) {
    // Overlay butuh PCM tercampur: audio asli (bila disertakan) + audio
    // tambahan diputar lewat Web Audio dan hanya dikirim ke perekam.
    try {
      const mixed = await prepareTimelineAudio({
        videoFile: options.includeAudio === false ? null : file,
        videoStart: start,
        videoDuration: duration,
        videoAudio: audioSettings,
        overlay,
      });
      if (mixed) {
        gainContext = new AudioContext({ sampleRate: mixed.sampleRate });
        const buffer = gainContext.createBuffer(mixed.channels, mixed.frames, mixed.sampleRate);
        for (let ch = 0; ch < mixed.channels; ch++) buffer.copyToChannel(mixed.data[ch], ch);
        overlaySource = gainContext.createBufferSource();
        overlaySource.buffer = buffer;
        const destination = gainContext.createMediaStreamDestination();
        overlaySource.connect(destination);
        destination.stream.getAudioTracks().forEach((track) => stream.addTrack(track));
        video.muted = true;
        video.volume = 0;
      }
    } catch {
      if (gainContext) await gainContext.close().catch(() => undefined);
      gainContext = null;
      overlaySource = null;
    }
  } else if (options.includeAudio !== false) {
`,
    'blok audio di exportVideoFallback',
  );

  out = replaceOnce(
    out,
    VIDEO_FILE,
    / {2}recorder\.start\(120\);\n {2}await video\.play\(\);\n\n {2}if \(gainContext && gainNode\) \{\n/,
    `  recorder.start(120);
  await video.play();

  if (gainContext && overlaySource) {
    await gainContext.resume().catch(() => undefined);
    try {
      overlaySource.start();
    } catch {
      /* already started */
    }
  } else if (gainContext && gainNode) {
`,
    'mulai pemutaran audio di exportVideoFallback',
  );

  out = replaceOnce(
    out,
    VIDEO_FILE,
    / {2}stream\.getTracks\(\)\.forEach\(\(track\) => track\.stop\(\)\);\n {2}if \(gainContext\) await gainContext\.close\(\)\.catch\(\(\) => undefined\);\n {2}URL\.revokeObjectURL\(url\);\n\n {2}report\(\{ ratio: 1, stage: 'Selesai' \}\);/,
    `  stream.getTracks().forEach((track) => track.stop());
  try {
    overlaySource?.stop();
  } catch {
    /* already stopped */
  }
  if (gainContext) await gainContext.close().catch(() => undefined);
  URL.revokeObjectURL(url);

  report({ ratio: 1, stage: 'Selesai' });`,
    'penghentian audio di exportVideoFallback',
  );

  const missing = VIDEO_EXPORT_REQUIRED.filter((marker) => !out.includes(marker));
  const stale = VIDEO_EXPORT_FORBIDDEN.filter((marker) => out.includes(marker));
  if (missing.length > 0 || stale.length > 0) {
    fail(
      source,
      VIDEO_FILE,
      `hasil tambalan belum lengkap (kurang: ${missing.join(', ') || '-'}; sisa: ${stale.join(', ') || '-'})`,
    );
  }

  return eol === '\n' ? out : out.replace(/\n/g, eol);
}

/* ------------------------------------------------------------------ */
/* src/components/VideoEditor.tsx                                      */
/* ------------------------------------------------------------------ */

export const VIDEO_EDITOR_REQUIRED = [
  "from '../lib/video-overlay'",
  "from './VideoTimeline'",
  'overlayAudioRef',
  'overlayClipDuration(active)',
  'overlayGainAt(active',
  'audioOverlay: overlay',
  '<VideoTimeline',
];

export const VIDEO_EDITOR_FORBIDDEN = [
  'active.volume / 100',
  'audio: audioSettings,\n        onProgress: setExportProgress',
  '    includeAudio,\n    audioSettings,\n  ]);',
];

export function patchVideoEditor(source) {
  const alreadyPatched =
    VIDEO_EDITOR_REQUIRED.every((marker) => source.includes(marker)) &&
    VIDEO_EDITOR_FORBIDDEN.every((marker) => !source.includes(marker));
  if (alreadyPatched) return source;

  const eol = source.includes('\r\n') ? '\r\n' : '\n';
  let out = source.replace(/\r\n/g, '\n');

  // 1. Impor.
  out = replaceOnce(
    out,
    EDITOR_FILE,
    /import \{ canUseWebCodecs, exportVideo \} from '\.\.\/lib\/video';/,
    `import { canUseWebCodecs, exportVideo } from '../lib/video';
import {
  clampOverlay,
  overlayClipDuration,
  overlayGainAt,
  type AudioOverlay,
} from '../lib/video-overlay';`,
    'impor ../lib/video',
  );
  out = replaceOnce(
    out,
    EDITOR_FILE,
    /import \{ BackgroundPicker \} from '\.\/BackgroundPanel';/,
    `import { BackgroundPicker } from './BackgroundPanel';
import { VideoTimeline } from './VideoTimeline';`,
    'impor BackgroundPicker',
  );

  // 2. State audio tambahan.
  out = replaceOnce(
    out,
    EDITOR_FILE,
    / {2}const \[includeAudio, setIncludeAudio\] = useState\(true\);\n {2}const \[audioSettings, setAudioSettings\] = useState<AudioSettings>\(DEFAULT_AUDIO\);\n/,
    `  const [includeAudio, setIncludeAudio] = useState(true);
  const [audioSettings, setAudioSettings] = useState<AudioSettings>(DEFAULT_AUDIO);
  const [overlay, setOverlay] = useState<AudioOverlay | null>(null);
  const overlayFile = overlay?.file ?? null;
  const [overlayUrl, setOverlayUrl] = useState<string | null>(null);
  const overlayAudioRef = useRef<HTMLAudioElement>(null);
`,
    'state includeAudio/audioSettings',
  );

  // 3. Efek URL audio + sinkronisasi pratinjau dengan pemutaran video.
  out = replaceOnce(
    out,
    EDITOR_FILE,
    / {2}\}, \[audioSettings, includeAudio, trim\.start, trim\.end, currentTime\]\);\n/,
    `  }, [audioSettings, includeAudio, trim.start, trim.end, currentTime]);

  // URL objek untuk elemen audio pratinjau; dilepas saat audio diganti/dihapus.
  useEffect(() => {
    if (!overlayFile) {
      setOverlayUrl(null);
      return;
    }
    const url = URL.createObjectURL(overlayFile);
    setOverlayUrl(url);
    return () => URL.revokeObjectURL(url);
  }, [overlayFile]);

  // Audio tambahan di jalur bawah ikut diputar, dijeda, dan digeser bersama video.
  useEffect(() => {
    const audio = overlayAudioRef.current;
    if (!audio) return;
    audio.muted = muted;
    const active = overlay
      ? clampOverlay(overlay, Math.max(0.1, trim.end - trim.start))
      : null;
    if (!active || !playing) {
      audio.pause();
      return;
    }
    const video = videoRef.current;
    const position = (video ? video.currentTime : currentTime) - trim.start;
    const startAt = active.offset;
    const endAt = startAt + overlayClipDuration(active);
    audio.volume = Math.max(0, Math.min(1, overlayGainAt(active, position - startAt)));
    if (position < startAt || position >= endAt) {
      audio.pause();
      return;
    }
    const target = active.trimStart + (position - startAt);
    if (audio.paused) {
      audio.currentTime = Math.max(
        0,
        Math.min(target, audio.duration > 0 ? audio.duration - 0.01 : target),
      );
      void audio.play().catch(() => undefined);
    } else if (Math.abs(audio.currentTime - target) > 0.12) {
      audio.currentTime = target;
    }
  }, [overlay, overlayUrl, playing, currentTime, trim.start, trim.end, muted]);
`,
    'efek envelope audio pratinjau',
  );

  // 4. Elemen audio tersembunyi + panel timeline di bawah transport.
  out = replaceOnce(
    out,
    EDITOR_FILE,
    / {6}<section className="flex min-w-0 flex-1 flex-col gap-3">\n/,
    `      <audio ref={overlayAudioRef} src={overlayUrl ?? undefined} className="hidden" preload="auto" />
      <section className="flex min-w-0 flex-1 flex-col gap-3">
`,
    'pembuka section pratinjau',
  );
  out = replaceOnce(
    out,
    EDITOR_FILE,
    / {8}<\/div>\n {6}<\/section>\n\n {6}<aside className="w-full shrink-0 lg:w-\[360px\]">/,
    `        </div>

        <VideoTimeline
          overlay={overlay}
          clipStart={trim.start}
          clipEnd={trim.end}
          videoDuration={meta.duration}
          currentTime={currentTime}
          onOverlayChange={setOverlay}
          onTrimChange={(patch) => setTrim((current) => ({ ...current, ...patch }))}
          onSeek={seekTo}
        />
      </section>

      <aside className="w-full shrink-0 lg:w-[360px]">`,
    'penutup panel transport sebelum aside',
  );

  // 5. Ekspor menyertakan overlay + dependensi handleExport.
  out = replaceOnce(
    out,
    EDITOR_FILE,
    / {8}includeAudio,\n {8}audio: audioSettings,\n {8}onProgress: setExportProgress,\n/,
    `        includeAudio,
        audio: audioSettings,
        audioOverlay: overlay,
        onProgress: setExportProgress,
`,
    'opsi audio pada pemanggilan exportVideo',
  );
  out = replaceOnce(
    out,
    EDITOR_FILE,
    / {4}includeAudio,\n {4}audioSettings,\n {2}\]\);\n/,
    `    includeAudio,
    audioSettings,
    overlay,
  ]);
`,
    'dependency array handleExport',
  );

  // 6. Catatan di panel Ekspor saat ada audio tambahan.
  out = replaceOnce(
    out,
    EDITOR_FILE,
    / {16}\{aiMode \? \(\n {18}<Toggle\n {20}checked=\{aiMode\}\n {20}onChange=\{setAiMode\}\n {20}label="Ganti latar AI saat ekspor"/,
    `                {overlay ? (
                  <Noted tone="brand">
                    Audio tambahan “{overlay.file.name}” dicampur dengan audio asli saat ekspor.
                    {includeAudio
                      ? ' Matikan “Sertakan audio asli” bila ingin hasil hanya berisi audio tambahan (dubbing).'
                      : ' Audio asli tidak disertakan — hasil hanya berisi audio tambahan (dubbing).'}
                  </Noted>
                ) : null}

                {aiMode ? (
                  <Toggle
                    checked={aiMode}
                    onChange={setAiMode}
                    label="Ganti latar AI saat ekspor"`,
    'toggle ganti latar AI di panel Ekspor',
  );

  const missing = VIDEO_EDITOR_REQUIRED.filter((marker) => !out.includes(marker));
  const stale = VIDEO_EDITOR_FORBIDDEN.filter((marker) => out.includes(marker));
  if (missing.length > 0 || stale.length > 0) {
    fail(
      source,
      EDITOR_FILE,
      `hasil tambalan belum lengkap (kurang: ${missing.join(', ') || '-'}; sisa: ${stale.join(', ') || '-'})`,
    );
  }

  return eol === '\n' ? out : out.replace(/\n/g, eol);
}
