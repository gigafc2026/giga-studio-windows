# Giga Studio — Windows

Versi Windows dari [Giga Studio](https://github.com/gigafc2026/giga-studio-android): editor foto,
video, dan audio dengan AI yang seluruhnya berjalan di perangkat. Renderer-nya adalah aplikasi
React yang sama, dibungkus [Electron](https://www.electronjs.org) — semua fitur ikut, tidak ada
yang hilang.

Renderer tidak diduplikasi di repo ini. `npm run sync` menyalin `src/`, `public/`, dan
`index.html` dari checkout `giga-studio-android`, lalu menimpa berkas khusus Windows
(`overrides/save.ts`, `overrides/electron.d.ts`). Satu sumber kebenaran untuk kedua platform.

## Perbedaan dengan versi Android

- **Ekspor lewat dialog "Simpan sebagai" native** — bukan unduhan browser atau share sheet.
- **Renderer disajikan dari skema `app://`** dengan header COOP/COEP, sehingga halaman
  cross-origin isolated dan ONNX Runtime memakai SharedArrayBuffer + WASM multi-thread
  (AI lebih cepat daripada Android yang terpaksa single-thread).
- **Menu native**: Buka gambar/video/audio, Urungkan/Ulangi, zoom, layar penuh, Tentang.
- **Jendela mengingat ukuran & posisi**, minimum 1100 × 720.
- **Installer NSIS** dengan shortcut Start Menu/Desktop dan asosiasi berkas media.

## Fitur

**Gambar** — hapus latar AI (IS-Net fp16/quint8, WebGPU + fallback CPU), latar transparan/warna/
8 gradien/gambar sendiri/blur sinematik, auto percantik + 7 preset, 7 slider penyesuaian,
artifact removal (kekuatan, ukuran bercak, deteksi tepi Sobel, sorot masker, kuas manual
Sapu/Hapus), teks & watermark (9 posisi), rotasi/flip/rasio, undo/redo, bandingkan,
ekspor PNG/JPG/WebP 100/75/50%.

**Video** — trim, rasio bingkai, ganti latar AI per frame (Cepat/Detail) dengan estimasi waktu,
volume 0–200% + fade in/out, audio asli on/off, 480p/720p/1080p/Asli, 15/24/30 fps, MP4 H.264
via WebCodecs + mp4-muxer dengan fallback WebM, progress + pembatalan, Spasi dan ← → untuk
navigasi frame.

**Audio** — MP3/WAV lokal, gelombang + playhead + klik-seek, volume 0–200%, fade in/out dengan
pratinjau langsung, ekspor WAV 16-bit lossless.

Batas berkas: gambar 60 MB, video 500 MB, audio 50 MB.

## Menjalankan

```bash
git clone https://github.com/gigafc2026/giga-studio-android ../giga-studio-android
npm install
npm run electron:dev     # sync + Vite + Electron (hot reload)
npm run electron:start   # sync + build produksi + jalankan Electron
```

`GIGA_SOURCE=/path/ke/giga-studio-android npm run sync` bila checkout ada di lokasi lain.

## Build installer

```bash
npm run dist        # installer NSIS di release/
npm run dist:dir    # folder unpacked
```

Hasil: `release/giga-studio-1.3.0-setup.exe`. Jalankan di Windows (atau runner Windows CI);
`electron-builder --win` di Linux/macOS memerlukan Wine untuk tahap NSIS.

## Struktur

```
electron/main.ts           window, menu, app:// protocol, IPC simpan berkas
electron/preload.cjs       contextBridge: saveFile, revealFile, readFile, appInfo
overrides/save.ts          ekspor: dialog native (Electron) → share sheet (Android) → unduhan
overrides/electron.d.ts    tipe window.giga
scripts/sync-renderer.mjs  salin renderer dari giga-studio-android
src/                       hasil sync (tidak di-commit)
electron-builder.yml       konfigurasi installer NSIS
```

## Catatan

- Model AI diunduh sekali ke cache aplikasi (butuh internet sekali), setelah itu offline.
- Tidak ada unggahan berkas, akun, atau telemetri.
- Verifikasi: `npm run typecheck` dan `npm run build` lolos untuk renderer + main process.
  Installer dan GUI belum dijalankan di mesin Windows sungguhan.
