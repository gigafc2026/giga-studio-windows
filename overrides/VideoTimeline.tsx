import {
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
} from 'react';
import { decodeAudioFile } from '../lib/audio';
import {
  OVERLAY_ACCEPT,
  OVERLAY_MAX_BYTES,
  OVERLAY_MAX_KEYFRAMES,
  OVERLAY_MIN_CLIP,
  addVolumeKeyframe,
  clampOverlay,
  createOverlay,
  normalizeKeyframes,
  overlayClipDuration,
  overlayEnvelope,
  overlayFadeOutLength,
  removeVolumeKeyframe,
  resizeOverlayLeft,
  resizeOverlayRight,
  setOverlayFadeOut,
  updateVolumeKeyframe,
  type AudioOverlay,
} from '../lib/video-overlay';
import { Badge, Button, Noted, Slider, cn } from './ui';
import { CloseIcon, FilmIcon, LayersIcon, UploadIcon, WaveIcon } from './icons';

const MIN_VIDEO_CLIP = 0.2;

type DragKind =
  | 'video-move'
  | 'video-start'
  | 'video-end'
  | 'audio-move'
  | 'audio-start'
  | 'audio-end';

export type VideoTimelineProps = {
  overlay: AudioOverlay | null;
  /** Posisi trim video di dalam sumber (detik). */
  clipStart: number;
  clipEnd: number;
  /** Durasi total video sumber (detik). */
  videoDuration: number;
  currentTime: number;
  onOverlayChange: (next: AudioOverlay | null) => void;
  onTrimChange: (patch: Partial<{ start: number; end: number }>) => void;
  onSeek: (time: number) => void;
};

function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.min(max, Math.max(min, value));
}

function clock(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return '0:00.0';
  const minutes = Math.floor(seconds / 60);
  const rest = seconds - minutes * 60;
  return `${minutes}:${rest.toFixed(1).padStart(4, '0')}`;
}

/**
 * Timeline dua jalur untuk Editor Video: klip video di jalur atas, audio
 * tambahan (MP3/WAV) di jalur bawah. Keduanya bisa digeser dan dipotong
 * langsung di timeline; slider di bawahnya untuk penyetelan presisi.
 */
export function VideoTimeline({
  overlay: rawOverlay,
  clipStart,
  clipEnd,
  videoDuration,
  currentTime,
  onOverlayChange,
  onTrimChange,
  onSeek,
}: VideoTimelineProps) {
  const inputRef = useRef<HTMLInputElement>(null);
  const lanesRef = useRef<HTMLDivElement>(null);
  const envelopeRef = useRef<HTMLDivElement>(null);
  const [dragKind, setDragKind] = useState<DragKind | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [selectedKeyframeId, setSelectedKeyframeId] = useState<string | null>(null);

  const total = Math.max(0.1, videoDuration);
  const clipDuration = Math.max(0, clipEnd - clipStart);
  const timeline = Math.max(OVERLAY_MIN_CLIP, clipDuration);
  // Klip audio tidak boleh melewati klip video setelah trim berubah.
  const overlay = rawOverlay ? clampOverlay(rawOverlay, timeline) : null;
  const overlayLength = overlay ? overlayClipDuration(overlay) : 0;

  const percent = (seconds: number) => clamp((seconds / total) * 100, 0, 100);
  const videoLeft = percent(clipStart);
  const videoWidth = Math.max(0.5, percent(clipDuration));
  const audioLeft = overlay ? percent(clipStart + overlay.offset) : 0;
  const audioWidth = overlay ? Math.max(0.5, percent(overlayLength)) : 0;

  const keyframes = overlay ? normalizeKeyframes(overlay.volumeKeyframes, overlayLength) : [];
  const selectedKeyframe = selectedKeyframeId
    ? (keyframes.find((keyframe) => keyframe.id === selectedKeyframeId) ?? null)
    : null;
  const selectedKeyframeIndex = selectedKeyframe
    ? keyframes.findIndex((keyframe) => keyframe.id === selectedKeyframe.id)
    : -1;
  const fadeOutLength = overlay ? overlayFadeOutLength(overlay) : 0;
  const fadeOutValue = Math.round(fadeOutLength * 10) / 10;
  const keyframeY = (volume: number) => 100 - (clamp(volume, 0, 200) / 200) * 100;
  const envelopePoints = (() => {
    if (!overlay || overlayLength <= 0) return '';
    const points: [number, number][] = [];
    if (keyframes.length === 0) {
      points.push([0, keyframeY(100)], [100, keyframeY(100)]);
    } else {
      points.push([0, keyframeY(keyframes[0].volume)]);
      for (const keyframe of keyframes) {
        points.push([(keyframe.time / overlayLength) * 100, keyframeY(keyframe.volume)]);
      }
      points.push([100, keyframeY(keyframes[keyframes.length - 1].volume)]);
    }
    return points.map(([x, y]) => `${x.toFixed(2)},${y.toFixed(2)}`).join(' ');
  })();

  function beginDrag(kind: DragKind, event: ReactPointerEvent<HTMLElement>) {
    event.preventDefault();
    event.stopPropagation();
    const lanes = lanesRef.current;
    if (!lanes || !videoDuration) return;
    const rect = lanes.getBoundingClientRect();
    if (!rect.width) return;
    const secondsPerPixel = total / rect.width;
    const startX = event.clientX;
    const baseTrim = { start: clipStart, end: clipEnd };
    const baseOverlay = overlay;
    setDragKind(kind);

    const onMove = (moveEvent: PointerEvent) => {
      const delta = (moveEvent.clientX - startX) * secondsPerPixel;
      if (kind === 'video-move') {
        const length = baseTrim.end - baseTrim.start;
        const start = clamp(baseTrim.start + delta, 0, Math.max(0, videoDuration - length));
        onTrimChange({ start, end: start + length });
        return;
      }
      if (kind === 'video-start') {
        const start = clamp(
          baseTrim.start + delta,
          0,
          Math.max(0, baseTrim.end - MIN_VIDEO_CLIP),
        );
        onTrimChange({ start });
        return;
      }
      if (kind === 'video-end') {
        const end = clamp(
          baseTrim.end + delta,
          Math.min(videoDuration, baseTrim.start + MIN_VIDEO_CLIP),
          videoDuration,
        );
        onTrimChange({ end });
        return;
      }
      if (!baseOverlay) return;
      const baseTimeline = Math.max(OVERLAY_MIN_CLIP, baseTrim.end - baseTrim.start);
      if (kind === 'audio-move') {
        const length = overlayClipDuration(baseOverlay);
        onOverlayChange(
          clampOverlay(
            {
              ...baseOverlay,
              offset: clamp(baseOverlay.offset + delta, 0, Math.max(0, baseTimeline - length)),
            },
            baseTimeline,
          ),
        );
      } else if (kind === 'audio-start') {
        onOverlayChange(resizeOverlayLeft(baseOverlay, delta, baseTimeline));
      } else {
        onOverlayChange(resizeOverlayRight(baseOverlay, delta, baseTimeline));
      }
    };

    const onUp = () => {
      setDragKind(null);
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
  }

  const seekFromEvent = (event: ReactMouseEvent<HTMLDivElement>) => {
    const lanes = lanesRef.current;
    if (!lanes || !videoDuration) return;
    const rect = lanes.getBoundingClientRect();
    if (!rect.width) return;
    const ratio = clamp((event.clientX - rect.left) / rect.width, 0, 1);
    onSeek(ratio * videoDuration);
  };

  async function handlePick(file: File | undefined) {
    if (!file) return;
    const looksAudio = file.type.startsWith('audio/') || /\.(mp3|wav)$/i.test(file.name);
    if (!looksAudio) {
      setError('Berkas itu bukan audio. Pilih MP3 atau WAV.');
      return;
    }
    if (file.size > OVERLAY_MAX_BYTES) {
      setError('Audio terlalu besar (maksimal 50 MB).');
      return;
    }
    if (!clipDuration) {
      setError('Tunggu video selesai dimuat, lalu coba lagi.');
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const decoded = await decodeAudioFile(file);
      if (!Number.isFinite(decoded.duration) || decoded.duration <= 0) {
        throw new Error('Durasi audio kosong.');
      }
      onOverlayChange(createOverlay(file, decoded.duration, clipDuration));
    } catch {
      setError('Audio tidak bisa dibaca. Coba MP3 atau WAV lain.');
    } finally {
      setBusy(false);
    }
  }

  function envelopePoint(event: { clientX: number; clientY: number }) {
    const element = envelopeRef.current;
    if (!overlay || overlayLength <= 0 || !element) return null;
    const rect = element.getBoundingClientRect();
    if (!rect.width || !rect.height) return null;
    const ratioX = clamp((event.clientX - rect.left) / rect.width, 0, 1);
    const ratioY = clamp((event.clientY - rect.top) / rect.height, 0, 1);
    return {
      time: Math.round(ratioX * overlayLength * 20) / 20,
      volume: Math.round((1 - ratioY) * 200),
    };
  }

  function selectAddedKeyframe(next: AudioOverlay, time: number) {
    const limit = overlayClipDuration(next);
    const added = (next.volumeKeyframes ?? []).find(
      (keyframe) => Math.abs(keyframe.time - clamp(time, 0, limit)) <= 0.021,
    );
    setSelectedKeyframeId(added ? added.id : null);
  }

  function handleAddKeyframeAtPlayhead() {
    if (!overlay) return;
    const position = clamp(currentTime - clipStart - overlay.offset, 0, overlayLength);
    const at = Math.round(position * 20) / 20;
    const volume = Math.round(overlayEnvelope(overlay).percentAt(at));
    const next = addVolumeKeyframe(overlay, at, volume, timeline);
    onOverlayChange(next);
    selectAddedKeyframe(next, at);
  }

  function handleEnvelopeClick(event: ReactMouseEvent<HTMLDivElement>) {
    if (!overlay) return;
    const point = envelopePoint(event);
    if (!point) return;
    const next = addVolumeKeyframe(overlay, point.time, point.volume, timeline);
    onOverlayChange(next);
    selectAddedKeyframe(next, point.time);
  }

  function beginKeyframeDrag(id: string, event: ReactPointerEvent<HTMLElement>) {
    event.preventDefault();
    event.stopPropagation();
    const base = overlay;
    if (!base) return;
    setSelectedKeyframeId(id);
    const onMove = (moveEvent: PointerEvent) => {
      const point = envelopePoint(moveEvent);
      if (!point) return;
      onOverlayChange(updateVolumeKeyframe(base, id, point, timeline));
    };
    const onUp = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
  }

  return (
    <div className="panel space-y-3 p-3">
      <div className="flex flex-wrap items-start gap-2">
        <span className="grid h-8 w-8 shrink-0 place-items-center rounded-lg bg-brand-500/15 text-brand-300">
          <LayersIcon className="h-4 w-4" />
        </span>
        <div className="min-w-0">
          <p className="text-[13px] font-medium text-slate-100">Timeline multitrack</p>
          <p className="text-[11px] leading-snug text-slate-500">
            Video di jalur atas, audio MP3/WAV di jalur bawah. Seret klip untuk menggeser, tarik
            ujungnya untuk memotong.
          </p>
        </div>
        <div className="ml-auto flex items-center gap-2">
          <input
            ref={inputRef}
            type="file"
            accept={OVERLAY_ACCEPT}
            className="hidden"
            onChange={(event) => {
              const picked = event.target.files?.[0];
              event.target.value = '';
              void handlePick(picked);
            }}
          />
          {overlay ? (
            <>
              <Button
                size="sm"
                variant="secondary"
                loading={busy}
                disabled={!clipDuration}
                onClick={() => inputRef.current?.click()}
                icon={<UploadIcon className="h-3.5 w-3.5" />}
              >
                Ganti audio
              </Button>
              <Button
                size="sm"
                variant="ghost"
                onClick={() => {
                  setError(null);
                  onOverlayChange(null);
                }}
                icon={<CloseIcon className="h-3.5 w-3.5" />}
              >
                Hapus
              </Button>
            </>
          ) : (
            <Button
              size="sm"
              variant="primary"
              loading={busy}
              disabled={!clipDuration}
              onClick={() => inputRef.current?.click()}
              icon={<WaveIcon className="h-3.5 w-3.5" />}
            >
              Tambah audio
            </Button>
          )}
        </div>
      </div>

      <div className="rounded-xl border border-white/8 bg-black/25 p-2">
        <div className="flex items-center justify-between px-1 pb-1 text-[10px] text-slate-500 tabular-nums">
          <span>0:00.0</span>
          <span>{clock(total / 2)}</span>
          <span>{clock(total)}</span>
        </div>

        <div ref={lanesRef} className="relative space-y-1.5">
          {/* Jalur atas: klip video */}
          <div
            className="relative h-11 overflow-hidden rounded-lg border border-white/6 bg-white/2"
            onClick={seekFromEvent}
          >
            <span className="pointer-events-none absolute top-1 left-2 z-10 flex items-center gap-1 text-[10px] font-medium text-slate-400">
              <FilmIcon className="h-3 w-3" /> Video
            </span>
            <div
              className="pointer-events-none absolute inset-y-0 left-0 bg-black/45"
              style={{ width: `${videoLeft}%` }}
            />
            <div
              className="pointer-events-none absolute inset-y-0 right-0 bg-black/45"
              style={{ left: `${percent(clipEnd)}%` }}
            />
            <div
              role="group"
              aria-label="Klip video: seret untuk menggeser, tarik ujung untuk memotong"
              onPointerDown={(event) => beginDrag('video-move', event)}
              onClick={(event) => event.stopPropagation()}
              className={cn(
                'absolute inset-y-1 flex touch-none items-center justify-between gap-1 rounded-md border border-brand-400/50 bg-brand-500/25 px-1 shadow-[0_4px_16px_-6px_rgba(124,92,255,0.8)] active:cursor-grabbing',
                dragKind === 'video-move'
                  ? 'cursor-grabbing ring-2 ring-brand-300/60'
                  : 'cursor-grab',
              )}
              style={{ left: `${videoLeft}%`, width: `${videoWidth}%` }}
            >
              <span
                role="button"
                aria-label="Potong awal klip video"
                onPointerDown={(event) => {
                  event.stopPropagation();
                  beginDrag('video-start', event);
                }}
                className="h-full w-2 shrink-0 touch-none cursor-ew-resize rounded-l bg-white/35 hover:bg-white/70"
              />
              <span className="pointer-events-none truncate text-[10.5px] font-medium text-brand-100 tabular-nums">
                {clock(clipDuration)}
              </span>
              <span
                role="button"
                aria-label="Potong akhir klip video"
                onPointerDown={(event) => {
                  event.stopPropagation();
                  beginDrag('video-end', event);
                }}
                className="h-full w-2 shrink-0 touch-none cursor-ew-resize rounded-r bg-white/35 hover:bg-white/70"
              />
            </div>
          </div>

          {/* Jalur bawah: audio tambahan */}
          <div
            className="relative h-11 overflow-hidden rounded-lg border border-white/6 bg-white/2"
            onClick={seekFromEvent}
          >
            <span className="pointer-events-none absolute top-1 left-2 z-10 flex items-center gap-1 text-[10px] font-medium text-slate-400">
              <WaveIcon className="h-3 w-3" /> Audio tambahan
            </span>
            {overlay ? (
              <div
                role="group"
                aria-label="Klip audio: seret untuk menggeser, tarik ujung untuk memotong"
                onPointerDown={(event) => beginDrag('audio-move', event)}
                onClick={(event) => event.stopPropagation()}
                className={cn(
                  'absolute inset-y-1 flex touch-none items-center justify-between gap-1 rounded-md border border-emerald-400/50 bg-emerald-400/20 px-1 shadow-[0_4px_16px_-6px_rgba(52,211,153,0.7)] active:cursor-grabbing',
                  dragKind === 'audio-move'
                    ? 'cursor-grabbing ring-2 ring-emerald-300/60'
                    : 'cursor-grab',
                )}
                style={{ left: `${audioLeft}%`, width: `${audioWidth}%` }}
              >
                <span
                  role="button"
                  aria-label="Potong awal audio"
                  onPointerDown={(event) => {
                    event.stopPropagation();
                    beginDrag('audio-start', event);
                  }}
                  className="h-full w-2 shrink-0 touch-none cursor-ew-resize rounded-l bg-emerald-200/45 hover:bg-emerald-100/80"
                />
                <span className="pointer-events-none truncate text-[10.5px] font-medium text-emerald-100 tabular-nums">
                  {overlay.file.name} · {clock(overlayLength)}
                </span>
                <span
                  role="button"
                  aria-label="Potong akhir audio"
                  onPointerDown={(event) => {
                    event.stopPropagation();
                    beginDrag('audio-end', event);
                  }}
                  className="h-full w-2 shrink-0 touch-none cursor-ew-resize rounded-r bg-emerald-200/45 hover:bg-emerald-100/80"
                />
              </div>
            ) : (
              <div className="pointer-events-none absolute inset-0 grid place-items-center text-[11px] text-slate-500">
                {clipDuration
                  ? 'Belum ada audio — klik “Tambah audio” untuk MP3/WAV'
                  : 'Memuat video…'}
              </div>
            )}
          </div>

          {/* Playhead */}
          <div
            className="pointer-events-none absolute inset-y-0 z-20 w-0.5 -translate-x-1/2 bg-white shadow-[0_0_8px_rgba(255,255,255,0.8)]"
            style={{ left: `${percent(currentTime)}%` }}
          />
        </div>
      </div>

      {overlay ? (
        <div className="space-y-3 rounded-xl border border-white/8 bg-white/3 p-3">
          <div className="flex items-center justify-between gap-2">
            <p className="flex min-w-0 items-center gap-1.5 truncate text-[11.5px] text-slate-300">
              <WaveIcon className="h-3 w-3 shrink-0 text-emerald-300" />
              <span className="truncate">{overlay.file.name}</span>
            </p>
            <Badge tone="mint">Klip {clock(overlayLength)}</Badge>
          </div>
          <Slider
            label="Geser audio (posisi)"
            min={0}
            max={Math.max(0, clipDuration - overlayLength)}
            step={0.05}
            value={Math.min(overlay.offset, Math.max(0, clipDuration - overlayLength))}
            suffix=" s"
            onChange={(value) =>
              onOverlayChange(clampOverlay({ ...overlay, offset: value }, timeline))
            }
            hint={`Mulai di ${clock(Math.min(overlay.offset, Math.max(0, clipDuration - overlayLength)))} pada klip video`}
          />
          <div className="grid gap-3 sm:grid-cols-2">
            <Slider
              label="Potong awal audio"
              min={0}
              max={Math.max(0, overlay.trimEnd - OVERLAY_MIN_CLIP)}
              step={0.05}
              value={clamp(overlay.trimStart, 0, Math.max(0, overlay.trimEnd - OVERLAY_MIN_CLIP))}
              suffix=" s"
              onChange={(value) =>
                onOverlayChange(resizeOverlayLeft(overlay, value - overlay.trimStart, timeline))
              }
            />
            <Slider
              label="Potong akhir audio"
              min={overlay.trimStart + OVERLAY_MIN_CLIP}
              max={Math.max(
                overlay.trimStart + OVERLAY_MIN_CLIP,
                Math.min(overlay.duration, overlay.trimStart + clipDuration - overlay.offset),
              )}
              step={0.05}
              value={overlay.trimEnd}
              suffix=" s"
              onChange={(value) =>
                onOverlayChange(resizeOverlayRight(overlay, value - overlay.trimEnd, timeline))
              }
            />
          </div>
          <Slider
            label="Volume audio tambahan"
            min={0}
            max={200}
            step={1}
            defaultValue={100}
            value={overlay.volume}
            suffix="%"
            onChange={(value) => onOverlayChange({ ...overlay, volume: value })}
            hint="0% hening · 100% asli · 200% (+6 dB)"
          />

          <div className="space-y-2.5 border-t border-white/8 pt-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-1.5">
                <p className="text-[12px] font-medium text-slate-200">Keyframe Volume</p>
                {keyframes.length > 0 ? (
                  <Badge tone="mint">{keyframes.length} titik</Badge>
                ) : null}
              </div>
              <div className="flex items-center gap-1.5">
                <Button
                  size="sm"
                  variant="secondary"
                  disabled={keyframes.length >= OVERLAY_MAX_KEYFRAMES}
                  onClick={handleAddKeyframeAtPlayhead}
                >
                  Tambah titik
                </Button>
                {keyframes.length > 0 ? (
                  <Button
                    size="sm"
                    variant="ghost"
                    onClick={() => {
                      onOverlayChange(clampOverlay({ ...overlay, volumeKeyframes: [] }, timeline));
                      setSelectedKeyframeId(null);
                    }}
                  >
                    Hapus semua
                  </Button>
                ) : null}
              </div>
            </div>
            <p className="text-[11px] leading-snug text-slate-500">
              Atur volume sepanjang klip dengan titik keyframe. Klik grafik untuk menambah titik,
              tarik titik untuk mengubah waktu atau volumenya. Garis turun ke 0% di ujung klip
              membentuk fade out.
            </p>

            <div
              ref={envelopeRef}
              role="application"
              aria-label="Grafik keyframe volume audio"
              onClick={handleEnvelopeClick}
              className="relative h-28 cursor-crosshair touch-none overflow-hidden rounded-lg border border-white/8 bg-slate-950/60"
            >
              <span className="pointer-events-none absolute top-1 left-1.5 text-[9px] text-slate-600 tabular-nums">
                200%
              </span>
              <span className="pointer-events-none absolute bottom-1 left-1.5 text-[9px] text-slate-600 tabular-nums">
                0%
              </span>
              <svg
                className="pointer-events-none absolute inset-0 h-full w-full"
                viewBox="0 0 100 100"
                preserveAspectRatio="none"
              >
                <line
                  x1="0"
                  y1="25"
                  x2="100"
                  y2="25"
                  stroke="rgba(148,163,184,0.16)"
                  strokeWidth="1"
                  vectorEffect="non-scaling-stroke"
                  strokeDasharray="3 3"
                />
                <line
                  x1="0"
                  y1="50"
                  x2="100"
                  y2="50"
                  stroke="rgba(148,163,184,0.24)"
                  strokeWidth="1"
                  vectorEffect="non-scaling-stroke"
                  strokeDasharray="3 3"
                />
                <line
                  x1="0"
                  y1="75"
                  x2="100"
                  y2="75"
                  stroke="rgba(148,163,184,0.16)"
                  strokeWidth="1"
                  vectorEffect="non-scaling-stroke"
                  strokeDasharray="3 3"
                />
                <polyline
                  points={envelopePoints}
                  fill="none"
                  stroke="rgb(52 211 153)"
                  strokeWidth="1.75"
                  vectorEffect="non-scaling-stroke"
                  strokeLinejoin="round"
                />
              </svg>
              {keyframes.map((keyframe, index) => (
                <button
                  key={keyframe.id}
                  type="button"
                  aria-label={`Keyframe ${index + 1}: volume ${Math.round(keyframe.volume)}% di ${clock(keyframe.time)}`}
                  title={`${Math.round(keyframe.volume)}% · ${clock(keyframe.time)}`}
                  onPointerDown={(event) => beginKeyframeDrag(keyframe.id, event)}
                  onClick={(event) => event.stopPropagation()}
                  className={cn(
                    'absolute z-10 grid h-6 w-6 -translate-x-1/2 -translate-y-1/2 touch-none place-items-center rounded-full focus-visible:outline focus-visible:outline-2 focus-visible:outline-emerald-300',
                    selectedKeyframe?.id === keyframe.id ? 'cursor-grabbing' : 'cursor-grab',
                  )}
                  style={{
                    left: `${(keyframe.time / overlayLength) * 100}%`,
                    top: `${keyframeY(keyframe.volume)}%`,
                  }}
                >
                  <span
                    className={cn(
                      'block h-3 w-3 rounded-full border-2 shadow-[0_0_8px_rgba(52,211,153,0.75)] transition-transform',
                      selectedKeyframe?.id === keyframe.id
                        ? 'scale-125 border-white bg-emerald-300'
                        : 'border-emerald-200 bg-emerald-400',
                    )}
                  />
                </button>
              ))}
            </div>

            <Slider
              label="Fade out di akhir audio"
              min={0}
              max={Math.max(0.1, overlayLength)}
              step={0.1}
              defaultValue={0}
              value={Math.min(fadeOutValue, Math.max(0.1, overlayLength))}
              suffix=" s"
              onChange={(value) => onOverlayChange(setOverlayFadeOut(overlay, value, timeline))}
              hint="Buat fade out ke 0% di ujung audio. Keyframe yang terbentuk bisa diatur ulang di grafik."
            />

            {selectedKeyframe ? (
              <div className="space-y-2.5 rounded-lg border border-emerald-400/25 bg-emerald-400/5 p-2.5">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[11px] font-medium text-emerald-200">
                    Titik {selectedKeyframeIndex + 1} dari {keyframes.length}
                  </span>
                  <Button
                    size="sm"
                    variant="ghost"
                    icon={<CloseIcon className="h-3.5 w-3.5" />}
                    onClick={() => {
                      onOverlayChange(removeVolumeKeyframe(overlay, selectedKeyframe.id, timeline));
                      setSelectedKeyframeId(null);
                    }}
                  >
                    Hapus titik
                  </Button>
                </div>
                <div className="grid gap-3 sm:grid-cols-2">
                  <Slider
                    label="Waktu keyframe"
                    min={0}
                    max={overlayLength}
                    step={0.05}
                    value={clamp(selectedKeyframe.time, 0, overlayLength)}
                    suffix=" s"
                    onChange={(value) =>
                      onOverlayChange(
                        updateVolumeKeyframe(overlay, selectedKeyframe.id, { time: value }, timeline),
                      )
                    }
                  />
                  <Slider
                    label="Volume keyframe"
                    min={0}
                    max={200}
                    step={1}
                    value={Math.round(selectedKeyframe.volume)}
                    suffix="%"
                    onChange={(value) =>
                      onOverlayChange(
                        updateVolumeKeyframe(overlay, selectedKeyframe.id, { volume: value }, timeline),
                      )
                    }
                    hint="0% hening · 100% penuh · 200% (+6 dB)"
                  />
                </div>
              </div>
            ) : (
              <p className="text-[11px] text-slate-500">
                Klik salah satu titik pada grafik untuk memilih dan mengatur waktu atau volumenya.
              </p>
            )}
          </div>
        </div>
      ) : null}

      {error ? <Noted tone="warn">{error}</Noted> : null}
      {busy ? <p className="text-[11px] text-slate-400">Membaca berkas audio…</p> : null}
    </div>
  );
}
