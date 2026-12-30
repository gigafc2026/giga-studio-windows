# Membuat shortcut "Giga Studio Dev" di Desktop yang menjalankan
# `npm run electron:dev` dari folder proyek ini.
#
# Pakai dari PowerShell di folder proyek:
#   powershell -ExecutionPolicy Bypass -File scripts\create-dev-shortcut.ps1
$ErrorActionPreference = 'Stop'

$root = Split-Path -Parent $PSScriptRoot
$target = Join-Path $root 'dev.bat'
if (-not (Test-Path $target)) {
  throw "dev.bat tidak ditemukan di $root"
}

$desktop = [Environment]::GetFolderPath('Desktop')
$linkPath = Join-Path $desktop 'Giga Studio Dev.lnk'
$shell = New-Object -ComObject WScript.Shell
$shortcut = $shell.CreateShortcut($linkPath)
$shortcut.TargetPath = $target
$shortcut.WorkingDirectory = $root
$shortcut.Description = 'Jalankan Giga Studio dari folder proyek (npm run electron:dev)'
$shortcut.WindowStyle = 1

$electron = Join-Path $root 'node_modules\electron\dist\electron.exe'
if (Test-Path $electron) {
  $shortcut.IconLocation = "$electron,0"
}

$shortcut.Save()
Write-Host "Shortcut dibuat: $linkPath"
Write-Host "Target: $target"
Write-Host "Folder kerja: $root"
