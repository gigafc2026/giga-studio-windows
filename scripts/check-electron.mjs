/**
 * Pemeriksaan awal sebelum menjalankan Electron.
 *
 * Paket `electron` di node_modules hanya berisi pembungkus kecil sampai
 * postinstall-nya berhasil mengunduh biner (~100 MB). Kalau unduhan itu
 * terlewat — `npm install --ignore-scripts`, proxy/antivirus yang memblokir
 * github.com, atau node_modules yang disalin dari mesin lain — Electron gagal
 * dengan "Electron failed to install correctly" tanpa menjelaskan sebabnya.
 * Skrip ini memeriksa lebih dulu dan memberi langkah perbaikannya.
 */
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

let binary = null;
try {
  binary = require('electron');
} catch {
  // Pembungkusnya sendiri yang gagal: biner belum ada.
}

if (typeof binary === 'string' && existsSync(binary)) process.exit(0);

console.error(
  [
    '',
    'Biner Electron belum terpasang.',
    'Paket "electron" ada di node_modules, tetapi berkas electron.exe tidak ada',
    'karena skrip unduhannya tidak pernah berhasil dijalankan.',
    '',
    'Perbaiki dengan salah satu langkah berikut (dari folder giga-studio-windows):',
    '',
    '  1. Unduh binernya sekarang:',
    '       node node_modules/electron/install.js',
    '',
    '  2. Kalau cara 1 gagal, pasang ulang paketnya:',
    '       npm rebuild electron',
    '     atau',
    '       rmdir /s /q node_modules\\electron && npm install electron@33.2.0',
    '',
    'Kalau unduhan diblokir jaringan:',
    '  - Di balik proxy: set ELECTRON_GET_USE_PROXY=1 dan HTTPS_PROXY=http://host:port',
    '  - Alternatif mirror: set ELECTRON_MIRROR=https://npmmirror.com/mirrors/electron/',
    '  - Pastikan ELECTRON_SKIP_BINARY_DOWNLOAD tidak diset di environment',
    '',
  ].join('\n'),
);
process.exit(1);
