# Giga Studio — Windows

Versi Windows dari [Giga Studio](https://github.com/gigafc2026/giga-studio-android):
editor foto, video, dan audio dengan AI yang seluruhnya berjalan di perangkat.
Renderer-nya adalah aplikasi React yang sama, dibungkus [Electron](https://www.electronjs.org)
sehingga build desktop memakai ulang UI dan pipeline AI yang identik — tanpa satu fitur pun
yang hilang.

Renderer tidak diduplikasi di repo ini. `npm run sync` menyalin `src/`, `public/`, dan
`index.html` dari checkout `giga-studio-android` lalu menerapkan override khusus Windows,
sehingga kedua platform selalu memakai pipeline yang sama.

## Perbedaan dengan versi Android

Hanya lapisan platformnya:

- **Ekspor lewat dialog "Simpan sebagai" native.** Tidak ada unduhan browser atau share sheet:
  hasil ditulis ke folder yang dipilih pengguna, lalu bisa dibuka di Explorer.
- **Renderer disajikan dari skema `app://`.** Setiap respons membawa header
  `Cross-Origin-Opener-Policy` dan `Cross-Origin-Embedder-Policy`, sehingga halaman
  *cross-origin isolated* dan ONNX Runtime bisa memakai **SharedArrayBuffer + WASM multi-thread**
  (AI lebih cepat daripada versi Android yang terpaksa single-thread).
- **Menu native**: Buka gambar/video/audio, Urungkan/Ulangi, zoom, layar penuh, Tentang.
- **Jendela mengingat ukuran & posisi**, ukuran minimum 1100 × 720.
- **Installer NSIS** dengan shortcut Start Menu/Desktop dan asosiasi berkas media.

## Fitur (sama dengan versi Android)

**Mode Gambar** — hapus latar otomatis (IS-Net fp16 ±44 MB / quint8 ±22 MB, WebGPU dengan
fallback CPU), latar baru (transparan, warna, 8 gradien, gambar sendiri, blur sinematik),
auto percantik + 7 preset, slider cahaya/kontras/saturasi/kehangatan/ketajaman/kelembutan
kulit/vignette, artifact removal (kekuatan 0–100, ukuran bercak, deteksi tepi Sobel, sorot
masker, kuas manual Sapu/Hapus 0,5–8%), teks & watermark (9 posisi, 8 warna + picker),
rotasi/flip/rasio 1:1 · 4:5 · 16:9 · 9:16, undo/redo, bandingkan, ekspor PNG/JPG/WebP
100/75/50%.

**Mode Video** — trim, rasio bingkai, ganti latar AI per frame (Cepat/Detail) dengan estimasi
waktu, volume 0–200% + fade in/out, sertakan/tanpa audio asli, 480p/720p/1080p/Asli,
15/24/30/60 fps, ekspor H.264 MP4 via WebCodecs + mp4-muxer dengan fallback WebM, progress dan
pembatalan, Spasi dan ← → untuk navigasi frame. Kualitas ekspor: bitrate video 0,3 bit/piksel
(maks 60 Mbps) dan minimal sebesar bitrate berkas sumber bila resolusi keluaran sama, audio AAC
192 kbps, default **Asli** (hingga 4K) dan fps mengikuti sumber (60 fps tetap 60 fps; 30 fps hanya
cadangan), preset 480p/720p/1080p membatasi sisi pendek (video vertikal tetap 1080×1920), dan
downscale memakai interpolasi kualitas tinggi.

**Timeline multitrack (audio overlay / dubbing)** — di bawah transport ada timeline dua jalur:
klip video di jalur atas dan berkas audio **MP3/WAV** di jalur bawah. Kedua klip bisa digeser
(seret klip atau pakai slider posisi) dan dipotong (tarik ujung klip atau slider potong
awal/akhir); audio tambahan punya volume sendiri 0–200% dan **Keyframe Volume** untuk mengatur
volume sepanjang klip: klik grafik untuk menambah titik, tarik titik untuk mengubah waktu/volume,
atau pakai slider **Fade out di akhir audio** yang membentuk keyframe 100% → 0% di ujung klip.
Pratinjau memutar keduanya bersamaan,
dan hasil ekspor MP4 sudah berisi video dengan audio tercampur: audio asli (volume + fade) +
audio tambahan pada posisinya, atau **hanya** audio tambahan bila “Sertakan audio asli”
dimatikan. Klip audio dibatasi agar tidak melewati durasi klip video.

**Mode Audio** — MP3/WAV didekode lokal, gelombang dengan playhead dan klik-seek, volume
0–200%, fade in/out dengan pratinjau langsung, ekspor **MP3 CBR 320 kbps, 44,1 kHz, stereo**
atau **WAV lossless 16-bit** — format dipilih di panel ekspor.

**Karaoke Maker** — jendela terpisah (menu **Berkas → Karaoke Maker…**, `Ctrl+K`): audio
diekstrak dari MP3/WAV atau dari trek audio sebuah video (MP4/WebM/MOV), lalu di-panning keras:
kanal **kanan** berisi **audio asli utuh** (vokal + musik, tidak dipotong apa pun), kanal **kiri** berisi
**instrumen tanpa vokal**. Pemisahannya memakai model **htdemucs** (Meta, lisensi MIT) melalui ONNX
Runtime di proses utama Electron: model 166 MB diunduh sekali ke folder data aplikasi saat pemakaian
pertama, diverifikasi SHA-256, lalu berjalan sepenuhnya offline — audio tidak pernah dikirim keluar.
Model ini untuk pemakaian pribadi non-komersial.

Mode kedua, **Gabung 2 berkas**, dipakai kalau instrumen sudah tersedia sebagai berkas sendiri:
unggah **berkas utama** (audio penuh, atau video) dan **audio instrumen**, lalu tekan **Proses**.
Tidak ada ekstraksi atau pemisahan otomatis di mode ini — kanal kanan memakai audio berkas utama
apa adanya, kanal kiri memakai berkas instrumen. Hasilnya tetap **MP4** bila berkas utama video dan
**MP3** bila audio. Durasi mengikuti berkas utama: instrumen yang lebih pendek diisi senyap dan yang
lebih panjang dipotong, dengan pemberitahuan di panel Sumber.

Kalau model belum ada dan unduhannya gagal (mis. tanpa internet), aplikasi otomatis kembali ke
pemisahan cepat tanpa model: isi samping pada level penuh, ditambah bass (low-pass 110 Hz, Butterworth
orde-4) dan drum yang dipulihkan dari kanal tengah. Jalur cadangan itu punya batasan bawaan — instrumen
harmonik yang di-pan tepat di tengah tidak bisa dibedakan dari vokal, jadi tidak ikut muncul. Hasilnya dirender kembali menjadi **MP4** (video asli + audio karaoke stereo,
H.264/AAC) bila sumbernya video, atau **MP3 CBR 320 kbps, 44,1 kHz, stereo** bila sumbernya audio.
Pratinjau memutar hasil stereo sebelum diekspor; tombol per trek memutar masing-masing kanal terpisah.

Jalur model bekerja untuk berkas stereo maupun mono (model menerima campuran apa adanya). Jalur cadangan
tanpa model hanya bagus untuk rekaman stereo yang vokalnya di tengah; berkas mono kehilangan semua isi
samping sehingga instrumennya hanya berisi drum dan bass.

Model dicari di `%APPDATA%/Giga Studio/models/htdemucs_fp16weights.onnx`; set `GIGA_DEMUCS_MODEL` ke
path lain untuk memakai salinan lokal saat pengembangan. Pemisahan berjalan di worker thread terpisah,
jadi jendela tetap responsif; progres unduhan dan pemrosesan tampil di panel **Sumber**.
Perekaman MP4 mengikuti durasi video karena bingkai diambil dari pemutaran sungguhan.

Batas berkas: gambar 60 MB, video 500 MB, audio 50 MB.

## Kebutuhan

- Node.js 20+
- Windows 10/11 x64 untuk build installer
- Checkout `giga-studio-android` sebagai folder bersebelahan, atau set `GIGA_SOURCE`

## Menjalankan

```bash
git clone https://github.com/gigafc2026/giga-studio-android ../giga-studio-android
npm install
npm run electron:dev     # sync + Vite + Electron dengan hot reload
npm run electron:start   # sync + build produksi + jalankan Electron
npm run build:karaoke    # hanya jendela Karaoke Maker (karaoke-dist/)
```

`GIGA_SOURCE=/path/ke/giga-studio-android npm run sync` bila checkout berada di lokasi lain.

Di Windows, klik dua kali `dev.bat` di folder proyek untuk menjalankan `npm run electron:dev`.
Untuk membuat shortcut **Giga Studio Dev** di Desktop yang mengarah ke folder proyek ini:

```powershell
powershell -ExecutionPolicy Bypass -File scripts\create-dev-shortcut.ps1
```

Jangan memakai `npm audit fix --force` di repo ini. Audit menandai `zod` di dalam
`@imgly/background-removal`, dan "perbaikan" yang ditawarkannya adalah **menurunkan** pustaka ke
1.1.5 — versi yang tidak menerbitkan data package model AI, sehingga build berhenti dengan
"v1.1.5 tidak menyediakan data package AI di CDN". Versi yang didukung tetap 1.7.0;
`git checkout -- package.json && npm install` mengembalikannya. Repo ini belum menyimpan
`package-lock.json` (ukurannya ~240 KB), jadi pakai `npm install`, bukan `npm ci`.

## Build installer

```bash
npm run dist             # installer NSIS di release/
npm run dist:dir         # folder unpacked, tanpa installer
```

Hasil: `release/giga-studio-1.3.0-setup.exe`. Jalankan di Windows (atau runner Windows CI);
`electron-builder --win` di Linux/macOS memerlukan Wine untuk tahap NSIS.

## Struktur

```
electron/main.ts        window, menu, protokol app://, IPC simpan berkas
electron/preload.cjs    contextBridge: saveFile, revealFile, readFile, appInfo, separateKaraoke
overrides/save.ts       ekspor: dialog native (Electron) → share sheet (Android) → unduhan (web)
overrides/electron.d.ts tipe window.giga
overrides/audio-mp3.ts  encoder MP3 mode Audio (CBR 320 kbps · 44,1 kHz · stereo) + tipe format ekspor
overrides/video-overlay.ts  model audio tambahan + keyframe volume/fade out + pencampur PCM untuk ekspor video
overrides/VideoTimeline.tsx  komponen timeline dua jalur + editor Keyframe Volume (video di atas, audio di bawah)
scripts/sync-renderer.mjs  salin renderer dari giga-studio-android
scripts/patch-audio-export.mjs  tambahkan pilihan format MP3/WAV ke AudioEditor saat sync
scripts/patch-video-timeline.mjs  tambahkan timeline/overlay ke video.ts & VideoEditor.tsx saat sync
scripts/patch-video-quality.mjs   bitrate 0,3 bpp + minimal bitrate sumber, fps ikut sumber, resolusi asli, cut-out AI 1080 px saat sync
scripts/test-karaoke-separation.mjs  uji objektif pemisahan vokal/instrumen (npm run test:karaoke)
src/                    hasil sync (tidak di-commit)
karaoke/                jendela Karaoke Maker: halaman + pemisahan + ekspor MP3/MP4
vite.karaoke.config.ts  build terpisah untuk halaman karaoke (keluaran karaoke-dist/)
electron/karaoke.ts     jendela Karaoke Maker
karaoke-dist/           hasil `npm run build:karaoke` (tidak di-commit)
electron-builder.yml    konfigurasi installer NSIS
```

## Catatan

- Model AI diunduh sekali ke cache aplikasi saat pertama dipakai (butuh internet sekali);
  setelah itu seluruh pemrosesan lokal dan offline.
- Tidak ada unggahan berkas, akun, atau telemetri.
- `karaoke/` tinggal di luar `src/`, jadi fiturnya tetap ada setelah `npm run sync`,
  ikut dibangun oleh `npm run build`, dan dipaketkan installer.
- Aplikasi ini berdiri sendiri: tidak ada relay, pairing, atau pemantauan perangkat,
  dan tidak ada hubungan kendali ke aplikasi Android. `npm run sync` membuang kartu
  **Pemantauan Keluarga** (`FamilyMonitorCard`, `src/lib/family.ts`) dan seluruh
  referensinya dari salinan renderer, lalu berhenti bila masih ada sisa — jadi build
  Windows tidak pernah memuat UI pemantauan itu.
- Pengodean MP3 memakai `@breezystack/lamejs` (port LAME dalam JavaScript), dengan pengaturan
  ekspor CBR 320 kbps, 44,1 kHz, dua kanal (stereo). Itu berlaku untuk pilihan MP3 di mode
  Audio (berkas `giga-audio-*.mp3`) dan hasil audio Karaoke Maker. Pilihan WAV di mode Audio
  memakai `encodeWav` asli dari renderer bersama (`src/lib/audio.ts`), jadi tetap lossless
  16-bit pada laju sampel sumber (`giga-audio-*.wav`).
- `src/` tidak memuat perubahan ekspor ini: `npm run sync` menimpa `AudioEditor.tsx` dan
  `audio.ts` dari repo Android, lalu `scripts/patch-audio-export.mjs` menambahkan pemilih
  format MP3/WAV, memakai `src/lib/audio-mp3.ts` untuk MP3 dan `encodeWav` untuk WAV. Bila
  pola renderer berubah, sync berhenti dengan pesan jelas alih-alih diam-diam kehilangan
  pilihan format.
- Timeline video sama seperti ekspor audio: `src/` tidak menyimpan tambalannya. `npm run sync`
  menyalin `video.ts` dan `VideoEditor.tsx` dari repo Android, lalu
  `scripts/patch-video-timeline.mjs` menambahkan opsi `audioOverlay`, pencampuran trek di kedua
  jalur ekspor (WebCodecs dan MediaRecorder), serta panel `VideoTimeline`. Bila pola renderer
  berubah, sync berhenti dengan pesan jelas.
- Kualitas ekspor video ditambal oleh `scripts/patch-video-quality.mjs` setelah tambalan timeline:
  bitrate H.264/VP9 0,3 bit/piksel (maks 60 Mbps) dan minimal sebesar bitrate sumber (dikurangi
  sebanding bila resolusi keluaran lebih kecil), profil/level AVC mengikuti resolusi × fps,
  `detectVideoFps()` agar fps ekspor mengikuti fps sumber (60 fps tetap 60 fps), default
  resolusi **Asli**, `imageSmoothingQuality = 'high'`, audio AAC 192 kbps, cut-out AI hingga
  1080 px, preset membatasi sisi pendek, dan pilihan 60 fps.
- Verifikasi saat ini: `npm run typecheck` dan `npm run build` lolos untuk renderer + main
  process. Installer, GUI, dan pemutaran/ekspor timeline di Electron belum dijalankan di mesin
  Windows sungguhan, jadi uji pasang, pratinjau, dan ekspor di Windows masih perlu.
