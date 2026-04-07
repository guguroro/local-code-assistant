# install.ps1 — Install the Code Assistant VS Code extension
# Run this script once. After it completes, restart (Reload Window) VS Code.

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$extName = "local.local-code-assistant-1.0.0"
$srcDir  = Split-Path -Parent $MyInvocation.MyCommand.Definition

# Cursor uses ~/.cursor/extensions; fall back to VS Code's ~/.vscode/extensions
$cursorDir = Join-Path $env:USERPROFILE ".cursor\extensions\$extName"
$vscodeDir = Join-Path $env:USERPROFILE ".vscode\extensions\$extName"
$extDir = if (Test-Path (Join-Path $env:USERPROFILE ".cursor\extensions")) { $cursorDir } else { $vscodeDir }

Write-Host ""
Write-Host "=== Code Assistant VS Code Extension Installer ===" -ForegroundColor Cyan
Write-Host ""
Write-Host "Source : $srcDir"
Write-Host "Target : $extDir"
Write-Host ""

# ── Create or refresh the extension directory ─────────────────────────────────
if (Test-Path $extDir) {
    Write-Host "Removing old version..." -ForegroundColor Yellow
    Remove-Item -Recurse -Force $extDir
}

New-Item -ItemType Directory -Force -Path $extDir | Out-Null

# Copy extension files
$filesToCopy = @("package.json", "extension.js")
foreach ($f in $filesToCopy) {
    $src = Join-Path $srcDir $f
    if (Test-Path $src) {
        Copy-Item $src -Destination $extDir
        Write-Host "  Copied $f" -ForegroundColor Green
    }
}

# Copy optional icon if it exists
$iconSrc = Join-Path $srcDir "icon.png"
if (Test-Path $iconSrc) {
    Copy-Item $iconSrc -Destination $extDir
    Write-Host "  Copied icon.png" -ForegroundColor Green
} else {
    Write-Host "  (No icon.png found — that's fine)" -ForegroundColor Gray
}

# ── Verify the extension project path in settings ─────────────────────────────
$projectRoot = Split-Path -Parent $srcDir   # <project>/vscode-extension/../ = <project>
$settingsPath = Join-Path $env:APPDATA "Code\User\settings.json"

if (Test-Path $settingsPath) {
    $raw = Get-Content $settingsPath -Raw -ErrorAction SilentlyContinue
    if ($raw -and ($raw -notmatch 'codeAssistant\.projectPath')) {
        Write-Host ""
        Write-Host "Adding codeAssistant.projectPath to VS Code settings..." -ForegroundColor Cyan
        $escapedPath = $projectRoot -replace '\\', '\\\\'
        $insert = "  `"codeAssistant.projectPath`": `"$escapedPath`","
        # Insert after the first opening brace
        $raw = $raw -replace '(\{)', "`$1`n$insert"
        $raw | Set-Content $settingsPath -Encoding UTF8
        Write-Host "  Added path: $projectRoot" -ForegroundColor Green
    } elseif ($raw -match 'codeAssistant\.projectPath') {
        Write-Host "  codeAssistant.projectPath already set in settings.json" -ForegroundColor Gray
    }
}

Write-Host ""
Write-Host "=== Installation complete! ===" -ForegroundColor Green
Write-Host ""
Write-Host "Next steps:" -ForegroundColor Yellow
Write-Host "  1. In VS Code, press  Ctrl+Shift+P  and run:"
Write-Host "       > Developer: Reload Window"
Write-Host "  2. Press  Ctrl+Shift+A  to open the assistant"
Write-Host "  3. Or click the [robot] Assistant button in the status bar (bottom right)"
Write-Host ""
Write-Host "Keyboard shortcuts:" -ForegroundColor Cyan
Write-Host "  Ctrl+Shift+A  Open / focus the assistant terminal"
Write-Host "  Ctrl+Shift+F  Ask about the current file"
Write-Host "  Ctrl+Shift+S  Ask about selected code (right-click also works)"
Write-Host ""
