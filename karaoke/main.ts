import { Mp3Encoder } from '@breezystack/lamejs';
import { ArrayBufferTarget, Muxer } from 'mp4-muxer';
import { downmix, mergeTwoTracks } from './merge';
import {
  separate,
  toKaraokeStereo,
  type Pcm,
  type Separation,
  type StereoPcm,
} from './separate';

/**
 * Jendela Karaoke Maker.
 *
 * Ada dua mode, keduanya berakhir di langkah yang sama:
 *
 *  - **Pisah otomatis** (satu berkas): audio diekstrak dari audio/video lalu
 *    dipisah model htdemucs (`separateWithModel`), dengan `separate()` sebagai
 *    cadangan tanpa model.
 *  - **Gabung 2 berkas**: pengguna mengunggah sendiri berkas utama (audio penuh
 *    atau video) dan berkas audio instrumen. Tidak ada ekstraksi otomatis di
 *    jalur ini: kanal kanan memakai audio berkas utama apa adanya, kanal kiri
 *    memakai berkas instrumen (`mergeTwoTracks`).
 *
 *  3. Panning keras: instrumen → kanal kiri, audio penuh → kanal kanan.
 *  4. Render: MP3 bila berkas utama audio, MP4 (video asli + audio karaoke
 *     stereo) bila berkas utama video.
 *
 * Tidak ada berkas yang dikirim keluar. Ekspor memakai dialog "Simpan sebagai"
 * desktop lewat `window.giga`, sama seperti mode lain di Giga Studio.
 */

type MediaKind = 'audio' | 'video';
type StepName = 'audio' | 'split' | 'pan' | 'render';
type StepState = 'wait' | 'run' | 'done' | 'fail';

type Loaded = {
  file: File;
  kind: MediaKind;
  url: string;
  sampleRate: number;
  length: number;
  duration: number;
  separation: Separation;
  stereo: StereoPcm;
};

/** Batas unggah: audio 100 MB (lebih longgar dari mode Audio Giga Studio), video 500 MB. */
const LIMITS: Record<MediaKind, number> = { audio: 100 * 1024 * 1024, video: 500 * 1024 * 1024 };

const $ = <T extends HTMLElement = HTMLElement>(id: string): T => document.getElementById(id) as T;

const pickButton = $<HTMLButtonElement>('pick');
const fileInput = $<HTMLInputElement>('file');
const autoPicks = $('auto-picks');
const mergePicks = $('merge-picks');
const pickMainButton = $<HTMLButtonElement>('pick-main');
const fileMainInput = $<HTMLInputElement>('file-main');
const pickInstButton = $<HTMLButtonElement>('pick-inst');
const fileInstInput = $<HTMLInputElement>('file-inst');
const mergeRunButton = $<HTMLButtonElement>('merge-run');
const mainName = $('main-name');
const instName = $('inst-name');
const modeAutoButton = $<HTMLButtonElement>('mode-auto');
const modeMergeButton = $<HTMLButtonElement>('mode-merge');
const dropHint = $('drop-hint');
const headerHint = $('header-hint');
const dropZone = $('drop');
const alertBox = $('alert');
const sourceBox = $('source');
const video = $<HTMLVideoElement>('video');
const playButton = $<HTMLButtonElement>('play');
const playVocalButton = $<HTMLButtonElement>('play-vocal');
const playInstButton = $<HTMLButtonElement>('play-inst');
const playTime = $('play-time');
const exportButton = $<HTMLButtonElement>('export');
const cancelButton = $<HTMLButtonElement>('cancel');
const exportHint = $('export-hint');
const progressWrap = $('progress-wrap');
const progressBar = $('progress-bar');
const statusBox = $('status');
const waveVocal = $<HTMLCanvasElement>('wave-vocal');
const waveInst = $<HTMLCanvasElement>('wave-inst');

let audioContext: AudioContext | null = null;
let loaded: Loaded | null = null;
type Mode = 'auto' | 'merge';
let mode: Mode = 'auto';
let mergeMain: File | null = null;
let mergeInstrument: File | null = null;
type PreviewTarget = 'karaoke' | 'vocal' | 'instrumental';
let preview: { node: AudioBufferSourceNode; startedAt: number; target: PreviewTarget } | null =
  null;
let previewTimer = 0;
let renderAbort: AbortController | null = null;

/* ------------------------------------------------------------------ */
/* UI helpers                                                          */
/* ------------------------------------------------------------------ */

function formatSize(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

function formatTime(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return '0:00';
  const total = Math.floor(seconds);
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`;
}

function setAlert(message: string, tone: 'warn' | 'error' = 'warn'): void {
  if (!message) {
    alertBox.classList.add('hidden');
    alertBox.textContent = '';
    return;
  }
  alertBox.textContent = message;
  alertBox.classList.toggle('error', tone === 'error');
  alertBox.classList.remove('hidden');
}

function setStatus(message: string): void {
  statusBox.textContent = message;
}

function setStep(step: StepName, state: StepState, note = ''): void {
  const item = $(`step-${step}`);
  const label = $(`state-${step}`);
  item.classList.remove('wait', 'run', 'done', 'fail');
  item.classList.add(state);
  label.textContent = note || { wait: 'menunggu', run: 'berjalan…', done: 'selesai', fail: 'gagal' }[state];
}

function resetSteps(): void {
  for (const step of ['audio', 'split', 'pan', 'render'] as const) setStep(step, 'wait');
}

function setProgress(fraction: number | null): void {
  if (fraction === null) {
    progressWrap.classList.add('hidden');
    progressBar.style.width = '0%';
    return;
  }
  progressWrap.classList.remove('hidden');
  progressBar.style.width = `${Math.round(Math.min(1, Math.max(0, fraction)) * 100)}%`;
}

function setBusy(busy: boolean): void {
  pickButton.disabled = busy;
  pickMainButton.disabled = busy;
  pickInstButton.disabled = busy;
  mergeRunButton.disabled = busy || !mergeMain || !mergeInstrument;
  playButton.disabled = busy || !loaded;
  playVocalButton.disabled = busy || !loaded;
  playInstButton.disabled = busy || !loaded;
  exportButton.disabled = busy || !loaded;
  cancelButton.classList.toggle('hidden', !busy || !loaded || loaded.kind !== 'video');
}

const nextFrame = () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));

/** Gambar bentuk gelombang dari PCM supaya pemisahannya bisa dilihat sekilas. */
function drawWave(canvas: HTMLCanvasElement, data: Float32Array): void {
  const ratio = window.devicePixelRatio || 1;
  const width = Math.max(120, canvas.clientWidth || 520);
  const height = 64;
  canvas.width = Math.floor(width * ratio);
  canvas.height = Math.floor(height * ratio);

  const board = canvas.getContext('2d');
  if (!board) return;
  board.scale(ratio, ratio);
  board.clearRect(0, 0, width, height);

  const middle = height / 2;
  board.strokeStyle = 'rgba(255, 255, 255, 0.08)';
  board.beginPath();
  board.moveTo(0, middle);
  board.lineTo(width, middle);
  board.stroke();

  const bars = Math.max(24, Math.floor(width / 3));
  const bucket = Math.max(1, Math.floor(data.length / bars));
  const stride = Math.max(1, Math.floor(bucket / 24));
  board.fillStyle = canvas === waveVocal ? '#8b7bff' : '#4ade80';

  for (let i = 0; i < bars; i += 1) {
    const start = i * bucket;
    let peak = 0;
    for (let j = start; j < start + bucket && j < data.length; j += stride) {
      const value = Math.abs(data[j]);
      if (value > peak) peak = value;
    }
    const bar = Math.max(1, Math.min(middle, peak * middle * 0.94));
    board.fillRect(i * 3, middle - bar, 2, bar * 2);
  }
}

function clearWaves(): void {
  for (const canvas of [waveVocal, waveInst]) {
    const board = canvas.getContext('2d');
    board?.clearRect(0, 0, canvas.width, canvas.height);
  }
}

/* ------------------------------------------------------------------ */
/* Mode: pisah otomatis / gabung dua berkas                            */
/* ------------------------------------------------------------------ */

/** Label langkah berbeda per mode: mode gabung tidak mengekstrak apa pun. */
const STEP_LABELS: Record<Mode, Record<StepName, string>> = {
  auto: {
    audio: 'Ekstrak audio',
    split: 'Pisahkan instrumen dari audio',
    pan: 'Panning instrumen L / audio penuh R',
    render: 'Render hasil',
  },
  merge: {
    audio: 'Muat berkas utama (audio/video)',
    split: 'Muat audio instrumen',
    pan: 'Panning instrumen L / audio penuh R',
    render: 'Render hasil',
  },
};

const HEADER_HINTS: Record<Mode, string> = {
  auto: 'Ekstrak audio, pisahkan instrumen, lalu panning instrumen ke kiri dan audio asli utuh ke kanan.',
  merge:
    'Unggah berkas utama (audio/video) dan audio instrumen: instrumen ke kiri, audio utama utuh ke kanan.',
};

const DROP_HINTS: Record<Mode, string> = {
  auto: 'Tarik berkas audio (MP3/WAV) atau video (MP4/WebM/MOV) ke sini, atau pakai tombol Pilih berkas.',
  merge:
    'Tarik dua berkas ke sini: berkas utama (audio/video) lalu audio instrumen. Bisa juga lewat tombol di atas.',
};

function applyModeCopy(): void {
  for (const step of ['audio', 'split', 'pan', 'render'] as const) {
    $(`label-${step}`).textContent = STEP_LABELS[mode][step];
  }
  headerHint.textContent = HEADER_HINTS[mode];
  dropHint.textContent = DROP_HINTS[mode];
}

function updateMergeNames(): void {
  mainName.textContent = mergeMain
    ? `${mergeMain.name} · ${formatSize(mergeMain.size)}`
    : 'audio/video · belum dipilih';
  instName.textContent = mergeInstrument
    ? `${mergeInstrument.name} · ${formatSize(mergeInstrument.size)}`
    : 'audio · belum dipilih';
  mergeRunButton.disabled = !mergeMain || !mergeInstrument;
}

function setMode(next: Mode): void {
  if (mode === next) return;
  mode = next;
  releaseLoaded();
  setAlert('');
  setStatus('');
  resetSteps();
  mergeMain = null;
  mergeInstrument = null;
  updateMergeNames();
  modeAutoButton.classList.toggle('active', mode === 'auto');
  modeMergeButton.classList.toggle('active', mode === 'merge');
  autoPicks.classList.toggle('hidden', mode !== 'auto');
  mergePicks.classList.toggle('hidden', mode !== 'merge');
  exportButton.textContent = 'Ekspor';
  exportHint.textContent = 'Pilih berkas dulu.';
  applyModeCopy();
}

/** Satu berkas video selalu jadi berkas utama; audio mengisi slot yang kosong. */
function assignMergeFile(file: File): void {
  if (kindOf(file) === 'video' || !mergeMain) mergeMain = file;
  else mergeInstrument = file;
  updateMergeNames();
}

/* ------------------------------------------------------------------ */
/* Preview                                                             */
/* ------------------------------------------------------------------ */

/** Label ketiga tombol putar mengikuti apa yang sedang berbunyi. */
function updatePreviewButtons(): void {
  const active = preview?.target ?? null;
  playButton.textContent = active === 'karaoke' ? 'Hentikan pratinjau' : 'Putar pratinjau';
  playVocalButton.textContent = active === 'vocal' ? 'Hentikan audio penuh' : 'Putar audio penuh';
  playInstButton.textContent = active === 'instrumental' ? 'Hentikan instrumen' : 'Putar instrumen';
}

function stopPreview(): void {
  if (preview) {
    try {
      preview.node.stop();
    } catch {
      // Sudah berhenti.
    }
    preview.node.disconnect();
    preview = null;
  }
  cancelAnimationFrame(previewTimer);
  updatePreviewButtons();
}

function startPreview(target: PreviewTarget): void {
  if (!loaded || !audioContext) return;
  stopPreview();

  const buffer = audioContext.createBuffer(2, loaded.length, loaded.sampleRate);
  if (target === 'vocal') {
    // Kedua trek itu mono, jadi diputar di dua kanal saat diperiksa — tanpa
    // panning karaoke, supaya yang dinilai memang isi treknya.
    buffer.copyToChannel(loaded.separation.vocal, 0);
    buffer.copyToChannel(loaded.separation.vocal, 1);
  } else if (target === 'instrumental') {
    buffer.copyToChannel(loaded.separation.instrumental, 0);
    buffer.copyToChannel(loaded.separation.instrumental, 1);
  } else {
    buffer.copyToChannel(loaded.stereo.left, 0);
    buffer.copyToChannel(loaded.stereo.right, 1);
  }

  const node = audioContext.createBufferSource();
  node.buffer = buffer;
  node.connect(audioContext.destination);
  node.onended = () => {
    if (preview?.node === node) stopPreview();
  };
  node.start();
  preview = { node, startedAt: audioContext.currentTime, target };
  updatePreviewButtons();

  const tick = () => {
    if (!preview || !audioContext) return;
    playTime.textContent = formatTime(audioContext.currentTime - preview.startedAt);
    previewTimer = requestAnimationFrame(tick);
  };
  tick();
}

/* ------------------------------------------------------------------ */
/* Load + analyse                                                      */
/* ------------------------------------------------------------------ */

function kindOf(file: File): MediaKind {
  if (file.type.startsWith('video/')) return 'video';
  if (file.type.startsWith('audio/')) return 'audio';
  return /\.(mp4|m4v|webm|mov|mkv|avi)$/i.test(file.name) ? 'video' : 'audio';
}

function baseName(name: string): string {
  return name.replace(/\.[^.]+$/, '') || 'hasil';
}

function releaseLoaded(): void {
  stopPreview();
  if (loaded) URL.revokeObjectURL(loaded.url);
  loaded = null;
  video.pause();
  video.removeAttribute('src');
  video.load();
  video.classList.add('hidden');
  clearWaves();
  playTime.textContent = '0:00';
  setProgress(null);
}

/** Resample linear; hanya dipakai kalau laju sumber berbeda dari laju model. */
function resampleLinear(input: Float32Array, from: number, to: number): Pcm {
  if (from === to || input.length === 0) return input as Pcm;
  const ratio = to / from;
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
 * Pisahkan memakai model htdemucs ONNX di proses utama Electron.
 *
 * `null` berarti jendela tidak punya jembatan desktop (mis. halaman dibuka di
 * browser biasa); pemanggil lalu memakai pemisahan cepat tanpa model.
 */
async function separateWithModel(
  left: Float32Array,
  right: Float32Array,
  sampleRate: number,
): Promise<Separation | null> {
  const bridge = window.giga;
  if (!bridge?.separateKaraoke) return null;

  setProgress(0);
  const result = await bridge.separateKaraoke(left, right, sampleRate, (update) => {
    setProgress(update.total > 0 ? update.done / update.total : 0);
    setStatus(
      update.phase === 'download'
        ? `Mengunduh model AI ${formatSize(update.done)} dari ${formatSize(update.total)}…`
        : `Memisahkan vokal dengan model AI · segmen ${update.done}/${update.total}…`,
    );
  });
  setProgress(null);

  if (!result.ok) throw new Error(result.error ?? 'Model AI gagal dijalankan.');
  if (!result.instrumental) throw new Error('Model AI tidak mengembalikan instrumen.');

  const instrumentRate = result.sampleRate ?? sampleRate;
  const instrumental = resampleLinear(new Float32Array(result.instrumental), instrumentRate, sampleRate);
  const length = Math.min(instrumental.length, left.length);
  const vocal = new Float32Array(length);
  for (let i = 0; i < length; i += 1) vocal[i] = (left[i] + right[i]) / 2;

  let peak = 0;
  for (let i = 0; i < length; i += 1) {
    const magnitude = Math.max(Math.abs(vocal[i]), Math.abs(instrumental[i]));
    if (magnitude > peak) peak = magnitude;
  }
  const gain = peak > 1 ? 1 / peak : 1;
  if (gain < 1) {
    for (let i = 0; i < length; i += 1) {
      vocal[i] *= gain;
      instrumental[i] *= gain;
    }
  }

  return { sampleRate, length, vocal, instrumental, peak, gain };
}

/**
 * Mode "Gabung 2 berkas": berkas utama menyumbang kanal kanan (audio utuh, dan
 * gambarnya untuk MP4), berkas instrumen menyumbang kanal kiri. Tidak ada
 * pemisahan otomatis di jalur ini.
 */
async function loadMergeFiles(): Promise<void> {
  const mainFile = mergeMain;
  const instrumentFile = mergeInstrument;
  if (!mainFile || !instrumentFile) return;

  releaseLoaded();
  setAlert('');
  setStatus('');
  resetSteps();
  setBusy(true);
  sourceBox.innerHTML = '';

  const kind = kindOf(mainFile);
  if (mainFile.size > LIMITS[kind]) {
    setStep('audio', 'fail');
    setAlert(
      `Berkas utama ${formatSize(mainFile.size)} melebihi batas ${kind === 'video' ? '500 MB' : '100 MB'}.`,
      'error',
    );
    setBusy(false);
    return;
  }
  if (instrumentFile.size > LIMITS.audio) {
    setStep('split', 'fail');
    setAlert(`Audio instrumen ${formatSize(instrumentFile.size)} melebihi batas 100 MB.`, 'error');
    setBusy(false);
    return;
  }

  const title = document.createElement('strong');
  title.textContent = mainFile.name;
  const meta = document.createElement('span');
  meta.className = 'muted';
  meta.textContent = `${kind === 'video' ? 'Video' : 'Audio'} · ${formatSize(mainFile.size)}`;
  const second = document.createElement('span');
  second.className = 'muted';
  second.textContent = `Instrumen: ${instrumentFile.name} · ${formatSize(instrumentFile.size)}`;
  sourceBox.append(title, meta, second);

  const url = URL.createObjectURL(mainFile);
  let context = audioContext;
  try {
    context ??= new AudioContext({ sampleRate: 44_100 });
    audioContext = context;
    if (context.state === 'suspended') await context.resume();
  } catch (error) {
    URL.revokeObjectURL(url);
    setAlert(
      `Perangkat audio tidak bisa dibuka: ${error instanceof Error ? error.message : error}`,
      'error',
    );
    setBusy(false);
    return;
  }

  try {
    setStep('audio', 'run', 'membaca audio berkas utama…');
    const mainBuffer = await context.decodeAudioData(await mainFile.arrayBuffer()).catch(() => {
      throw new Error(
        kind === 'video'
          ? 'Trek audio video ini tidak bisa dibaca. Pastikan videonya punya audio (MP4/WebM/MOV dengan AAC atau Opus).'
          : 'Audio berkas utama tidak bisa didekode. Format yang didukung: MP3 dan WAV.',
      );
    });
    setStep('audio', 'done', `${formatTime(mainBuffer.duration)} · ${mainBuffer.sampleRate / 1000} kHz`);

    if (kind === 'video') {
      video.src = url;
      video.classList.remove('hidden');
      await new Promise<void>((resolve, reject) => {
        video.onloadedmetadata = () => resolve();
        video.onerror = () => reject(new Error('Video tidak bisa dibuka di jendela ini.'));
      });
      video.currentTime = 0;
    }

    setStep('split', 'run', 'membaca audio instrumen…');
    const instrumentBuffer = await context
      .decodeAudioData(await instrumentFile.arrayBuffer())
      .catch(() => {
        throw new Error('Audio instrumen tidak bisa didekode. Format yang didukung: MP3 dan WAV.');
      });
    setStep(
      'split',
      'done',
      `${formatTime(instrumentBuffer.duration)} · ${instrumentBuffer.sampleRate / 1000} kHz`,
    );

    const { separation, report } = mergeTwoTracks(
      downmix(mainBuffer),
      downmix(instrumentBuffer),
      mainBuffer.sampleRate,
    );

    setStep('pan', 'run');
    const stereo = toKaraokeStereo(separation);
    setStep('pan', 'done', 'instrumen kiri · audio penuh kanan');

    setStep('render', 'wait', 'siap');
    drawWave(waveVocal, separation.vocal);
    drawWave(waveInst, separation.instrumental);

    loaded = {
      file: mainFile,
      kind,
      url,
      sampleRate: stereo.sampleRate,
      length: stereo.left.length,
      duration: mainBuffer.duration,
      separation,
      stereo,
    };

    if (report.missingSeconds > 0.25) {
      setAlert(
        `Audio instrumen lebih pendek ${report.missingSeconds.toFixed(2)} detik; bagian akhir kanal ` +
          'kiri berisi senyap.',
      );
    } else if (report.trimmedSeconds > 0.25) {
      setAlert(
        `Audio instrumen lebih panjang ${report.trimmedSeconds.toFixed(2)} detik; kelebihannya ` +
          'dipotong karena durasi mengikuti berkas utama.',
      );
    }
    if (separation.gain < 1) {
      setStatus(
        `Level diturunkan ${(20 * Math.log10(separation.gain)).toFixed(1)} dB agar tidak clipping.`,
      );
    }

    exportHint.textContent =
      kind === 'video'
        ? 'Hasil: MP4 (video asli + audio karaoke stereo).'
        : 'Hasil: MP3 CBR 320 kbps · 44,1 kHz · stereo.';
    exportButton.textContent = kind === 'video' ? 'Ekspor .mp4' : 'Ekspor .mp3';
    playButton.disabled = false;
    exportButton.disabled = false;
  } catch (error) {
    URL.revokeObjectURL(url);
    setAlert(error instanceof Error ? error.message : String(error), 'error');
    for (const step of ['audio', 'split', 'pan'] as const) {
      if ($(`step-${step}`).classList.contains('run')) setStep(step, 'fail');
    }
  } finally {
    setBusy(false);
  }
}

async function loadFile(file: File): Promise<void> {
  releaseLoaded();
  setAlert('');
  setStatus('');
  resetSteps();
  setBusy(true);
  sourceBox.innerHTML = '';

  const kind = kindOf(file);
  const limit = LIMITS[kind];
  if (file.size > limit) {
    setStep('audio', 'fail');
    setAlert(
      `Berkas ${formatSize(file.size)} melebihi batas ${kind === 'video' ? '500 MB' : '100 MB'}.`,
      'error',
    );
    setBusy(false);
    return;
  }

  const title = document.createElement('strong');
  title.textContent = file.name;
  const meta = document.createElement('span');
  meta.className = 'muted';
  meta.textContent = `${kind === 'video' ? 'Video' : 'Audio'} · ${formatSize(file.size)}`;
  sourceBox.append(title, meta);

  const url = URL.createObjectURL(file);
  let context = audioContext;
  try {
    context ??= new AudioContext({ sampleRate: 44_100 });
    audioContext = context;
    if (context.state === 'suspended') await context.resume();
  } catch (error) {
    setAlert(
      `Perangkat audio tidak bisa dibuka: ${error instanceof Error ? error.message : error}`,
      'error',
    );
    URL.revokeObjectURL(url);
    setBusy(false);
    return;
  }

  try {
    setStep('audio', 'run');
    const bytes = await file.arrayBuffer();
    let buffer: AudioBuffer;
    try {
      buffer = await context.decodeAudioData(bytes);
    } catch {
      throw new Error(
        kind === 'video'
          ? 'Trek audio video ini tidak bisa diekstrak. Pastikan videonya punya audio (MP4/WebM/MOV dengan AAC atau Opus).'
          : 'Audio tidak bisa didekode. Format yang didukung: MP3 dan WAV.',
      );
    }
    setStep('audio', 'done', `${formatTime(buffer.duration)} · ${buffer.sampleRate / 1000} kHz`);

    if (kind === 'video') {
      video.src = url;
      video.classList.remove('hidden');
      await new Promise<void>((resolve, reject) => {
        video.onloadedmetadata = () => resolve();
        video.onerror = () => reject(new Error('Video tidak bisa dibuka di jendela ini.'));
      });
      video.currentTime = 0;
    }

    setStep('split', 'run');
    const left = buffer.getChannelData(0);
    const right = buffer.numberOfChannels > 1 ? buffer.getChannelData(1) : left;

    let separation: Separation;
    let usedModel = false;
    try {
      const modeled = await separateWithModel(left, right, buffer.sampleRate);
      if (modeled) {
        separation = modeled;
        usedModel = true;
        setStep('split', 'done', 'model AI · instrumen');
      } else {
        separation = separate(left, right, buffer.sampleRate);
        setStep('split', 'done', 'cepat · tanpa model');
      }
    } catch (error) {
      separation = separate(left, right, buffer.sampleRate);
      setStep('split', 'done', 'cepat · tanpa model');
      setAlert(
        `Model AI tidak bisa dipakai: ${error instanceof Error ? error.message : error} ` +
          'Pemisahan cepat tanpa model dipakai sebagai gantinya.',
      );
    }
    setStatus('');

    if (!usedModel && buffer.numberOfChannels < 2) {
      setAlert(
        'Berkas ini mono, jadi tidak ada isi samping yang bisa dipakai. Instrumen hanya bisa ' +
          'mempertahankan drum dan bass; sisanya tidak bisa dipisah. Pakai rekaman stereo untuk ' +
          'hasil terbaik.',
      );
    }

    setStep('pan', 'run');
    const stereo = toKaraokeStereo(separation);
    setStep('pan', 'done', 'instrumen kiri · audio penuh kanan');

    setStep('render', 'wait', 'siap');
    drawWave(waveVocal, separation.vocal);
    drawWave(waveInst, separation.instrumental);

    loaded = {
      file,
      kind,
      url,
      sampleRate: stereo.sampleRate,
      length: stereo.left.length,
      duration: buffer.duration,
      separation,
      stereo,
    };

    if (separation.gain < 1) {
      setStatus(`Level diturunkan ${(20 * Math.log10(separation.gain)).toFixed(1)} dB agar tidak clipping.`);
    }

    exportHint.textContent =
      kind === 'video'
        ? 'Hasil: MP4 (video asli + audio karaoke stereo).'
        : 'Hasil: MP3 CBR 320 kbps · 44,1 kHz · stereo.';
    exportButton.textContent = kind === 'video' ? 'Ekspor .mp4' : 'Ekspor .mp3';
    playButton.disabled = false;
    exportButton.disabled = false;
  } catch (error) {
    URL.revokeObjectURL(url);
    setAlert(error instanceof Error ? error.message : String(error), 'error');
    for (const step of ['audio', 'split', 'pan'] as const) {
      if ($(`step-${step}`).classList.contains('run')) setStep(step, 'fail');
    }
  } finally {
    setBusy(false);
  }
}

/* ------------------------------------------------------------------ */
/* Save                                                                */
/* ------------------------------------------------------------------ */

async function save(blob: Blob, filename: string): Promise<void> {
  const bytes = new Uint8Array(await blob.arrayBuffer());

  if (window.giga) {
    const result = await window.giga.saveFile(filename, blob.type, bytes);
    if (result.error) throw new Error(result.error);
    if (!result.saved) {
      setStatus('Ekspor dibatalkan.');
      return;
    }
    setStatus(`Tersimpan: ${result.path ?? filename}`);
    return;
  }

  // Tanpa shell desktop (mis. halaman dibuka di browser) tetap bisa diunduh.
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
  setStatus(`Diunduh sebagai ${filename}.`);
}

/* ------------------------------------------------------------------ */
/* MP3 (sumber audio)                                                  */
/* ------------------------------------------------------------------ */

/** Pengaturan berkas MP3 hasil ekspor: CBR 320 kbps, 44,1 kHz, stereo. */
const MP3_BITRATE_KBPS = 320;
const MP3_SAMPLE_RATE = 44_100;
const MP3_CHANNELS = 2;

function toInt16(input: Float32Array): Int16Array {
  const out = new Int16Array(input.length);
  for (let i = 0; i < input.length; i += 1) {
    const value = Math.max(-1, Math.min(1, input[i]));
    out[i] = value < 0 ? value * 0x8000 : value * 0x7fff;
  }
  return out;
}

function encodeMp3(stereo: StereoPcm): Blob {
  // Ekspor selalu 44,1 kHz; sumber dengan laju lain (mis. 48 kHz) di-resample
  // lebih dulu supaya header MP3 dan isinya sama-sama 44,1 kHz.
  const left = toInt16(resampleLinear(stereo.left, stereo.sampleRate, MP3_SAMPLE_RATE));
  const right = toInt16(resampleLinear(stereo.right, stereo.sampleRate, MP3_SAMPLE_RATE));
  // lamejs menulis CBR pada bitrate yang diminta, jadi 320 kbps di sini tetap
  // konstan untuk seluruh berkas.
  const encoder = new Mp3Encoder(MP3_CHANNELS, MP3_SAMPLE_RATE, MP3_BITRATE_KBPS);
  const block = 1152 * 16;
  const parts: BlobPart[] = [];

  for (let offset = 0; offset < left.length; offset += block) {
    const chunkLeft = left.subarray(offset, offset + block);
    const chunkRight = right.subarray(offset, offset + block);
    const encoded = encoder.encodeBuffer(chunkLeft, chunkRight);
    // lamejs mengetik hasilnya sebagai Uint8Array<ArrayBufferLike>; isinya tetap
    // byte MP3 biasa, jadi aman dijadikan bagian Blob.
    if (encoded.length > 0) parts.push(encoded as unknown as BlobPart);
  }

  const tail = encoder.flush();
  if (tail.length > 0) parts.push(tail as unknown as BlobPart);

  return new Blob(parts, { type: 'audio/mpeg' });
}

/* ------------------------------------------------------------------ */
/* MP4 (sumber video)                                                  */
/* ------------------------------------------------------------------ */

type AudioChunk = { chunk: EncodedAudioChunk; meta?: EncodedAudioChunkMetadata };

const AVC_CANDIDATES = ['avc1.640028', 'avc1.4d0028', 'avc1.42001f'];
/** Durasi satu bingkai pada 30 fps, dipakai kalau encoder tidak mengirim durasi. */
const FRAME_DURATION_US = Math.round(1_000_000 / 30);

/**
 * Encoder tidak pernah memberi konfigurasi H.264 (SPS/PPS). Tanpa itu mp4-muxer
 * gagal jauh di dalam `finalize()` dengan pesan yang tidak berguna
 * ("Cannot read properties of null (reading 'colorSpace')").
 */
class MissingVideoConfigError extends Error {
  constructor(message = 'Encoder H.264 tidak memberi konfigurasi dekoder (SPS/PPS).') {
    super(message);
    this.name = 'MissingVideoConfigError';
  }
}

/** AAC dari PCM karaoke, seluruhnya di muka sebelum perekaman video dimulai. */
async function encodeAac(stereo: StereoPcm): Promise<AudioChunk[]> {
  const chunks: AudioChunk[] = [];
  let failure: unknown = null;

  const encoder = new AudioEncoder({
    output: (chunk, meta) => chunks.push({ chunk, meta }),
    error: (error) => {
      failure = error;
    },
  });

  const config: AudioEncoderConfig = {
    codec: 'mp4a.40.2',
    sampleRate: stereo.sampleRate,
    numberOfChannels: 2,
    bitrate: 192_000,
  };

  const support = await AudioEncoder.isConfigSupported(config);
  if (!support.supported) {
    throw new Error('Encoder AAC tidak tersedia di mesin ini, jadi MP4 tidak bisa dibuat.');
  }

  encoder.configure(config);
  const frame = 1024;
  const total = stereo.left.length;

  try {
    for (let offset = 0; offset < total; offset += frame) {
      const count = Math.min(frame, total - offset);
      const planar = new Float32Array(count * 2);
      planar.set(stereo.left.subarray(offset, offset + count), 0);
      planar.set(stereo.right.subarray(offset, offset + count), count);

      const data = new AudioData({
        format: 'f32-planar',
        sampleRate: stereo.sampleRate,
        numberOfFrames: count,
        numberOfChannels: 2,
        timestamp: Math.round((offset / stereo.sampleRate) * 1_000_000),
        data: planar,
      });
      encoder.encode(data);
      data.close();
      if (encoder.encodeQueueSize > 32) await nextFrame();
    }
    await encoder.flush();
    if (failure) throw failure;
    return chunks;
  } finally {
    if (encoder.state !== 'closed') encoder.close();
  }
}

async function pickAvcConfig(width: number, height: number, frameRate: number): Promise<VideoEncoderConfig> {
  const bitrate = Math.round(width * height * Math.min(30, frameRate) * 0.12);
  for (const codec of AVC_CANDIDATES) {
    const config: VideoEncoderConfig = { codec, width, height, bitrate, framerate: frameRate };
    const support = await VideoEncoder.isConfigSupported(config).catch(() => null);
    if (support?.supported) return config;
  }
  throw new Error(
    'Encoder H.264/AVC tidak tersedia di mesin ini, jadi MP4 tidak bisa dibuat. ' +
      'Coba perbarui driver grafis atau gunakan versi Giga Studio yang lebih baru.',
  );
}

/**
 * Ambil setiap bingkai yang dipresentasikan elemen <video> ke kanvas, encode
 * H.264, lalu mux dengan AAC karaoke. Perekaman mengikuti durasi video karena
 * bingkai diambil dari pemutaran sungguhan — cara ini tidak butuh demuxer MP4
 * dan menjaga video asli apa adanya secara visual.
 */
async function renderMp4(
  data: Loaded,
  onProgress: (fraction: number) => void,
  signal: AbortSignal,
  hardwareAcceleration: NonNullable<VideoEncoderConfig['hardwareAcceleration']>,
): Promise<Blob> {
  if (!Number.isFinite(video.duration) || video.duration <= 0) {
    throw new Error('Durasi video tidak terbaca, jadi MP4 tidak bisa dirender.');
  }

  const width = Math.floor(video.videoWidth / 2) * 2;
  const height = Math.floor(video.videoHeight / 2) * 2;
  if (width < 2 || height < 2) throw new Error('Video tidak punya bingkai yang bisa dibaca.');

  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const board = canvas.getContext('2d', { alpha: false });
  if (!board) throw new Error('Kanvas 2D tidak tersedia.');

  const audioChunks = await encodeAac(data.stereo);
  const config: VideoEncoderConfig = {
    ...(await pickAvcConfig(width, height, 30)),
    hardwareAcceleration,
  };

  const target = new ArrayBufferTarget();
  const muxer = new Muxer({
    target,
    video: { codec: 'avc', width, height },
    audio: { codec: 'aac', numberOfChannels: 2, sampleRate: data.sampleRate },
    fastStart: 'in-memory',
    // Bingkai pertama yang dipresentasikan <video> biasanya berada di
    // mediaTime ≈ 0,033 dtk, bukan 0, dan muxer menolak timestamp awal bukan 0.
    // 'offset' menggeser tiap trek agar mulainya di nol.
    firstTimestampBehavior: 'offset',
  });

  let encoderFailure: unknown = null;
  /** mp4-muxer perlu `decoderConfig` (avcC); sebagian encoder perangkat tidak mengirimnya. */
  let videoConfigSeen = false;
  let videoConfigBytes = 0;
  let muxedVideoChunks = 0;
  const encoder = new VideoEncoder({
    // Exception di callback ini ditelan Chromium. Tanpa try/catch sendiri,
    // satu chunk yang ditolak muxer membuat seluruh video hilang diam-diam dan
    // baru terlihat sebagai crash di finalize().
    output: (chunk, meta) => {
      try {
        if (meta?.decoderConfig) {
          videoConfigSeen = true;
          const description = meta.decoderConfig.description as { byteLength?: number } | undefined;
          videoConfigBytes = description?.byteLength ?? 0;
        }
        // EncodedVideoChunk.duration boleh null (encoder perangkat sering tidak
        // mengisinya) sedangkan mp4-muxer menolak durasi non-finite, jadi pakai
        // durasi bingkai kita sendiri.
        const bytes = new Uint8Array(chunk.byteLength);
        chunk.copyTo(bytes);
        const duration = chunk.duration ?? FRAME_DURATION_US;
        muxer.addVideoChunkRaw(bytes, chunk.type, chunk.timestamp, duration, meta);
        muxedVideoChunks += 1;
      } catch (error) {
        if (!encoderFailure) encoderFailure = error;
      }
    },
    error: (error) => {
      encoderFailure = error;
    },
  });
  encoder.configure(config);

  const duration = Math.min(video.duration, data.duration > 0 ? data.duration : video.duration);
  let audioCursor = 0;
  let frames = 0;

  const flushAudio = (untilTimestamp: number) => {
    while (audioCursor < audioChunks.length && audioChunks[audioCursor].chunk.timestamp <= untilTimestamp) {
      const entry = audioChunks[audioCursor];
      muxer.addAudioChunk(entry.chunk, entry.meta);
      audioCursor += 1;
    }
  };

  const waitForQueue = async (max: number) => {
    while (encoder.encodeQueueSize > max && !signal.aborted) await nextFrame();
  };

  video.pause();
  video.currentTime = 0;
  await nextFrame();

  try {
    await new Promise<void>((resolve, reject) => {
      const onAbort = () => {
        video.pause();
        reject(new DOMException('Dibatalkan', 'AbortError'));
      };
      signal.addEventListener('abort', onAbort, { once: true });

      let finished = false;
      const finish = async () => {
        if (finished || signal.aborted) return;
        finished = true;
        signal.removeEventListener('abort', onAbort);
        video.pause();
        try {
          // Codec bisa sudah menutup dirinya sendiri setelah error internal; dalam
          // keadaan itu flush() hanya menghasilkan error lain yang menutupi
          // penyebab sebenarnya.
          if (encoderFailure) throw encoderFailure;
          if (encoder.state !== 'configured') {
            throw new Error('Encoder video ditutup sebelum semua bingkai selesai diproses.');
          }
          await encoder.flush();
          if (encoderFailure) throw encoderFailure;
          flushAudio(Number.POSITIVE_INFINITY);
          if (!videoConfigSeen || videoConfigBytes === 0) throw new MissingVideoConfigError();
          try {
            muxer.finalize();
          } catch (error) {
            // Pesan sebaris dari pustaka tidak memberi petunjuk apa pun, jadi
            // sertakan angka nyatanya: jumlah bingkai, audio, dan ukuran config.
            throw new Error(
              `Gagal menutup berkas MP4 (${frames} bingkai, ${muxedVideoChunks} chunk masuk muxer, ` +
                `${audioChunks.length} potongan audio, ${videoConfigBytes} byte config encoder): ` +
                (error instanceof Error ? error.message : String(error)),
            );
          }
          resolve();
        } catch (error) {
          reject(error);
        }
      };

      const step: VideoFrameRequestCallback = (_now, metadata) => {
        if (signal.aborted || finished) return;
        if (encoder.state !== 'configured') {
          finished = true;
          signal.removeEventListener('abort', onAbort);
          reject(
            encoderFailure instanceof Error
              ? encoderFailure
              : new Error('Encoder video berhenti sebelum semua bingkai selesai diproses.'),
          );
          return;
        }

        const timestamp = Math.round(metadata.mediaTime * 1_000_000);
        board.drawImage(video, 0, 0, width, height);

        const frame = new VideoFrame(canvas, { timestamp, duration: FRAME_DURATION_US });
        try {
          encoder.encode(frame, { keyFrame: frames % 60 === 0 });
        } catch (error) {
          if (!encoderFailure) encoderFailure = error;
        } finally {
          frame.close();
        }
        frames += 1;

        flushAudio(timestamp);
        onProgress(duration > 0 ? Math.min(1, metadata.mediaTime / duration) : 0);

        if (encoder.encodeQueueSize > 4) {
          void waitForQueue(4).then(() => {
            if (!signal.aborted) video.requestVideoFrameCallback(step);
          });
        } else {
          video.requestVideoFrameCallback(step);
        }
      };

      video.onended = () => void finish();
      video.onerror = () => reject(new Error('Video berhenti karena kesalahan pemutaran.'));

      void video
        .play()
        .then(() => video.requestVideoFrameCallback(step))
        .catch(reject);
    });
  } catch (error) {
    if (encoder.state !== 'closed') encoder.close();
    video.currentTime = 0;
    throw error;
  }

  if (encoder.state !== 'closed') encoder.close();
  if (!target.buffer) throw new Error('MP4 kosong: tidak ada bingkai yang berhasil dirender.');
  return new Blob([target.buffer], { type: 'video/mp4' });
}

/**
 * Encoder H.264 berbasis perangkat (Media Foundation di Windows) kadang tidak
 * menyertakan SPS/PPS pada chunk yang dikeluarkannya. Encoder perangkat lunak
 * selalu menyertakannya, jadi rekam ulang sekali sebelum menyerah.
 */
async function renderMp4WithRetry(
  data: Loaded,
  onProgress: (fraction: number) => void,
  signal: AbortSignal,
): Promise<Blob> {
  try {
    return await renderMp4(data, onProgress, signal, 'no-preference');
  } catch (error) {
    if (!(error instanceof MissingVideoConfigError) || signal.aborted) throw error;
    onProgress(0);
    setStatus('Encoder perangkat tidak memberi konfigurasi H.264; mengulang dengan encoder perangkat lunak…');
    return await renderMp4(data, onProgress, signal, 'prefer-software');
  }
}

/* ------------------------------------------------------------------ */
/* Ekspor                                                              */
/* ------------------------------------------------------------------ */

async function runExport(): Promise<void> {
  const data = loaded;
  if (!data) return;

  stopPreview();
  setBusy(true);
  setAlert('');
  setStatus('Menyiapkan ekspor…');
  await nextFrame();

  const controller = new AbortController();
  renderAbort = controller;

  try {
    setStep('render', 'run');
    let blob: Blob;
    let filename: string;

    if (data.kind === 'video') {
      blob = await renderMp4WithRetry(
        data,
        (fraction) => {
          setProgress(fraction);
          setStatus(`Merender MP4… ${Math.round(fraction * 100)}%`);
        },
        controller.signal,
      );
      filename = `${baseName(data.file.name)} karaoke.mp4`;
    } else {
      blob = encodeMp3(data.stereo);
      filename = `${baseName(data.file.name)} karaoke.mp3`;
    }

    setStep('render', 'done', formatSize(blob.size));
    setProgress(null);
    setStatus(`Menyimpan ${filename}…`);
    await save(blob, filename);
  } catch (error) {
    if (error instanceof DOMException && error.name === 'AbortError') {
      setStep('render', 'wait', 'dibatalkan');
      setStatus('Ekspor dibatalkan.');
    } else {
      setStep('render', 'fail');
      setAlert(error instanceof Error ? error.message : String(error), 'error');
    }
    setProgress(null);
  } finally {
    renderAbort = null;
    setBusy(false);
  }
}

/* ------------------------------------------------------------------ */
/* Wiring                                                              */
/* ------------------------------------------------------------------ */

pickButton.addEventListener('click', () => fileInput.click());

fileInput.addEventListener('change', () => {
  const file = fileInput.files?.[0];
  fileInput.value = '';
  if (file) void loadFile(file);
});

modeAutoButton.addEventListener('click', () => setMode('auto'));
modeMergeButton.addEventListener('click', () => setMode('merge'));

pickMainButton.addEventListener('click', () => fileMainInput.click());
fileMainInput.addEventListener('change', () => {
  const file = fileMainInput.files?.[0];
  fileMainInput.value = '';
  if (file) assignMergeFile(file);
});

pickInstButton.addEventListener('click', () => fileInstInput.click());
fileInstInput.addEventListener('change', () => {
  const file = fileInstInput.files?.[0];
  fileInstInput.value = '';
  if (file) {
    mergeInstrument = file;
    updateMergeNames();
  }
});

mergeRunButton.addEventListener('click', () => void loadMergeFiles());

for (const type of ['dragenter', 'dragover'] as const) {
  dropZone.addEventListener(type, (event) => {
    event.preventDefault();
    dropZone.classList.add('active');
  });
}

for (const type of ['dragleave', 'dragend'] as const) {
  dropZone.addEventListener(type, () => dropZone.classList.remove('active'));
}

dropZone.addEventListener('drop', (event) => {
  event.preventDefault();
  dropZone.classList.remove('active');
  const files = Array.from(event.dataTransfer?.files ?? []);
  if (files.length === 0) return;

  if (mode === 'merge') {
    // Mode gabung butuh dua berkas; proses tetap menunggu tombol Proses.
    for (const file of files) assignMergeFile(file);
    setStatus(
      mergeMain && mergeInstrument
        ? 'Kedua berkas siap. Tekan Proses untuk menggabungkannya.'
        : 'Tambahkan satu berkas lagi, lalu tekan Proses.',
    );
    return;
  }

  const file = files[0];
  if (file) void loadFile(file);
});

const togglePreview = (target: PreviewTarget) => {
  if (preview?.target === target) stopPreview();
  else startPreview(target);
};

playButton.addEventListener('click', () => togglePreview('karaoke'));
playVocalButton.addEventListener('click', () => togglePreview('vocal'));
playInstButton.addEventListener('click', () => togglePreview('instrumental'));

exportButton.addEventListener('click', () => void runExport());

cancelButton.addEventListener('click', () => renderAbort?.abort());

window.addEventListener('resize', () => {
  if (!loaded) return;
  drawWave(waveVocal, loaded.stereo.left);
  drawWave(waveInst, loaded.stereo.right);
});

window.addEventListener('beforeunload', () => {
  if (loaded) URL.revokeObjectURL(loaded.url);
});

applyModeCopy();
updateMergeNames();
