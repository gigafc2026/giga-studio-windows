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
  OVERLAY_MIN_CLIP,
  clampOverlay,
  createOverlay,
  overlayClipDuration,
  resizeOverlayLeft,
  resizeOverlayRight,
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
  const [dragKind, setDragKind] = useState<DragKind | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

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
        </div>
      ) : null}

      {error ? <Noted tone="warn">{error}</Noted> : null}
      {busy ? <p className="text-[11px] text-slate-400">Membaca berkas audio…</p> : null}
    </div>
  );
}
