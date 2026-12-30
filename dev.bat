@echo off
setlocal
cd /d "%~dp0"
title Giga Studio - Dev

where npm >nul 2>nul
if errorlevel 1 (
  echo npm tidak ditemukan. Pasang Node.js 20+ lalu coba lagi.
  pause
  exit /b 1
)

if not exist "node_modules\electron\dist\electron.exe" (
  echo Biner Electron belum ada. Jalankan dulu:
  echo   npm install
  echo lalu:
  echo   npm run electron:fix
  echo Jika masih gagal, lihat langkah unduhan manual Electron di README.
)

call npm run electron:dev
if errorlevel 1 (
  echo.
  echo Giga Studio gagal dijalankan. Periksa pesan di atas.
  pause
)

endlocal
