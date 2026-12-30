import { audioGainAt, decodeAudioFile, normalizeAudio, type AudioSettings } from './audio';

/**
 * Audio tambahan ("dubbing" / overlay) untuk timeline Editor Video.
 *
 * Modelnya sederhana dan deterministik:
 *  - Klip video memakai trim yang sudah ada (`start`–`end`); durasi timeline
 *    sama dengan durasi klip video.
 *  - Klip audio MP3/WAV diletakkan di jalur bawah pada `offset` detik dari awal
 *    klip. Klip bisa digeser (`offset`) dan dipotong (`trimStart`/`trimEnd`
 *    di dalam berkas audio), tetapi selalu muat di dalam durasi klip.
 *  - Volume klip diatur oleh `volume` (gain utama) dan `volumeKeyframes`
 *    (otomasi volume sepanjang klip, mis. fade out di akhir audio). Waktu
 *    keyframe dihitung dari awal klip audio (setelah potongan awal).
 *  - Saat ekspor, audio asli (bila disertakan) dan audio tambahan dicampur
 *    menjadi satu trek PCM stereo. Pratinjau memakai angka volume yang sama.
 *
 * Modul ini ditimpa ke `src/lib/video-overlay.ts` oleh
 * `scripts/sync-renderer.mjs`.
 */

/** Satu titik otomasi volume pada klip audio. */
export type VolumeKeyframe = {
  id: string;
  /** Detik dari awal klip audio (setelah potongan awal). */
  time: number;
  /** Persen dari volume klip: 0 hening, 100 penuh, 200 (+6 dB). */
  volume: number;
};

export type AudioOverlay = {
  file: File;
  /** Durasi berkas audio dalam detik. */
  duration: number;
  /** Potongan di dalam berkas audio, dalam detik. */
  trimStart: number;
  trimEnd: number;
  /** Posisi klip audio pada timeline, dari awal klip video (detik). */
  offset: number;
  /** Volume persen: 0 hening, 100 asli, 200 (+6 dB). */
  volume: number;
  /** Otomasi volume sepanjang klip audio; kosong = volume konstan. */
  volumeKeyframes: VolumeKeyframe[];
};

export const OVERLAY_ACCEPT = 'audio/mpeg,audio/wav,audio/x-wav,.mp3,.wav';
export const OVERLAY_MAX_BYTES = 50 * 1024 * 1024;
export const OVERLAY_MIN_CLIP = 0.1;
export const OVERLAY_MAX_KEYFRAMES = 16;
/** Toleransi dua keyframe dianggap berada di waktu yang sama (detik). */
export const OVERLAY_KEYFRAME_EPS = 0.02;

const FADE_KEYFRAME_PREFIX = 'fade';
let keyframeSequence = 0;

function nextKeyframeId(prefix = 'kf'): string {
  keyframeSequence += 1;
  return `${prefix}-${Date.now().toString(36)}-${keyframeSequence.toString(36)}`;
}

function isFadeKeyframe(keyframe: VolumeKeyframe): boolean {
  return keyframe.id.startsWith(`${FADE_KEYFRAME_PREFIX}-`);
}

function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.min(max, Math.max(min, value));
}

export function overlayClipDuration(overlay: AudioOverlay): number {
  return Math.max(0, overlay.trimEnd - overlay.trimStart);
}

/** Urutkan dan jepit keyframe agar valid untuk klip sepanjang `clipLength`. */
export function normalizeKeyframes(
  keyframes: VolumeKeyframe[] | null | undefined,
  clipLength: number,
): VolumeKeyframe[] {
  const length = Math.max(0, Number.isFinite(clipLength) ? clipLength : 0);
  return (keyframes ?? [])
    .filter((keyframe) => keyframe && Number.isFinite(keyframe.time) && Number.isFinite(keyframe.volume))
    .map((keyframe) => ({
      ...keyframe,
      time: clamp(keyframe.time, 0, length),
      volume: clamp(keyframe.volume, 0, 200),
    }))
    .sort((a, b) => a.time - b.time);
}

/** Overlay baru dari berkas yang sudah didekode; dipotong agar muat di klip. */
export function createOverlay(
  file: File,
  fileDuration: number,
  clipDuration: number,
): AudioOverlay {
  const duration = Math.max(OVERLAY_MIN_CLIP, fileDuration);
  const timeline = Math.max(OVERLAY_MIN_CLIP, clipDuration);
  const length = Math.min(duration, timeline);
  return {
    file,
    duration,
    trimStart: 0,
    trimEnd: length,
    offset: 0,
    volume: 100,
    volumeKeyframes: [],
  };
}

/** Jaga overlay tetap valid: potongan di dalam berkas, klip di dalam timeline. */
export function clampOverlay(overlay: AudioOverlay, clipDuration: number): AudioOverlay {
  const timeline = Math.max(OVERLAY_MIN_CLIP, clipDuration);
  const duration = Math.max(OVERLAY_MIN_CLIP, overlay.duration);
  const trimStart = clamp(overlay.trimStart, 0, duration - OVERLAY_MIN_CLIP);
  let trimEnd = clamp(overlay.trimEnd, trimStart + OVERLAY_MIN_CLIP, duration);

  if (trimEnd - trimStart > timeline) {
    trimEnd = trimStart + timeline;
    if (trimEnd > duration) {
      trimEnd = duration;
    }
  }

  const length = trimEnd - trimStart;
  const offset = clamp(overlay.offset, 0, Math.max(0, timeline - length));
  return {
    ...overlay,
    duration,
    trimStart,
    trimEnd,
    offset,
    volume: clamp(overlay.volume, 0, 200),
    volumeKeyframes: normalizeKeyframes(overlay.volumeKeyframes, length),
  };
}

/**
 * Saat ujung kanan klip bergeser, keyframe yang menempel di ujung ikut pindah
 * supaya fade out tetap berada di akhir audio.
 */
function reanchorEndKeyframes(
  keyframes: VolumeKeyframe[] | null | undefined,
  oldLength: number,
  newLength: number,
): VolumeKeyframe[] {
  return (keyframes ?? []).map((keyframe) =>
    Math.abs(keyframe.time - oldLength) <= OVERLAY_KEYFRAME_EPS
      ? { ...keyframe, time: newLength }
      : keyframe,
  );
}

/** Geser ujung kiri klip audio; ujung kanan di timeline tetap di tempat. */
export function resizeOverlayLeft(
  overlay: AudioOverlay,
  delta: number,
  clipDuration: number,
): AudioOverlay {
  const length = overlayClipDuration(overlay);
  const minDelta = -Math.min(overlay.trimStart, overlay.offset);
  const maxDelta = length - OVERLAY_MIN_CLIP;
  const shift = clamp(delta, minDelta, Math.max(minDelta, maxDelta));
  const trimStart = overlay.trimStart + shift;
  const newLength = Math.max(OVERLAY_MIN_CLIP, overlay.trimEnd - trimStart);
  return clampOverlay(
    {
      ...overlay,
      trimStart,
      trimEnd: overlay.trimEnd,
      offset: overlay.offset + shift,
      volumeKeyframes: reanchorEndKeyframes(overlay.volumeKeyframes, length, newLength),
    },
    clipDuration,
  );
}

/** Geser ujung kanan klip audio (potong ekor), dibatasi durasi berkas & timeline. */
export function resizeOverlayRight(
  overlay: AudioOverlay,
  delta: number,
  clipDuration: number,
): AudioOverlay {
  const length = overlayClipDuration(overlay);
  const timeline = Math.max(OVERLAY_MIN_CLIP, clipDuration);
  const minDelta = -(length - OVERLAY_MIN_CLIP);
  const maxDelta = Math.min(
    overlay.duration - overlay.trimEnd,
    timeline - overlay.offset - length,
  );
  const shift = clamp(delta, minDelta, Math.max(minDelta, maxDelta));
  const trimEnd = overlay.trimEnd + shift;
  const newLength = Math.max(OVERLAY_MIN_CLIP, trimEnd - overlay.trimStart);
  return clampOverlay(
    {
      ...overlay,
      trimEnd,
      volumeKeyframes: reanchorEndKeyframes(overlay.volumeKeyframes, length, newLength),
    },
    clipDuration,
  );
}

/**
 * Kurva volume klip audio: `percentAt` menghasilkan persen keyframe (0–200,
 * 100 bila tanpa keyframe) dan `at` sudah dikalikan volume utama klip.
 * Interpolasi linear antar-keyframe; sebelum titik pertama dan sesudah titik
 * terakhir nilainya tetap.
 */
export type OverlayEnvelope = {
  base: number;
  keyframes: VolumeKeyframe[];
  percentAt: (clipPosition: number) => number;
  at: (clipPosition: number) => number;
};

export function overlayEnvelope(overlay: AudioOverlay): OverlayEnvelope {
  const base = clamp(overlay.volume / 100, 0, 2);
  const length = overlayClipDuration(overlay);
  const keyframes = normalizeKeyframes(overlay.volumeKeyframes, length);
  const times = keyframes.map((keyframe) => keyframe.time);
  const percents = keyframes.map((keyframe) => clamp(keyframe.volume, 0, 200));

  const percentAt = (clipPosition: number): number => {
    if (percents.length === 0) return 100;
    if (!Number.isFinite(clipPosition) || clipPosition <= times[0]) return percents[0];
    const last = percents.length - 1;
    if (clipPosition >= times[last]) return percents[last];
    let low = 0;
    let high = last;
    while (high - low > 1) {
      const mid = (low + high) >> 1;
      if (times[mid] <= clipPosition) low = mid;
      else high = mid;
    }
    const span = times[high] - times[low];
    if (span <= 0) return percents[high];
    const ratio = (clipPosition - times[low]) / span;
    return percents[low] + (percents[high] - percents[low]) * ratio;
  };

  return {
    base,
    keyframes,
    percentAt,
    at: (clipPosition: number) => base * (percentAt(clipPosition) / 100),
  };
}

/** Gain akhir (volume klip × keyframe) pada posisi klip dalam detik. */
export function overlayGainAt(overlay: AudioOverlay, clipPosition: number): number {
  return overlayEnvelope(overlay).at(clipPosition);
}

/** Tambah keyframe; bila sudah ada keyframe di waktu yang sama, ubah volumenya. */
export function addVolumeKeyframe(
  overlay: AudioOverlay,
  time: number,
  volume: number,
  clipDuration: number,
): AudioOverlay {
  const length = overlayClipDuration(overlay);
  const keyframes = normalizeKeyframes(overlay.volumeKeyframes, length);
  const at = clamp(time, 0, length);
  const level = clamp(volume, 0, 200);
  const existing = keyframes.find(
    (keyframe) => Math.abs(keyframe.time - at) <= OVERLAY_KEYFRAME_EPS,
  );
  if (existing) {
    return clampOverlay(
      {
        ...overlay,
        volumeKeyframes: keyframes.map((keyframe) =>
          keyframe.id === existing.id ? { ...keyframe, volume: level } : keyframe,
        ),
      },
      clipDuration,
    );
  }
  if (keyframes.length >= OVERLAY_MAX_KEYFRAMES) {
    return clampOverlay(overlay, clipDuration);
  }
  return clampOverlay(
    {
      ...overlay,
      volumeKeyframes: [...keyframes, { id: nextKeyframeId(), time: at, volume: level }],
    },
    clipDuration,
  );
}

/** Ubah waktu dan/atau volume satu keyframe. */
export function updateVolumeKeyframe(
  overlay: AudioOverlay,
  id: string,
  patch: Partial<Pick<VolumeKeyframe, 'time' | 'volume'>>,
  clipDuration: number,
): AudioOverlay {
  const length = overlayClipDuration(overlay);
  const keyframes = normalizeKeyframes(overlay.volumeKeyframes, length).map((keyframe) =>
    keyframe.id === id
      ? {
          ...keyframe,
          time: clamp(patch.time ?? keyframe.time, 0, length),
          volume: clamp(patch.volume ?? keyframe.volume, 0, 200),
        }
      : keyframe,
  );
  return clampOverlay({ ...overlay, volumeKeyframes: keyframes }, clipDuration);
}

/** Hapus satu keyframe. */
export function removeVolumeKeyframe(
  overlay: AudioOverlay,
  id: string,
  clipDuration: number,
): AudioOverlay {
  const keyframes = normalizeKeyframes(
    overlay.volumeKeyframes,
    overlayClipDuration(overlay),
  ).filter((keyframe) => keyframe.id !== id);
  return clampOverlay({ ...overlay, volumeKeyframes: keyframes }, clipDuration);
}

/**
 * Atur fade out di akhir klip audio lewat keyframe: 100% di awal fade dan 0%
 * di ujung klip. Nilai 0 menghapus fade out (keyframe di ujung klip dibuang).
 */
export function setOverlayFadeOut(
  overlay: AudioOverlay,
  seconds: number,
  clipDuration: number,
): AudioOverlay {
  const length = overlayClipDuration(overlay);
  const existing = normalizeKeyframes(overlay.volumeKeyframes, length);
  if (!(seconds > OVERLAY_KEYFRAME_EPS)) {
    const kept = existing.filter(
      (keyframe) =>
        !isFadeKeyframe(keyframe) &&
        !(Math.abs(keyframe.time - length) <= OVERLAY_KEYFRAME_EPS && keyframe.volume <= 0.5),
    );
    return clampOverlay({ ...overlay, volumeKeyframes: kept }, clipDuration);
  }
  const fade = clamp(seconds, 0, length);
  const start = Math.max(0, length - fade);
  const kept = existing.filter(
    (keyframe) => !isFadeKeyframe(keyframe) && keyframe.time < start - OVERLAY_KEYFRAME_EPS,
  );
  const keyframes: VolumeKeyframe[] = [
    ...kept,
    { id: nextKeyframeId(FADE_KEYFRAME_PREFIX), time: start, volume: 100 },
    { id: nextKeyframeId(FADE_KEYFRAME_PREFIX), time: length, volume: 0 },
  ];
  return clampOverlay({ ...overlay, volumeKeyframes: keyframes }, clipDuration);
}

/**
 * Panjang fade out yang saat ini terbaca dari keyframe: dibaca bila keyframe
 * terakhir berada di ujung klip dengan volume 0%.
 */
export function overlayFadeOutLength(overlay: AudioOverlay): number {
  const length = overlayClipDuration(overlay);
  const keyframes = normalizeKeyframes(overlay.volumeKeyframes, length);
  if (keyframes.length < 2) return 0;
  const last = keyframes[keyframes.length - 1];
  if (Math.abs(last.time - length) > 0.05 || last.volume > 0.5) return 0;
  const previous = keyframes[keyframes.length - 2];
  if (previous.volume <= 0.5) return 0;
  return clamp(length - previous.time, 0, length);
}

export type TimelineAudioTrack = {
  sampleRate: number;
  channels: number;
  frames: number;
  /** PCM planar per kanal, sudah dicampur, diberi gain, dan di-clamp. */
  data: Float32Array<ArrayBuffer>[];
};

export type TimelineAudioOptions = {
  /** `null` bila audio asli video tidak disertakan. */
  videoFile: File | null;
  /** Posisi awal trim di dalam video (detik). */
  videoStart: number;
  /** Durasi timeline = durasi klip video (detik). */
  videoDuration: number;
  videoAudio?: Partial<AudioSettings> | null;
  overlay?: AudioOverlay | null;
  onWarning?: (message: string) => void;
};

/**
 * Siapkan satu trek PCM stereo untuk ekspor: potongan audio asli video
 * (volume + fade) dicampur dengan audio tambahan pada posisinya.
 * Mengembalikan `null` bila tidak ada audio yang bisa dipakai.
 */
export async function prepareTimelineAudio(
  options: TimelineAudioOptions,
): Promise<TimelineAudioTrack | null> {
  const duration = Math.max(0.05, options.videoDuration);
  const settings = normalizeAudio(options.videoAudio);
  const overlay =
    options.overlay && overlayClipDuration(options.overlay) > 0 ? options.overlay : null;

  let videoBuffer: AudioBuffer | null = null;
  if (options.videoFile) {
    try {
      videoBuffer = await decodeAudioFile(options.videoFile);
    } catch {
      options.onWarning?.('Audio asli video tidak bisa dibaca.');
      videoBuffer = null;
    }
  }

  let overlayBuffer: AudioBuffer | null = null;
  if (overlay) {
    try {
      overlayBuffer = await decodeAudioFile(overlay.file);
    } catch {
      options.onWarning?.('Audio tambahan tidak bisa dibaca.');
      overlayBuffer = null;
    }
  }

  if (!videoBuffer && !overlayBuffer) return null;

  const sampleRate = videoBuffer?.sampleRate ?? overlayBuffer?.sampleRate ?? 48_000;
  const frames = Math.max(1, Math.round(duration * sampleRate));
  const channels = 2;
  const data: Float32Array<ArrayBuffer>[] = [new Float32Array(frames), new Float32Array(frames)];

  if (videoBuffer) {
    const startSample = Math.floor(Math.max(0, options.videoStart) * sampleRate);
    const sourceChannels = Math.min(2, videoBuffer.numberOfChannels);
    const sources: Float32Array[] = [];
    for (let ch = 0; ch < channels; ch++) {
      sources.push(videoBuffer.getChannelData(Math.min(ch, sourceChannels - 1)));
    }
    const available = Math.max(0, Math.min(frames, videoBuffer.length - startSample));
    for (let i = 0; i < available; i++) {
      const gain = audioGainAt(i / sampleRate, duration, settings);
      for (let ch = 0; ch < channels; ch++) {
        data[ch][i] += sources[ch][startSample + i] * gain;
      }
    }
  }

  if (overlay && overlayBuffer) {
    const clipLength = Math.min(overlayClipDuration(overlay), duration);
    const startAt = clamp(overlay.offset, 0, Math.max(0, duration - clipLength));
    const gainAt = overlayEnvelope(overlay).at;
    const sourceRate = overlayBuffer.sampleRate;
    const sourceChannels = Math.min(2, overlayBuffer.numberOfChannels);
    const sources: Float32Array[] = [];
    for (let ch = 0; ch < channels; ch++) {
      sources.push(overlayBuffer.getChannelData(Math.min(ch, sourceChannels - 1)));
    }
    const from = Math.round(overlay.trimStart * sourceRate);
    const firstFrame = Math.round(startAt * sampleRate);
    const lastFrame = Math.min(frames, firstFrame + Math.round(clipLength * sampleRate));
    for (let i = firstFrame; i < lastFrame; i++) {
      const clipTime = (i - firstFrame) / sampleRate;
      const gain = gainAt(clipTime);
      const position = from + clipTime * sourceRate;
      const index = Math.floor(position);
      if (index >= overlayBuffer.length) break;
      const next = Math.min(overlayBuffer.length - 1, index + 1);
      const fraction = position - index;
      for (let ch = 0; ch < channels; ch++) {
        const source = sources[ch];
        const sample = source[index] + (source[next] - source[index]) * fraction;
        data[ch][i] += sample * gain;
      }
    }
  }

  for (const channel of data) {
    for (let i = 0; i < frames; i++) {
      const value = channel[i];
      channel[i] = value > 1 ? 1 : value < -1 ? -1 : value;
    }
  }

  return { sampleRate, channels, frames, data };
}
