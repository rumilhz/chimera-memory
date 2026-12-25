<#
.SYNOPSIS
  Remove chimera-memory registration from a DSH profile and delete the install dir.
  Memory data (~/.dsh/memory) is kept unless -PurgeData is given AND confirmed.
.EXAMPLE
  powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\uninstall.ps1 -DshHome D:\sandbox\.dsh
#>
[CmdletBinding()]
param(
  [string]$Profile = 'desktop',
  [string]$MemoryDir = '',
  [string]$DshHome = '',
  [switch]$PurgeData
)
$ErrorActionPreference = 'Stop'

function Resolve-FullPath([string]$p) { return [System.IO.Path]::GetFullPath($p) }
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

Write-Host ("DSH home   : " + $DshHome)
Write-Host ("Profile    : " + $Profile + " (" + $profileDir + ")")

# ---- remove chimera block from cordis.patch.yml ----
$cordisPath = Join-Path $profileDir 'cordis.patch.yml'
if (Test-Path -LiteralPath $cordisPath) {
  $lines = @([System.IO.File]::ReadAllLines($cordisPath, (New-Object System.Text.UTF8Encoding($false))))
  $range = Get-ChimeraBlockRange $lines
  if ($null -ne $range) {
    Backup-File $cordisPath
    $kept = New-Object System.Collections.Generic.List[string]
    for ($i = 0; $i -lt $range.Start; $i++) { $kept.Add($lines[$i]) }
    for ($i = $range.End; $i -lt $lines.Count; $i++) { $kept.Add($lines[$i]) }
    Write-LinesUtf8NoBom $cordisPath $kept.ToArray()
    Write-Host "Removed    : chimera-memory block from cordis.patch.yml"
  } else {
    Write-Host "Cordis     : no chimera-memory block found (skipped)"
  }
} else {
  Write-Host "Cordis     : file not found (skipped)"
}

# ---- remove panel dependency + bundle from profile package.json ----
$pkgPath = Join-Path $profileDir 'package.json'
if (Test-Path -LiteralPath $pkgPath) {
  $raw = [System.IO.File]::ReadAllText($pkgPath, (New-Object System.Text.UTF8Encoding($false)))
  if (-not [string]::IsNullOrWhiteSpace($raw)) {
    $j = $raw | ConvertFrom-Json
    $changed = $false
    if ($null -ne $j.PSObject.Properties['dependencies'] -and $null -ne $j.dependencies) {
      if ($null -ne $j.dependencies.PSObject.Properties['@local/chimera-memory-panel']) {
        $j.dependencies.PSObject.Properties.Remove('@local/chimera-memory-panel')
        $changed = $true
      }
    }
    if ($null -ne $j.PSObject.Properties['dsh'] -and $null -ne $j.dsh -and $null -ne $j.dsh.PSObject.Properties['profile'] -and $null -ne $j.dsh.profile) {
      if ($null -ne $j.dsh.profile.PSObject.Properties['bundles'] -and $null -ne $j.dsh.profile.bundles) {
        $before = @($j.dsh.profile.bundles)
        $after = @($before | Where-Object { $_ -ne '@local/chimera-memory-panel' })
        if ($after.Count -ne $before.Count) {
          $j.dsh.profile.bundles = $after
          $changed = $true
        }
      }
    }
    if ($changed) {
      Backup-File $pkgPath
      $jsonOut = $j | ConvertTo-Json -Depth 20
      $enc = New-Object System.Text.UTF8Encoding($false)
      [System.IO.File]::WriteAllText($pkgPath, $jsonOut, $enc)
      Write-Host "Removed    : panel dependency/bundle from package.json"
    } else {
      Write-Host "Package    : no chimera panel entry found (skipped)"
    }
  }
} else {
  Write-Host "Package    : file not found (skipped)"
}

# ---- remove panel junction/symlink (unlink only, never recurse into target) ----
$linkPath = Join-Path $profileDir 'node_modules/@local/chimera-memory-panel'
$existing = Get-Item -LiteralPath $linkPath -Force -ErrorAction SilentlyContinue
if ($null -ne $existing) {
  $isReparse = [bool]($existing.Attributes -band [System.IO.FileAttributes]::ReparsePoint)
  if ($isReparse) {
    & cmd.exe /c ('rmdir "' + $linkPath + '"') | Out-Null
    Write-Host "Removed    : panel junction"
  } else {
    Write-Host ("WARNING: panel path exists but is not a link; left untouched: " + $linkPath)
  }
} else {
  Write-Host "Link       : not present (skipped)"
}

# ---- remove install dir (guarded to <DSH_HOME>/plugins/chimera-memory) ----
$pluginsRoot = Resolve-FullPath (Join-Path $DshHome 'plugins')
$installResolved = Resolve-FullPath $installRoot
$pluginsPrefix = $pluginsRoot.TrimEnd([char[]]@('\','/')) + [System.IO.Path]::DirectorySeparatorChar
if ($installResolved.StartsWith($pluginsPrefix, [System.StringComparison]::OrdinalIgnoreCase)) {
  if (Test-Path -LiteralPath $installResolved) {
    Remove-Item -LiteralPath $installResolved -Recurse -Force
    Write-Host ("Removed    : " + $installResolved)
  } else {
    Write-Host "Install    : already absent (skipped)"
  }
} else {
  throw ("Refusing to delete unexpected path: " + $installResolved)
}

# ---- memory data: keep by default ----
if ($PurgeData) {
  Write-Host ""
  Write-Host ("WARNING: -PurgeData given. This will permanently delete the memory dir:")
  Write-Host ("  " + $MemoryDir)
  $answer = Read-Host "Type PURGE to confirm deletion"
  if ($answer -eq 'PURGE') {
    if (Test-Path -LiteralPath $MemoryDir) {
      Remove-Item -LiteralPath $MemoryDir -Recurse -Force
      Write-Host "Purged     : memory dir deleted"
    } else {
      Write-Host "Purge      : memory dir already absent"
    }
  } else {
    Write-Host "Purge      : not confirmed, memory data kept"
  }
} else {
  Write-Host ("Memory     : kept (use -PurgeData to delete " + $MemoryDir + ")")
}

Write-Host "Uninstall complete. Restart DSH to unload the plugin."
exit 0
