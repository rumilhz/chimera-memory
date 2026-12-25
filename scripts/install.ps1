<#
.SYNOPSIS
  Install chimera-memory (cloud edition) into a DSH home directory.
  Idempotent: safe to run twice. Never deletes memory data.
.EXAMPLE
  powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\install.ps1
  powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\install.ps1 -DshHome D:\sandbox\.dsh -NoExtract
#>
[CmdletBinding()]
param(
  [string]$Profile = 'desktop',
  [string]$MemoryDir = '',
  [string]$DshHome = '',
  [switch]$NoExtract,
  [string]$SourceDir = ''
)
$ErrorActionPreference = 'Stop'

function Resolve-FullPath([string]$p) {
  return [System.IO.Path]::GetFullPath($p)
}
function Write-LinesUtf8NoBom([string]$path, [string[]]$lines) {
  $enc = New-Object System.Text.UTF8Encoding($false)
  [System.IO.File]::WriteAllLines($path, [string[]]$lines, $enc)
}
function Backup-File([string]$path) {
  if (Test-Path -LiteralPath $path) {
    $ts = Get-Date -Format 'yyyyMMdd-HHmmss'
    Copy-Item -LiteralPath $path -Destination ($path + '.bak-' + $ts) -Force
  }
}
function YamlSingleQuoted([string]$s) {
  return "'" + ($s -replace "'", "''") + "'"
}
function To-ForwardSlashes([string]$s) {
  return ($s -replace '\\', '/')
}
function Get-ChimeraBlockRange([string[]]$lines) {
  $idIdx = -1
  for ($i = 0; $i -lt $lines.Count; $i++) {
    if ($lines[$i] -match '^\s*-\s*id:\s*chimera-memory\s*$') { $idIdx = $i; break }
  }
  if ($idIdx -lt 0) { return $null }
  $start = $idIdx
  if ($idIdx -gt 0 -and $lines[$idIdx - 1] -match '^\s*-\s*insert:\s*$') { $start = $idIdx - 1 }
  $end = $lines.Count
  for ($i = $idIdx + 1; $i -lt $lines.Count; $i++) {
    if ($lines[$i] -match '^- ') { $end = $i; break }
  }
  return @{ Start = $start; End = $end }
}
function Test-ApiKeyPresent([string]$name, [string]$homeDir) {
  $v = [Environment]::GetEnvironmentVariable($name)
  if (-not [string]::IsNullOrEmpty($v)) { return $true }
  $cred = Join-Path $homeDir '.credentials.yaml'
  if (Test-Path -LiteralPath $cred) {
    $hits = Select-String -LiteralPath $cred -Pattern ('^\s*' + [regex]::Escape($name) + '\s*:\s*\S+') -Quiet
    return [bool]$hits
  }
  return $false
}

# ---- resolve locations ----
if ([string]::IsNullOrEmpty($DshHome)) { $DshHome = $env:DSH_HOME }
if ([string]::IsNullOrEmpty($DshHome)) {
  $userProfile = $env:USERPROFILE
  if ([string]::IsNullOrEmpty($userProfile)) { $userProfile = [Environment]::GetFolderPath('UserProfile') }
  $DshHome = Join-Path $userProfile '.dsh'
}
$DshHome = Resolve-FullPath $DshHome
$installRoot = Join-Path $DshHome 'plugins/chimera-memory'
$profileDir = Join-Path $DshHome ('profiles/' + $Profile)
if ([string]::IsNullOrEmpty($MemoryDir)) { $MemoryDir = Join-Path $DshHome 'memory' }
$MemoryDir = Resolve-FullPath $MemoryDir
$dbPath = Join-Path $MemoryDir 'index.sqlite'
$hostId = [System.Net.Dns]::GetHostName()
if ([string]::IsNullOrEmpty($SourceDir)) { $SourceDir = Split-Path $PSScriptRoot -Parent }
$SourceDir = Resolve-FullPath $SourceDir
if (-not (Test-Path -LiteralPath (Join-Path $SourceDir 'src/hook/plugin-entry.js'))) {
  throw ("SourceDir does not look like a chimera-memory package root: " + $SourceDir)
}

Write-Host ("DSH home   : " + $DshHome)
Write-Host ("Profile    : " + $Profile + " (" + $profileDir + ")")
Write-Host ("Install to : " + $installRoot)
Write-Host ("Memory dir : " + $MemoryDir)

# ---- copy package into install root (idempotent overwrite) ----
New-Item -ItemType Directory -Force -Path $installRoot | Out-Null
if ((Resolve-FullPath $SourceDir) -ne (Resolve-FullPath $installRoot)) {
  Copy-Item -Path (Join-Path $SourceDir '*') -Destination $installRoot -Recurse -Force
}
$panelDir = Join-Path $installRoot 'panel'
$entryPath = Join-Path $installRoot 'src/hook/plugin-entry.js'
New-Item -ItemType Directory -Force -Path $MemoryDir | Out-Null
New-Item -ItemType Directory -Force -Path $profileDir | Out-Null

# ---- host plugin block in profile cordis.patch.yml (backup, idempotent replace) ----
$cordisPath = Join-Path $profileDir 'cordis.patch.yml'
if (-not (Test-Path -LiteralPath $cordisPath)) { New-Item -ItemType File -Force -Path $cordisPath | Out-Null }
$entryUrl = ([System.Uri]::new($entryPath)).AbsoluteUri
$extractEnabled = 'true'
if ($NoExtract) { $extractEnabled = 'false' }
$block = @(
  '- insert:',
  '    - id: chimera-memory',
  ('      name: ' + (YamlSingleQuoted $entryUrl)),
  '      config:',
  ('        dbPath: ' + (YamlSingleQuoted (To-ForwardSlashes $dbPath))),
  ('        memoryRoot: ' + (YamlSingleQuoted (To-ForwardSlashes $MemoryDir))),
  '        judgeProvider: cloud',
  '        judgeApiKeyEnv: DEEPSEEK_API_KEY',
  '        judgeApiModel: deepseek-chat',
  '        embedProvider: glm',
  '        embedApiBase: ''https://open.bigmodel.cn/api/paas/v4''',
  '        embedApiModel: embedding-2',
  '        embedApiKeyEnv: GLM_API_KEY',
  '        embedTimeoutMs: 2500',
  '        extract:',
  ('          enabled: ' + $extractEnabled),
  '          reconcileMode: v2',
  '          maxTokens: 16384',
  '          timeoutMs: 90000',
  '          maxInputChars: 12000',
  '          maxOpsPerJob: 6',
  '        localServers: true',
  '        prewarm: true',
  ('        hostId: ' + (YamlSingleQuoted $hostId))
)
$lines = @([System.IO.File]::ReadAllLines($cordisPath, (New-Object System.Text.UTF8Encoding($false))))
$range = Get-ChimeraBlockRange $lines
Backup-File $cordisPath
$newLines = New-Object System.Collections.Generic.List[string]
if ($null -ne $range) {
  for ($i = 0; $i -lt $range.Start; $i++) { $newLines.Add($lines[$i]) }
  foreach ($l in $block) { $newLines.Add($l) }
  for ($i = $range.End; $i -lt $lines.Count; $i++) { $newLines.Add($lines[$i]) }
} else {
  for ($i = 0; $i -lt $lines.Count; $i++) { $newLines.Add($lines[$i]) }
  foreach ($l in $block) { $newLines.Add($l) }
}
Write-LinesUtf8NoBom $cordisPath $newLines.ToArray()
Write-Host ("Updated    : " + $cordisPath + " (chimera-memory block)")

# ---- panel registration in profile package.json (backup, idempotent) ----
$pkgPath = Join-Path $profileDir 'package.json'
if (-not (Test-Path -LiteralPath $pkgPath)) {
  Write-LinesUtf8NoBom $pkgPath @('{"name":"profile","private":true,"dependencies":{},"dsh":{"profile":{"bundles":[]}}}')
}
$raw = [System.IO.File]::ReadAllText($pkgPath, (New-Object System.Text.UTF8Encoding($false)))
if ([string]::IsNullOrWhiteSpace($raw)) {
  $raw = '{"name":"profile","private":true,"dependencies":{},"dsh":{"profile":{"bundles":[]}}}'
}
$j = $raw | ConvertFrom-Json
if ($null -eq $j.PSObject.Properties['dependencies'] -or $null -eq $j.dependencies) {
  $j | Add-Member -NotePropertyName dependencies -NotePropertyValue ([PSCustomObject]@{})
}
$linkSpec = 'link:' + (To-ForwardSlashes $panelDir)
if ($null -ne $j.dependencies.PSObject.Properties['@local/chimera-memory-panel']) {
  $j.dependencies.'@local/chimera-memory-panel' = $linkSpec
} else {
  $j.dependencies | Add-Member -NotePropertyName '@local/chimera-memory-panel' -NotePropertyValue $linkSpec
}
if ($null -eq $j.PSObject.Properties['dsh'] -or $null -eq $j.dsh) {
  $j | Add-Member -NotePropertyName dsh -NotePropertyValue ([PSCustomObject]@{})
}
if ($null -eq $j.dsh.PSObject.Properties['profile'] -or $null -eq $j.dsh.profile) {
  $j.dsh | Add-Member -NotePropertyName profile -NotePropertyValue ([PSCustomObject]@{})
}
$bundles = @()
if ($null -ne $j.dsh.profile.PSObject.Properties['bundles'] -and $null -ne $j.dsh.profile.bundles) {
  $bundles = @($j.dsh.profile.bundles)
}
if ($bundles -notcontains '@local/chimera-memory-panel') {
  $bundles = $bundles + '@local/chimera-memory-panel'
}
if ($null -ne $j.dsh.profile.PSObject.Properties['bundles']) {
  $j.dsh.profile.bundles = $bundles
} else {
  $j.dsh.profile | Add-Member -NotePropertyName bundles -NotePropertyValue $bundles
}
Backup-File $pkgPath
$jsonOut = $j | ConvertTo-Json -Depth 20
$enc = New-Object System.Text.UTF8Encoding($false)
[System.IO.File]::WriteAllText($pkgPath, $jsonOut, $enc)
Write-Host ("Updated    : " + $pkgPath + " (panel dependency + bundle)")

# ---- panel junction/symlink under profile node_modules ----
$localDir = Join-Path $profileDir 'node_modules/@local'
New-Item -ItemType Directory -Force -Path $localDir | Out-Null
$linkPath = Join-Path $localDir 'chimera-memory-panel'
$existing = Get-Item -LiteralPath $linkPath -Force -ErrorAction SilentlyContinue
if ($null -ne $existing) {
  $target = $existing.Target
  if ($target -is [array]) { $target = $target[0] }
  $targetNorm = ''
  if ($null -ne $target) { $targetNorm = (To-ForwardSlashes ([string]$target)).TrimEnd('/') }
  $wantNorm = (To-ForwardSlashes $panelDir).TrimEnd('/')
  if ($targetNorm -eq $wantNorm) {
    Write-Host "Link       : already correct, skipped"
  } else {
    $isReparse = [bool]($existing.Attributes -band [System.IO.FileAttributes]::ReparsePoint)
    if ($isReparse) {
      & cmd.exe /c ('rmdir "' + $linkPath + '"') | Out-Null
      New-Item -ItemType Junction -Path $linkPath -Target $panelDir | Out-Null
      Write-Host "Link       : recreated junction"
    } else {
      throw ("Panel link path exists and is not a link (remove it manually first): " + $linkPath)
    }
  }
} else {
  New-Item -ItemType Junction -Path $linkPath -Target $panelDir | Out-Null
  Write-Host "Link       : created junction"
}

# ---- API key presence check (names only, never values) ----
$missing = @()
if (-not (Test-ApiKeyPresent 'DEEPSEEK_API_KEY' $DshHome)) { $missing += 'DEEPSEEK_API_KEY' }
if (-not (Test-ApiKeyPresent 'GLM_API_KEY' $DshHome)) { $missing += 'GLM_API_KEY' }
if ($missing.Count -gt 0) {
  Write-Host ""
  Write-Host ("NOTE: default preset keys not found yet: " + ($missing -join ', ') + " (no values were read or printed).")
  Write-Host "If using the default preset, set environment variables or add them to "
  Write-Host ("  " + (Join-Path $DshHome '.credentials.yaml') + ":")
  Write-Host "  DEEPSEEK_API_KEY: <your-key>"
  Write-Host "  GLM_API_KEY: <your-key>"
  Write-Host "To use any other OpenAI-compatible LLM, HTTP Reranker, embedding API, or keyless local server (Ollama/vLLM),"
  Write-Host ("edit judgeProvider / embedProvider / *ApiBase / *ApiModel / *ApiKeyEnv in " + $cordisPath + ".")
} else {
  Write-Host "API keys   : default preset keys present (values not shown)"
}

Write-Host ""
Write-Host "Install complete. Restart DSH to load the plugin, then optionally run:"
Write-Host ("  node " + (Join-Path $installRoot 'scripts/verify.mjs') + " --offline --dsh-home " + $DshHome)
exit 0
