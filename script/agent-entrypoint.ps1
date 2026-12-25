#!/usr/bin/env pwsh
# Registers the Windows `agent-router` command: a managed `agent-router.cmd` shim in BinDir
# (default ~/.local/bin) that forwards to script/agent.cmd. Windows counterpart
# of the POSIX ~/.local/bin/agent-router link made by script/link.
#
#   agent-entrypoint.ps1 check [-BinDir <dir>]    verify the shim and that `agent-router` resolves to it
#   agent-entrypoint.ps1 install [-BinDir <dir>]  create the shim (idempotent), then verify
#   agent-entrypoint.ps1 remove [-BinDir <dir>]   remove the shim only if it is ours
#
# Safety: never overwrites or removes a file it does not own (no .grok\bin\agent.exe
# touching) and never edits PATH. If another `agent-router` shadows the shim the
# result is a FAIL (exit 1) with the shadowing path, never a silent success.
param(
  [Parameter(Position = 0)][ValidateSet('check', 'install', 'remove')][string]$Action = 'check',
  [string]$BinDir = (Join-Path $HOME '.local\bin')
)
$ErrorActionPreference = 'Stop'

$marker = 'rem managed-by: agent-entrypoint'
$target = Join-Path $PSScriptRoot 'agent.cmd'
$shim = Join-Path $BinDir 'agent-router.cmd'
$legacy = Join-Path $BinDir 'agent.cmd'
$content = "@echo off`r`n$marker $target`r`n`"$target`" %*`r`n"

function Test-SamePath([string]$a, [string]$b) {
  [string]::Equals([IO.Path]::GetFullPath($a), [IO.Path]::GetFullPath($b), [StringComparison]::OrdinalIgnoreCase)
}

function Get-ShimState([string]$Path = $shim) {
  $item = Get-Item -LiteralPath $Path -Force -ErrorAction SilentlyContinue
  if (-not $item) { return 'missing' }
  if ($item.PSIsContainer -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) { return 'foreign' }
  if ([IO.File]::ReadAllText($Path) -ceq $content) { return 'ours' }
  return 'foreign'
}

# Returns $null when `agent-router` resolves to the shim in both PowerShell and cmd.exe.
function Get-Shadow {
  $ps = Get-Command agent-router -All -ErrorAction SilentlyContinue | Select-Object -First 1
  if (-not $ps) { return "PowerShell cannot resolve 'agent-router' (is $BinDir on PATH?)" }
  $psPath = if ($ps.CommandType -eq 'Application') { $ps.Source } else { "$($ps.CommandType) '$($ps.Name)'" }
  if ($ps.CommandType -ne 'Application' -or -not (Test-SamePath $psPath $shim)) {
    return "PowerShell resolves 'agent-router' to $psPath, not $shim"
  }
  $first = (& where.exe agent-router 2>$null | Select-Object -First 1)
  if (-not $first) { return "where.exe cannot resolve 'agent-router'" }
  if (-not (Test-SamePath $first $shim)) { return "cmd.exe resolves 'agent-router' to $first, not $shim" }
  return $null
}

switch ($Action) {
  'remove' {
    switch (Get-ShimState) {
      'ours' { Remove-Item -LiteralPath $shim; Write-Output "removed $shim"; exit 0 }
      'missing' { Write-Output "nothing to remove: $shim"; exit 0 }
      default { [Console]::Error.WriteLine("refusing to remove unmanaged $shim"); exit 1 }
    }
  }
  'install' {
    switch (Get-ShimState) {
      'foreign' { [Console]::Error.WriteLine("refusing to overwrite unmanaged $shim"); exit 1 }
      'missing' {
        New-Item -ItemType Directory -Force -Path $BinDir | Out-Null
        $bytes = [Text.UTF8Encoding]::new($false).GetBytes($content)
        $stream = [IO.File]::Open($shim, [IO.FileMode]::CreateNew, [IO.FileAccess]::Write)
        try { $stream.Write($bytes, 0, $bytes.Length) }
        finally { $stream.Dispose() }
        Write-Output "created $shim"
      }
      'ours' {
        Write-Output "already installed: $shim"
      }
    }
  }
}

# install (after writing) and check both end with the resolution proof.
if ((Get-ShimState) -ne 'ours') {
  [Console]::Error.WriteLine("FAIL: $shim is $(Get-ShimState)")
  exit 1
}
$shadow = Get-Shadow
if ($shadow) {
  [Console]::Error.WriteLine("FAIL: agent-router entry point is shadowed: $shadow")
  [Console]::Error.WriteLine("Put $BinDir before the shadowing directory on PATH (this script never edits PATH).")
  exit 1
}
# Only retire the exact old shim produced by the prior register script.
# Never touch a vendor binary, symlink, directory, or modified command.
if ((Get-ShimState $legacy) -eq 'ours') {
  if ($Action -eq 'check') {
    [Console]::Error.WriteLine("FAIL: retired dotfiles shim still installed: $legacy")
    exit 1
  }
  Remove-Item -LiteralPath $legacy
  Write-Output "retired $legacy"
}
Write-Output "OK: 'agent-router' resolves to $shim in PowerShell and cmd.exe"
exit 0
