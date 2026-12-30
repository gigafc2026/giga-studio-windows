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
 *  - Saat ekspor, audio asli (bila disertakan) dan audio tambahan dicampur
 *    menjadi satu trek PCM stereo. Pratinjau memakai angka volume yang sama.
 *
 * Modul ini ditimpa ke `src/lib/video-overlay.ts` oleh
 * `scripts/sync-renderer.mjs`.
 */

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
};

export const OVERLAY_ACCEPT = 'audio/mpeg,audio/wav,audio/x-wav,.mp3,.wav';
export const OVERLAY_MAX_BYTES = 50 * 1024 * 1024;
export const OVERLAY_MIN_CLIP = 0.1;

function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.min(max, Math.max(min, value));
}

export function overlayClipDuration(overlay: AudioOverlay): number {
  return Math.max(0, overlay.trimEnd - overlay.trimStart);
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
  return { file, duration, trimStart: 0, trimEnd: length, offset: 0, volume: 100 };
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
  };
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
  return clampOverlay(
    {
      ...overlay,
      trimStart: overlay.trimStart + shift,
      trimEnd: overlay.trimEnd,
      offset: overlay.offset + shift,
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
  return clampOverlay({ ...overlay, trimEnd: overlay.trimEnd + shift }, clipDuration);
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
    const volume = clamp(overlay.volume / 100, 0, 2);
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
      const position = from + ((i - firstFrame) / sampleRate) * sourceRate;
      const index = Math.floor(position);
      if (index >= overlayBuffer.length) break;
      const next = Math.min(overlayBuffer.length - 1, index + 1);
      const fraction = position - index;
      for (let ch = 0; ch < channels; ch++) {
        const source = sources[ch];
        const sample = source[index] + (source[next] - source[index]) * fraction;
        data[ch][i] += sample * volume;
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
