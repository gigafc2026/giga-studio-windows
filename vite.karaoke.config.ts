import { defineConfig } from 'vite';

/**
 * Build terpisah untuk jendela "Karaoke Maker".
 *
 * Halaman ini sengaja tidak ikut renderer utama: `src/` disalin ulang oleh
 * `npm run sync` dari repo Android, sedangkan fitur khusus Windows harus tetap
 * ada setelah sync. Hasil build-nya (karaoke-dist/) disajikan lewat `app://`
 * dan dipaketkan installer.
 */
export default defineConfig({
  root: 'karaoke',
  // Sama seperti renderer utama: halaman dilayani dari `app://karaoke/`, jadi
  // URL aset harus relatif, bukan absolut ke akar skema.
  base: './',
  build: {
    target: 'es2022',
    outDir: '../karaoke-dist',
    emptyOutDir: true,
  },
  server: {
    port: 5174,
    host: '127.0.0.1',
  },
});
