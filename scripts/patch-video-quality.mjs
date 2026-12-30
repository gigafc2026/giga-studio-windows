/**
 * Menambah kualitas ekspor video di renderer bersama (diterapkan setelah
 * tambalan timeline):
 *
 *   - `src/lib/video.ts`
 *       · Bitrate H.264/VP9 0,3 bit/piksel (maks 60 Mbps) dan minimal sebesar
 *         bitrate berkas sumber bila resolusi keluaran sama (dikurangi sebanding
 *         bila resolusinya lebih kecil), jadi hasil tidak lebih kecil dari aslinya.
 *         Profil/level AVC dipilih sesuai resolusi × fps.
 *       · `detectVideoFps()` membaca fps sumber lewat requestVideoFrameCallback.
 *       · Skala hilang-aliasing dimatikan → `imageSmoothingQuality = 'high'`
 *         saat mengecilkan video (mis. 4K ke 1080p).
 *       · Cut-out AI dihitung sampai 1080 px (sebelumnya 720 px) agar subjek
 *         tidak buram saat ditempel ke video 1080p.
 *       · Audio AAC 192 kbps (sebelumnya 128 kbps) dan MediaRecorder memakai
 *         bitrate video yang sama.
 *   - `src/components/VideoEditor.tsx`
 *       · Default resolusi "Asli" dan fps otomatis mengikuti fps sumber
 *         (30 fps hanya cadangan), jadi video 60 fps tetap 60 fps.
 *       · "Asli" mempertahankan resolusi sumber (maks 4K, sebelumnya lebar
 *         dibatasi 1920 px).
 *       · Preset 480p/720p/1080p membatasi sisi pendek, jadi video vertikal
 *         1080×1920 tetap 1080p (sebelumnya 608×1080).
 *       · Pilihan 60 fps ditambahkan; badge menampilkan fps yang dipakai.
 *
 * Idempoten, menormalkan CRLF, bisa memperbarui hasil tambalan versi lama, dan
 * gagal keras bila pola renderer berubah.
 */

function relatedLines(source) {
  return source
    .split('\n')
    .filter((line) =>
      /pickVideoCodec|videoBitrateFor|bitrate|imageSmoothing|aiLongSide|videoBitsPerSecond|targetDimensions|setResolution|setFps|label: '60 fps'|detectVideoFps/.test(
        line,
      ),
    )
    .slice(0, 20)
    .map((line) => `  ${line.trim()}`)
    .join('\n');
}

function fail(source, file, what) {
  const lines = relatedLines(source);
  throw new Error(
    `Pola kualitas video tidak ditemukan di ${file}: ${what}.\n` +
      (lines ? `Baris terkait saat ini:\n${lines}` : 'Tidak ada baris terkait.'),
  );
}

function replaceOnce(source, file, pattern, replacement, what) {
  const matches = source.match(new RegExp(pattern.source, `${pattern.flags.replace('g', '')}g`));
  if (!matches || matches.length !== 1) {
    fail(source, file, `${what} (ditemukan ${matches ? matches.length : 0} kemunculan)`);
  }
  return source.replace(pattern, replacement);
}

function replaceLiteralOnce(source, file, search, replacement, what) {
  const first = source.indexOf(search);
  if (first === -1) fail(source, file, `${what} (ditemukan 0 kemunculan)`);
  if (source.indexOf(search, first + search.length) !== -1) {
    fail(source, file, `${what} (ditemukan lebih dari 1 kemunculan)`);
  }
  return source.slice(0, first) + replacement + source.slice(first + search.length);
}

const VIDEO_FILE = 'src/lib/video.ts';
const EDITOR_FILE = 'src/components/VideoEditor.tsx';

/* ------------------------------------------------------------------ */
/* src/lib/video.ts                                                    */
/* ------------------------------------------------------------------ */

export const VIDEO_QUALITY_REQUIRED = [
  'function videoBitrateFor(width: number, height: number, fps: number, floor = 0): number',
  'pixels * fps * 0.3',
  'function avcCodecCandidates(',
  'export function detectVideoFps(',
  "bitrateMode: 'variable'",
  'bitrate: 192_000',
  'imageSmoothingEnabled = true',
  "ctx.imageSmoothingQuality = 'high'",
  'const aiLongSide = Math.min(1080, Math.max(width, height));',
  'const bitrateFloor = Math.round(sourceBitrate * pixelRatio);',
  'pickVideoCodec(width, height, fps, bitrateFloor)',
  'videoBitsPerSecond: videoBitrateFor(width, height, fps, bitrateFloor),',
  'audioBitsPerSecond: 192_000',
];

export const VIDEO_QUALITY_FORBIDDEN = [
  'const bitrate = Math.round(Math.min(14_000_000',
  'bitrate: 128_000',
  'Math.min(720, Math.max(width, height))',
  'videoBitsPerSecond: Math.round(width * height * fps * 0.1)',
  'pixels * fps * 0.22',
];

export function patchVideoQualityExport(source) {
  const alreadyPatched =
    VIDEO_QUALITY_REQUIRED.every((marker) => source.includes(marker)) &&
    VIDEO_QUALITY_FORBIDDEN.every((marker) => !source.includes(marker));
  if (alreadyPatched) return source;

  const eol = source.includes('\r\n') ? '\r\n' : '\n';
  let out = source.replace(/\r\n/g, '\n');

  // 1. Bitrate + pemilihan profil/level codec + deteksi fps sumber.
  if (!out.includes('function videoBitrateFor(width: number, height: number, fps: number, floor = 0)')) {
    out = replaceOnce(
      out,
      VIDEO_FILE,
      /(?:\/\*\* Bit budget per pixel: 0\.22 bpp[\s\S]*?)?async function pickVideoCodec\([\s\S]*?(?=async function pickAudioConfig\()/,
      `/** Bit budget per pixel: 0.3 bpp keeps 1080p H.264 sharp; capped at 60 Mbps. */
function videoBitrateFor(width: number, height: number, fps: number, floor = 0): number {
  const pixels = Math.max(1, width * height);
  const target = Math.max(2_000_000, pixels * fps * 0.3);
  return Math.round(Math.min(60_000_000, Math.max(target, floor)));
}

/** Pick an AVC profile/level that covers the output resolution and frame rate. */
function avcCodecCandidates(width: number, height: number, fps: number): string[] {
  const longSide = Math.max(width, height);
  const macroblocksPerSecond = Math.ceil(width / 16) * Math.ceil(height / 16) * fps;
  if (longSide > 1920 || macroblocksPerSecond > 522240) {
    // 1440p / 4K, or anything above level 4.2.
    return ['avc1.640034', 'avc1.640033', 'avc1.4d0033', 'avc1.64002a', 'avc1.640028'];
  }
  if (longSide > 1280 || macroblocksPerSecond > 245760) {
    // 1080p (including 1080p60).
    return ['avc1.64002a', 'avc1.4d002a', 'avc1.640028', 'avc1.4d0028', 'avc1.42e028'];
  }
  // 720p and below.
  return ['avc1.42001f', 'avc1.42e01e', 'avc1.4d001f', 'avc1.64001f'];
}

async function pickVideoCodec(
  width: number,
  height: number,
  fps: number,
  minBitrate = 0,
): Promise<{ codec: string; muxCodec: 'avc' | 'vp9'; bitrate: number } | null> {
  const bitrate = videoBitrateFor(width, height, fps, minBitrate);

  for (const codec of avcCodecCandidates(width, height, fps)) {
    try {
      const support = await VideoEncoder.isConfigSupported({
        codec,
        width,
        height,
        bitrate,
        framerate: fps,
        bitrateMode: 'variable',
        latencyMode: 'quality',
      });
      if (support.supported) return { codec, muxCodec: 'avc', bitrate };
    } catch {
      /* try the next profile */
    }
  }

  for (const codec of ['vp09.00.51.08', 'vp09.00.41.08', 'vp09.00.10.08']) {
    try {
      const support = await VideoEncoder.isConfigSupported({
        codec,
        width,
        height,
        bitrate,
        framerate: fps,
        bitrateMode: 'variable',
        latencyMode: 'quality',
      });
      if (support.supported) return { codec, muxCodec: 'vp9', bitrate };
    } catch {
      /* keep looking */
    }
  }
  return null;
}

/**
 * Read the source frame rate so exports keep every frame (60 fps stays 60 fps).
 * Uses requestVideoFrameCallback; falls back to 30 fps when unsure.
 */
export function detectVideoFps(url: string, fallback = 30): Promise<number> {
  return new Promise((resolve) => {
    if (typeof document === 'undefined') {
      resolve(fallback);
      return;
    }
    const probe = document.createElement('video');
    if (typeof probe.requestVideoFrameCallback !== 'function') {
      resolve(fallback);
      return;
    }
    probe.muted = true;
    probe.playsInline = true;
    probe.preload = 'auto';
    let settled = false;
    let samples = 0;
    let firstTime = 0;
    let firstFrames = 0;
    const finish = (value: number) => {
      if (settled) return;
      settled = true;
      window.clearTimeout(timer);
      try {
        probe.pause();
      } catch {
        /* ignore */
      }
      probe.removeAttribute('src');
      probe.load();
      resolve(value);
    };
    const timer = window.setTimeout(() => finish(fallback), 5000);
    const onFrame = (_now: number, metadata: VideoFrameCallbackMetadata) => {
      if (settled) return;
      samples += 1;
      if (samples === 1) {
        firstTime = metadata.mediaTime;
        firstFrames = metadata.presentedFrames;
      } else {
        const elapsed = metadata.mediaTime - firstTime;
        const frames = metadata.presentedFrames - firstFrames;
        if (elapsed > 0.05 && frames > 0) {
          const raw = frames / elapsed;
          const snapped = [15, 24, 30, 60].find((option) => raw <= option + 0.75) ?? 60;
          finish(snapped);
          return;
        }
      }
      probe.requestVideoFrameCallback(onFrame);
    };
    probe.addEventListener(
      'loadeddata',
      () => {
        try {
          probe.currentTime = Math.min(0.1, Math.max(0, (probe.duration || 1) / 10));
        } catch {
          /* keep time 0 */
        }
        probe.requestVideoFrameCallback(onFrame);
        probe.play().catch(() => finish(fallback));
      },
      { once: true },
    );
    probe.addEventListener('error', () => finish(fallback), { once: true });
    probe.src = url;
  });
}

`,
      'blok videoBitrateFor/pickVideoCodec/detectVideoFps',
    );
  }

  // 2. Muat video dulu, lalu pakai bitrate sumber sebagai batas bawah.
  if (!out.includes('const bitrateFloor = Math.round(sourceBitrate * pixelRatio);')) {
    out = replaceOnce(
      out,
      VIDEO_FILE,
      / {2}const codecInfo = await pickVideoCodec\(width, height, fps\);\n {2}if \(!codecInfo\) \{\n {4}\/\/ No H\.264\/VP9 encoder available — fall back to MediaRecorder\.\n {4}return exportVideoFallback\(options\);\n {2}\}\n\n {2}const \{ video, url \} = await loadVideoElement\(file\);\n {2}const totalDuration = await resolveDuration\(video\);\n/,
      `  const { video, url } = await loadVideoElement(file);
  const totalDuration = await resolveDuration(video);

  // Never encode below the source bitrate while keeping the same pixels.
  const sourceBitrate =
    file.size > 0 && totalDuration > 0 ? (file.size * 8) / totalDuration : 0;
  const pixelRatio = Math.min(
    1,
    (width * height) / Math.max(1, video.videoWidth * video.videoHeight),
  );
  const bitrateFloor = Math.round(sourceBitrate * pixelRatio);

  const codecInfo = await pickVideoCodec(width, height, fps, bitrateFloor);
  if (!codecInfo) {
    // No H.264/VP9 encoder available — fall back to MediaRecorder.
    URL.revokeObjectURL(url);
    video.removeAttribute('src');
    video.load();
    return exportVideoFallback(options);
  }
`,
      'urutan muat video dan bitrate sumber',
    );
  }

  // 3. Bitrate audio AAC.
  if (out.includes('bitrate: 128_000,')) {
    out = replaceOnce(
      out,
      VIDEO_FILE,
      /bitrate: 128_000,/,
      'bitrate: 192_000,',
      'bitrate audio AAC',
    );
  }

  // 4. Kanvas ekspor: interpolasi kualitas tinggi + cut-out AI 1080 px.
  if (!out.includes('const aiLongSide = Math.min(1080, Math.max(width, height));')) {
    out = replaceOnce(
      out,
      VIDEO_FILE,
      / {2}if \(!ctx\) \{\n {4}videoEncoder\.close\(\);\n {4}URL\.revokeObjectURL\(url\);\n {4}throw new Error\('Canvas 2D tidak tersedia di browser ini\.'\);\n {2}\}\n\n {2}const aiLongSide = Math\.min\(720, Math\.max\(width, height\)\);/,
      `  if (!ctx) {
    videoEncoder.close();
    URL.revokeObjectURL(url);
    throw new Error('Canvas 2D tidak tersedia di browser ini.');
  }
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';

  const aiLongSide = Math.min(1080, Math.max(width, height));`,
      'kanvas ekspor (smoothing + ukuran cut-out AI)',
    );
  }

  // 5. Jalur cadangan MediaRecorder: smoothing kanvas.
  if (!out.includes("ctx.imageSmoothingQuality = 'high';")) {
    out = replaceOnce(
      out,
      VIDEO_FILE,
      / {2}const ctx = canvas\.getContext\('2d'\);\n {2}if \(!ctx\) throw new Error\('Canvas 2D tidak tersedia di browser ini\.'\);\n/,
      `  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Canvas 2D tidak tersedia di browser ini.');
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
`,
      'kanvas cadangan MediaRecorder',
    );
  }

  // 6. Jalur cadangan MediaRecorder: batas bawah bitrate sumber.
  if (!out.includes('videoBitsPerSecond: videoBitrateFor(width, height, fps, bitrateFloor),')) {
    if (!out.includes('const bitrateFloor = Math.round(\n    sourceBitrate *')) {
      out = replaceOnce(
        out,
        VIDEO_FILE,
        / {2}const duration = Math\.max\(0\.05, end - start\);\n\n {2}const canvas = document\.createElement\('canvas'\);/,
        `  const duration = Math.max(0.05, end - start);
  const sourceBitrate =
    file.size > 0 && totalDuration > 0 ? (file.size * 8) / totalDuration : 0;
  const bitrateFloor = Math.round(
    sourceBitrate *
      Math.min(1, (width * height) / Math.max(1, video.videoWidth * video.videoHeight)),
  );

  const canvas = document.createElement('canvas');`,
        'bitrate sumber untuk MediaRecorder',
      );
    }
    out = replaceOnce(
      out,
      VIDEO_FILE,
      / {2}const recorder = new MediaRecorder\(stream, \{\n {4}mimeType,\n {4}videoBitsPerSecond: (?:Math\.round\(width \* height \* fps \* 0\.1\)|videoBitrateFor\(width, height, fps\))(?:,\n {4}audioBitsPerSecond: 192_000)?(,\n {2}\}\));/,
      `  const recorder = new MediaRecorder(stream, {
    mimeType,
    videoBitsPerSecond: videoBitrateFor(width, height, fps, bitrateFloor),
    audioBitsPerSecond: 192_000$1`,
      'bitrate MediaRecorder',
    );
  }

  const missing = VIDEO_QUALITY_REQUIRED.filter((marker) => !out.includes(marker));
  const stale = VIDEO_QUALITY_FORBIDDEN.filter((marker) => out.includes(marker));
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

export const EDITOR_QUALITY_REQUIRED = [
  'Math.min(1, 3840 / longSide)',
  'Number(resolution) / Math.min(meta.width, meta.height)',
  "useState<Resolution>('source')",
  'const [fps, setFps] = useState(30);',
  "import { canUseWebCodecs, detectVideoFps, exportVideo } from '../lib/video';",
  'detectVideoFps(srcUrl).then((detected) => {',
  'setFps(30);',
  "{ value: '60', label: '60 fps' }",
  '· ${fps} fps',
];

export const EDITOR_QUALITY_FORBIDDEN = [
  'const maxHeight = resolution',
  'Math.min(1920, meta.width * factor)',
  "useState<Resolution>('720')",
  'const [fps, setFps] = useState(24);',
];

export function patchVideoQualityEditor(source) {
  const alreadyPatched =
    EDITOR_QUALITY_REQUIRED.every((marker) => source.includes(marker)) &&
    EDITOR_QUALITY_FORBIDDEN.every((marker) => !source.includes(marker));
  if (alreadyPatched) return source;

  const eol = source.includes('\r\n') ? '\r\n' : '\n';
  let out = source.replace(/\r\n/g, '\n');

  // 1. Resolusi "Asli" tanpa batas 1920 px; preset membatasi sisi pendek.
  if (!out.includes('Math.min(1, 3840 / longSide)')) {
    out = replaceOnce(
      out,
      EDITOR_FILE,
      /function targetDimensions\(\n {2}meta: \{ width: number; height: number \},\n {2}resolution: Resolution,\n\): \{ width: number; height: number \} \{\n {2}if \(!meta\.width \|\| !meta\.height\) return \{ width: 0, height: 0 \};\n {2}const maxHeight = resolution === 'source' \? meta\.height : Number\(resolution\);\n {2}const factor = Math\.min\(1, maxHeight \/ meta\.height\);\n {2}return \{\n {4}width: even\(Math\.min\(1920, meta\.width \* factor\)\),\n {4}height: even\(meta\.height \* factor\),\n {2}\};\n\}/,
      `function targetDimensions(
  meta: { width: number; height: number },
  resolution: Resolution,
): { width: number; height: number } {
  if (!meta.width || !meta.height) return { width: 0, height: 0 };
  const longSide = Math.max(meta.width, meta.height);
  // "source" keeps the original pixels (capped at 4K for encoder limits).
  // Lower presets limit the short side so vertical video keeps its full width.
  const factor =
    resolution === 'source'
      ? Math.min(1, 3840 / longSide)
      : Math.min(1, Number(resolution) / Math.min(meta.width, meta.height));
  return {
    width: even(meta.width * factor),
    height: even(meta.height * factor),
  };
}`,
      'fungsi targetDimensions',
    );
  }

  // 2. Default ekspor: resolusi asli, 30 fps sampai fps sumber terdeteksi.
  if (!out.includes("useState<Resolution>('source')")) {
    out = replaceOnce(
      out,
      EDITOR_FILE,
      / {2}const \[resolution, setResolution\] = useState<Resolution>\('720'\);\n {2}const \[fps, setFps\] = useState\(24\);/,
      `  const [resolution, setResolution] = useState<Resolution>('source');
  const [fps, setFps] = useState(30);`,
      'state resolusi dan fps',
    );
  }

  // 3. Pilihan 60 fps.
  if (!out.includes("{ value: '60', label: '60 fps' }")) {
    out = replaceOnce(
      out,
      EDITOR_FILE,
      / {22}\{ value: '30', label: '30 fps' \},\n {20}\]\}/,
      `                      { value: '30', label: '30 fps' },
                      { value: '60', label: '60 fps' },
                    ]}`,
      'opsi frame rate 60 fps',
    );
  }

  // 4. Impor deteksi fps.
  if (!out.includes('detectVideoFps')) {
    out = replaceOnce(
      out,
      EDITOR_FILE,
      /import \{ canUseWebCodecs, exportVideo \} from '\.\.\/lib\/video';/,
      "import { canUseWebCodecs, detectVideoFps, exportVideo } from '../lib/video';",
      'impor detectVideoFps',
    );
  }

  // 5. Fps kembali ke 30 tiap ganti berkas, lalu deteksi fps sumber.
  if (!out.includes('setFps(30);')) {
    out = replaceOnce(
      out,
      EDITOR_FILE,
      /( {4}setTrim\(\{ start: 0, end: 0 \}\);\n)( {4}setAiPreview\(\(current\) => \{)/,
      `$1    setFps(30);\n$2`,
      'reset fps saat ganti berkas',
    );
  }
  if (!out.includes('detectVideoFps(srcUrl).then((detected) => {')) {
    out = replaceLiteralOnce(
      out,
      EDITOR_FILE,
      `    return () => URL.revokeObjectURL(url);
  }, [file]);`,
      `    return () => URL.revokeObjectURL(url);
  }, [file]);

  useEffect(() => {
    if (!srcUrl) return;
    let cancelled = false;
    detectVideoFps(srcUrl).then((detected) => {
      if (!cancelled && detected > 0) setFps(detected);
    });
    return () => {
      cancelled = true;
    };
  }, [srcUrl]);`,
      'efek deteksi fps sumber',
    );
  }

  // 6. Tampilkan fps yang dipakai di badge info video.
  if (!out.includes('· ${fps} fps')) {
    out = replaceLiteralOnce(
      out,
      EDITOR_FILE,
      '{meta.width ? `${meta.width} × ${meta.height} · ${formatTime(meta.duration)}` : \'Memuat…\'}',
      '{meta.width ? `${meta.width} × ${meta.height} · ${formatTime(meta.duration)} · ${fps} fps` : \'Memuat…\'}',
      'badge fps',
    );
  }

  const missing = EDITOR_QUALITY_REQUIRED.filter((marker) => !out.includes(marker));
  const stale = EDITOR_QUALITY_FORBIDDEN.filter((marker) => out.includes(marker));
  if (missing.length > 0 || stale.length > 0) {
    fail(
      source,
      EDITOR_FILE,
      `hasil tambalan belum lengkap (kurang: ${missing.join(', ') || '-'}; sisa: ${stale.join(', ') || '-'})`,
    );
  }

  return eol === '\n' ? out : out.replace(/\n/g, eol);
}
