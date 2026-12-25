#!/usr/bin/env pwsh
# script/link.ps1 — Windows-native adapter for the managed home/ entries.
#
#   link.ps1            plan only: report what would happen, change nothing
#   link.ps1 -Apply     create symlinks for entries whose target is absent
#   link.ps1 -Apply -Only <manifest destination>...  apply only selected entries
#
# This is NOT a port of script/link. The bash script assumes a fresh HOME and
# aborts on any conflict; a Windows machine that already has a .gitconfig,
# credentials and tool settings is the normal case, so this adapter is
# adoption-first:
#
#   * an existing file or directory is never replaced, moved or deleted
#   * a regular file with identical content is reported, not converted
#   * a file that differs, or a symlink to somewhere else, is a conflict and
#     is left alone for the user to merge
#   * no copy fallback when symlink creation is not permitted (Developer Mode
#     or an elevated shell is required); the entry is reported as an error
#
# Symlink entries are read from the git index (mode 120000), not from the
# working tree: with core.symlinks=false (the Git for Windows default without
# Developer Mode) they are checked out as plain files holding the link text.
# A link target may be a directory (agent submodule units such as .dsh) or a
# file (sibling aliases such as home/bin/antigravity -> agy), and a relative
# target is resolved from the symlink's own directory.
#
# Entries that only make sense on POSIX are skipped explicitly.
[CmdletBinding()]
param(
    [switch]$Apply,
    [string]$HomeDir = $HOME,
    [string]$RepoRoot = '',
    [string[]]$Only = @()
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

# Windows PowerShell 5.1 does not populate $PSScriptRoot while the param block
# is evaluated, so a default value that uses it fails there with
# "Split-Path: cannot bind argument to parameter 'Path' because it is an empty
# string". The repository root is resolved after the param block instead, which
# works on both Windows PowerShell 5.1 and PowerShell 7. An explicit
# -RepoRoot still wins (rebuildup/dotfiles#260).
#
# A supplied but empty -RepoRoot is rejected rather than silently replaced by
# the script's parent directory: an empty root is a caller mistake, and the
# fallback must only apply when the parameter was omitted.
if ($PSBoundParameters.ContainsKey('RepoRoot')) {
    if (-not $RepoRoot) {
        throw 'RepoRoot must not be empty'
    }
}
else {
    $RepoRoot = Split-Path -Parent $PSScriptRoot
}

if ([System.Environment]::OSVersion.Platform -ne [System.PlatformID]::Win32NT) {
    [Console]::Error.WriteLine('link.ps1 targets Windows; use script/link on POSIX hosts.')
    exit 2
}

# Relative to home/. Reason is printed so the skip is never silent.
$PosixOnly = @{
    '.local/bin/devices'            = 'POSIX launcher; on Windows use script/devices.ps1'
    '.local/bin/agent-router'       = 'POSIX shim; on Windows use agent-router.cmd'
    '.local/bin/agent'              = 'retired POSIX launcher'
    '.local/bin/place'              = 'POSIX bash launcher; on Windows run `bun ~/.dotfiles/script/placement.ts`'
    '.claude/statusline-command.sh' = 'bash status line renderer; not wired for Windows-native Claude Code'
    '.vimrc'                        = 'POSIX Vim entry point; Windows uses %LOCALAPPDATA%\Programs\Vim\_vimrc'
    '.config/nvim'                  = 'POSIX Neovim config root; Windows uses %LOCALAPPDATA%\nvim'
}

$SourceRoot = Join-Path $RepoRoot 'home'
$ManifestPath = Join-Path $SourceRoot 'manifest'
if (-not (Test-Path -LiteralPath $ManifestPath)) {
    [Console]::Error.WriteLine("missing managed target manifest: $ManifestPath")
    exit 1
}

# Git index modes are still needed to recognize committed symlink entries
# (mode 120000): with core.symlinks=false they are checked out as plain files
# holding the link text. A missing/unreadable index is a terminating error.
$indexModes = @{}
$gitOk = $false
try {
    $indexLines = @(& git -C $RepoRoot ls-files -s -- home 2>$null)
    $gitOk = ($LASTEXITCODE -eq 0)
}
catch {
    $gitOk = $false
}
if (-not $gitOk) {
    [Console]::Error.WriteLine("cannot read the git index of $RepoRoot")
    exit 1
}
foreach ($line in $indexLines) {
    $meta, $path = $line -split "`t", 2
    $indexModes[$path] = ($meta -split ' ')[0]
}

# Deployment-entry guard (dotfiles#375): ~/.dotfiles is the production
# checkout that running configuration reads directly; linked git worktrees
# are for ticket development and must not rewrite the live deployment.
# git-dir differing from git-common-dir marks a linked worktree;
# DOTFILES_DEPLOY_FROM_WORKTREE=1 is the explicit opt-in. Plan mode stays
# read-only and only prints a notice.
function Test-LinkedWorktree {
    try {
        $gd = @(& git -C $RepoRoot rev-parse --git-dir 2>$null)
        $cd = @(& git -C $RepoRoot rev-parse --git-common-dir 2>$null)
        if ($LASTEXITCODE -ne 0 -or -not $gd -or -not $cd) { return $false }
        $resolve = {
            param($p)
            if (-not [System.IO.Path]::IsPathRooted($p)) { $p = Join-Path $RepoRoot $p }
            [System.IO.Path]::GetFullPath($p)
        }
        $gdPath = & $resolve $gd[0]
        $cdPath = & $resolve $cd[0]
        return (-not $gdPath.Equals($cdPath, [System.StringComparison]::OrdinalIgnoreCase))
    }
    catch { return $false }
}

if ((Test-LinkedWorktree) -and ($env:DOTFILES_DEPLOY_FROM_WORKTREE -ne '1')) {
    if ($Apply) {
        [Console]::Error.WriteLine("refusing to deploy from a linked git worktree ($RepoRoot); run from the primary deployment clone or set DOTFILES_DEPLOY_FROM_WORKTREE=1")
        exit 1
    }
    Write-Host 'notice     linked git worktree detected; -Apply will refuse without DOTFILES_DEPLOY_FROM_WORKTREE=1'
}

# A relative path is safe only when every component is an ordinary name:
# no absolute path, no empty/`.`/`..` component that could escape the root.
function Test-SafeRelativePath {
    param([string]$Path)
    if (-not $Path -or [System.IO.Path]::IsPathRooted($Path)) { return $false }
    foreach ($comp in ($Path -split '[\\/]')) {
        if ($comp -eq '' -or $comp -eq '.' -or $comp -eq '..') { return $false }
    }
    return -not ($Path -match "[`t`n`r]")
}

# home/manifest lines: <destination under $HOME><TAB><source under home/>.
# Fail closed on any malformed line, unsafe path, duplicate destination, or
# missing source — same contract as managed_validate in
# script/lib/managed-targets.sh. The same source may serve several
# destinations, so only destinations must be unique.
$entries = [System.Collections.Generic.List[object]]::new()
$seenDests = @{}
$manifestFailed = $false
$lineNo = 0
foreach ($line in (Get-Content -LiteralPath $ManifestPath)) {
    $lineNo++
    if (-not $line -or $line.StartsWith('#')) { continue }
    $parts = $line -split "`t"
    if ($parts.Count -ne 2 -or -not $parts[0] -or -not $parts[1]) {
        [Console]::Error.WriteLine("manifest line ${lineNo}: expected <destination><TAB><source>")
        $manifestFailed = $true
        continue
    }
    $dest, $src = $parts
    if (-not (Test-SafeRelativePath $dest)) {
        [Console]::Error.WriteLine("manifest line ${lineNo}: unsafe destination '$dest'")
        $manifestFailed = $true
        continue
    }
    if (-not (Test-SafeRelativePath $src)) {
        [Console]::Error.WriteLine("manifest line ${lineNo}: unsafe source '$src'")
        $manifestFailed = $true
        continue
    }
    # The validator accepts both separator styles, but `$HomeDir` joins and
    # the duplicate check below treat `.config/git/ignore` and
    # `.config\git\ignore` as the same Windows path. Normalize to `/` before
    # either use so equivalent spellings are rejected up front.
    $dest = $dest -replace '\\', '/'
    if ($seenDests.ContainsKey($dest)) {
        [Console]::Error.WriteLine("manifest line ${lineNo}: duplicate destination '$dest'")
        $manifestFailed = $true
        continue
    }
    $seenDests[$dest] = $true
    $sourcePath = Join-Path $SourceRoot ($src -replace '/', '\')
    $indexPath = "home/$($src -replace '\\', '/')"
    # Get-Item (not Test-Path) so a symlink source whose target is an
    # uninitialized submodule still counts as present. A source tracked in
    # the git index but absent from the working copy (sparse checkout,
    # deleted file) is not corruption: the plan stage skips it, so it must
    # not fail validation either.
    $sourcePresent = [bool](Get-Item -LiteralPath $sourcePath -Force -ErrorAction SilentlyContinue)
    if (-not $sourcePresent -and -not $indexModes.ContainsKey($indexPath)) {
        [Console]::Error.WriteLine("manifest line ${lineNo}: source missing: $sourcePath")
        $manifestFailed = $true
        continue
    }
    $entries.Add([pscustomobject]@{ Relative = $dest; SourceRel = $src })
}
if ($manifestFailed) { exit 1 }
if ($entries.Count -eq 0) {
    [Console]::Error.WriteLine("managed target manifest is empty: $ManifestPath")
    exit 1
}

# A directory unit owns its whole destination subtree: no managed destination
# may nest inside another (same contract as managed_validate in
# script/lib/managed-targets.sh).
foreach ($entry in $entries) {
    foreach ($other in $entries) {
        if ($entry -eq $other) { continue }
        if ($entry.Relative.StartsWith("$($other.Relative)/") -or $other.Relative.StartsWith("$($entry.Relative)/")) {
            [Console]::Error.WriteLine("manifest: destination '$($entry.Relative)' nests with '$($other.Relative)'")
            exit 1
        }
    }
}

# A scoped apply uses the same validated manifest and linker, but limits the
# transaction to explicitly named destinations. This lets an operator deploy
# one owned unit without applying unrelated application configuration.
$onlyPaths = @{}
if ($Only.Count -gt 0) {
    foreach ($selection in $Only) {
        $normalized = $selection -replace '\\', '/'
        if (-not (Test-SafeRelativePath $normalized) -or -not $seenDests.ContainsKey($normalized)) {
            [Console]::Error.WriteLine("unknown or unsafe manifest destination in -Only: '$selection'")
            exit 1
        }
        $onlyPaths[$normalized] = $true
    }
    $entries = @($entries | Where-Object { $onlyPaths.ContainsKey($_.Relative) })
}
$composeHooks = ($Only.Count -eq 0) -or $onlyPaths.ContainsKey('.config/dotfiles/agent-guard.mjs')

# home/manifest.retired lists destinations managed by earlier manifest
# revisions. Nothing here is linked; the map only proves that leftover
# symlinks inside a directory unit are dotfiles-managed before the directory
# is adopted (same contract as managed_retired_src in
# script/lib/managed-targets.sh).
$retiredSources = @{}
$retiredPath = Join-Path $SourceRoot 'manifest.retired'
if (Test-Path -LiteralPath $retiredPath) {
    foreach ($line in (Get-Content -LiteralPath $retiredPath)) {
        if (-not $line -or $line.StartsWith('#')) { continue }
        $parts = $line -split "`t"
        if ($parts.Count -ne 2 -or -not $parts[0] -or -not $parts[1]) { continue }
        $retiredSources[$parts[0] -replace '\\', '/'] = $parts[1]
    }
}

$results = [System.Collections.Generic.List[object]]::new()

function Add-Result {
    param([string]$State, [string]$Relative, [string]$Detail = '', [string]$Source = '', [bool]$IsDirectory = $false, [string]$LinkTarget = '', $Snapshot = $null)
    $results.Add([pscustomobject]@{
            State = $State; Relative = $Relative; Detail = $Detail; Source = $Source; IsDirectory = $IsDirectory; LinkTarget = $LinkTarget; Snapshot = $Snapshot
        })
}

function Test-SameLinkTarget {
    param([string]$Actual, [string]$Expected)
    $normalize = { param($p) [System.IO.Path]::GetFullPath($p).TrimEnd('\').ToLowerInvariant() }
    return (& $normalize $Actual) -eq (& $normalize $Expected)
}

# True only when $Actual resolves to exactly this destination's pre-manifest
# mirror source — home/<dest>, the path the old layout used for that same
# managed entry. Anything else under home/ (another payload, a `..` detour)
# or outside it is foreign and must keep conflicting.
function Test-OldManagedSource {
    param([string]$Actual, [string]$Relative)
    $normalize = { param($p) [System.IO.Path]::GetFullPath($p).TrimEnd('\').ToLowerInvariant() }
    $expected = & $normalize (Join-Path $SourceRoot ($Relative -replace '/', '\'))
    return ((& $normalize $Actual) -eq $expected)
}

# The agents/ -> agent-config/ rename (dotfiles#361): links created before
# the rename resolve into <repo>/agents/<unit>; the same unit now lives at
# <repo>/agent-config/<unit>. Only links inside this repo whose path
# differs solely by that first segment are provably ours — anything else
# stays a conflict.
function Test-LegacyAgentConfigSource {
    param([string]$Actual, [string]$Expected)
    $normalize = { param($p) [System.IO.Path]::GetFullPath($p).TrimEnd('\').ToLowerInvariant() }
    $a = & $normalize $Actual
    $e = & $normalize $Expected
    $legacyRoot = (& $normalize (Join-Path $RepoRoot 'agents')) + '\'
    $currentRoot = & $normalize (Join-Path $RepoRoot 'agent-config')
    if (-not $a.StartsWith($legacyRoot, [System.StringComparison]::Ordinal)) { return $false }
    return ($currentRoot + '\' + $a.Substring($legacyRoot.Length)) -eq $e
}

# True only when the link at $Actual is a provably dotfiles-managed leftover
# for destination-relative path $Relative (same contract as
# managed_is_known_leftover in script/lib/managed-targets.sh): the path must
# be a retired managed destination, and the link must resolve to either the
# pre-manifest mirror source home/<dest> or the retired managed source.
function Test-KnownLeftover {
    param([string]$Actual, [string]$Relative)
    if (-not $retiredSources.ContainsKey($Relative)) { return $false }
    $normalize = { param($p) [System.IO.Path]::GetFullPath($p).TrimEnd('\').ToLowerInvariant() }
    $canonical = & $normalize $Actual
    $mirror = & $normalize (Join-Path $SourceRoot ($Relative -replace '/', '\'))
    if ($canonical -eq $mirror) { return $true }
    $retired = & $normalize (Join-Path $SourceRoot (($retiredSources[$Relative]) -replace '/', '\'))
    return ($canonical -eq $retired)
}

# Record the exact tree an adoptable directory holds, same contract as
# managed_dir_snapshot in script/lib/managed-targets.sh: every entry must be
# a real directory or a symlink that is a known managed leftover for its
# destination-relative path under $HomeDir. Returns $null on any unmanaged
# entry; otherwise a snapshot object with Links (path + raw target text, for
# exact re-verification and restore) and Dirs (every real directory including
# $Dir itself, for deepest-first rmdir).
function Get-DirAdoptionSnapshot {
    param([string]$Dir, [string]$HomeDir)
    $homeFull = [System.IO.Path]::GetFullPath($HomeDir).TrimEnd('\')
    $links = [System.Collections.Generic.List[object]]::new()
    $dirs = [System.Collections.Generic.List[string]]::new()
    foreach ($item in (Get-ChildItem -LiteralPath $Dir -Recurse -Force)) {
        if ($item.PSIsContainer -and -not $item.LinkType) {
            $dirs.Add($item.FullName)
            continue
        }
        if ($item.LinkType -ne 'SymbolicLink') { return $null }
        $raw = [string]($item.Target | Select-Object -First 1)
        if (-not $raw) { return $null }
        $actual = $raw
        if (-not [System.IO.Path]::IsPathRooted($actual)) { $actual = Join-Path (Split-Path -Parent $item.FullName) $actual }
        if (-not $item.FullName.StartsWith($homeFull, [System.StringComparison]::OrdinalIgnoreCase)) { return $null }
        $rel = $item.FullName.Substring($homeFull.Length).TrimStart('\', '/') -replace '\\', '/'
        if (-not (Test-KnownLeftover -Actual $actual -Relative $rel)) { return $null }
        $links.Add([pscustomobject]@{ Path = $item.FullName; Target = $raw })
    }
    $dirs.Add($Dir)
    return [pscustomobject]@{ Links = $links; Dirs = $dirs }
}

# Stable serialization of a snapshot for change detection between plan and
# apply (same contract as the snapshot comparison in managed_dir_adopt).
function ConvertTo-AdoptionKey {
    param($Snap)
    $parts = @()
    foreach ($l in $Snap.Links) { $parts += "L`t$($l.Path)`t$($l.Target)" }
    foreach ($d in $Snap.Dirs) { $parts += "D`t$d" }
    return ($parts -join "`n")
}

# Delete exactly the snapshot-recorded entries (dotfiles#359 audit R2): each
# link is removed only while it still is the recorded link with the same raw
# target, and directories only via non-recursive Delete, which refuses
# anything that is not empty — an entry added or changed after the snapshot
# can never be deleted. Returns $false on any mismatch so the caller
# restores the recorded tree.
function Remove-DirAdoptionSnapshot {
    param($Snap)
    foreach ($l in $Snap.Links) {
        $item = Get-Item -LiteralPath $l.Path -Force -ErrorAction SilentlyContinue
        if (-not $item -or $item.LinkType -ne 'SymbolicLink') { return $false }
        if ([string]($item.Target | Select-Object -First 1) -ne $l.Target) { return $false }
        try {
            if ($item.PSIsContainer) { [System.IO.Directory]::Delete($l.Path) }
            else { [System.IO.File]::Delete($l.Path) }
        }
        catch { return $false }
    }
    # Deepest directories first; Directory.Delete throws on a non-empty
    # directory, so an unrecorded entry blocks removal and triggers restore.
    $dirs = @($Snap.Dirs | Sort-Object { ([regex]::Matches($_, '[\\/]')).Count } -Descending)
    foreach ($d in $dirs) {
        try { [System.IO.Directory]::Delete($d) }
        catch { return $false }
    }
    return $true
}

# Verify $Dir still holds exactly the snapshot-recorded tree, where the
# snapshot paths are recorded under $SnapshotRoot (the live destination).
# Returns $true only on exact structural equality — kind, relative path,
# and raw link target — so a preserved tree is deleted only while proven
# unchanged (dotfiles#359 audit: never depend on recreation succeeding).
function Test-DirAdoptionSnapshotMatch {
    param($Snap, [string]$Dir, [string]$SnapshotRoot)
    $expected = @{}
    foreach ($l in $Snap.Links) {
        $rel = $l.Path.Substring($SnapshotRoot.Length).TrimStart('\', '/') -replace '\\', '/'
        $expected[$rel] = "L`t$($l.Target)"
    }
    foreach ($d in $Snap.Dirs) {
        $rel = $d.Substring($SnapshotRoot.Length).TrimStart('\', '/') -replace '\\', '/'
        if ($rel) { $expected[$rel] = 'D' }
    }
    $seen = @{}
    foreach ($item in (Get-ChildItem -LiteralPath $Dir -Recurse -Force)) {
        $rel = $item.FullName.Substring($Dir.Length).TrimStart('\', '/') -replace '\\', '/'
        if ($item.LinkType -eq 'SymbolicLink') {
            $seen[$rel] = "L`t$([string]($item.Target | Select-Object -First 1))"
        }
        elseif ($item.PSIsContainer -and -not $item.LinkType) {
            $seen[$rel] = 'D'
        }
        else {
            return $false
        }
    }
    if ($expected.Count -ne $seen.Count) { return $false }
    foreach ($key in $expected.Keys) {
        if (-not $seen.ContainsKey($key) -or $seen[$key] -ne $expected[$key]) { return $false }
    }
    return $true
}

# Rebase a snapshot's absolute paths from the live destination root onto a
# preserved backup root, so the recorded-entry-only deletion contract can
# remove the preserved tree safely.
function ConvertTo-BackupAdoptionSnapshot {
    param($Snap, [string]$FromRoot, [string]$ToRoot)
    $links = @()
    foreach ($l in $Snap.Links) {
        $links += [pscustomobject]@{ Path = $ToRoot + $l.Path.Substring($FromRoot.Length); Target = $l.Target }
    }
    $dirs = @()
    foreach ($d in $Snap.Dirs) {
        if ($d -eq $FromRoot) { $dirs += $ToRoot }
        else { $dirs += ($ToRoot + $d.Substring($FromRoot.Length)) }
    }
    return [pscustomobject]@{ Links = $links; Dirs = $dirs }
}

# Product contract (dotfiles#359 audit): a link that cannot be read through
# by real I/O is not a successful deployment. Probe the link path itself —
# file links by reading content, directory links by enumerating.
function Test-LinkReadThrough {
    param([string]$Path, [bool]$IsDir)
    try {
        if ($IsDir) {
            $null = @(Get-ChildItem -LiteralPath $Path -Force -ErrorAction Stop | Select-Object -First 1)
        }
        else {
            $null = Get-Content -LiteralPath $Path -TotalCount 1 -ErrorAction Stop
        }
        return $true
    }
    catch { return $false }
}

# Remove a symlink/reparse point itself, never its target: PS 5.1's
# Remove-Item on a directory symlink can recurse into the target, so .NET
# Delete is used with the container check (same rule as adoption cleanup).
function Remove-LinkItem {
    param([string]$Path)
    $item = Get-Item -LiteralPath $Path -Force -ErrorAction SilentlyContinue
    if (-not $item) { return }
    if ($item.PSIsContainer) { [System.IO.Directory]::Delete($Path) }
    else { [System.IO.File]::Delete($Path) }
}

# First python interpreter that can run snippet-sync.py, or $null.
function Find-PythonCommand {
    foreach ($name in @('python', 'python3')) {
        if (Get-Command $name -ErrorAction SilentlyContinue) { return $name }
    }
    if (Get-Command py -ErrorAction SilentlyContinue) { return 'py' }
    return $null
}

foreach ($entry in $entries) {
    $relative = $entry.Relative
    $sourceRel = $entry.SourceRel

    if ($PosixOnly.ContainsKey($relative)) {
        Add-Result -State 'skip' -Relative $relative -Detail $PosixOnly[$relative]
        continue
    }

    $workingCopy = Join-Path $SourceRoot ($sourceRel -replace '/', '\')
    $indexPath = "home/$($sourceRel -replace '\\', '/')"
    $mode = $indexModes[$indexPath]
    $isDirectoryLink = $false

    if ($mode -eq '120000') {
        # Plain file holding the link text (core.symlinks=false) or a real link.
        # A missing/unreadable working copy (sparse checkout, deleted file) must
        # skip this entry, not abort the whole plan.
        try {
            $linkItem = Get-Item -LiteralPath $workingCopy -Force -ErrorAction Stop
            $linkText = if ($linkItem.LinkType) { [string]($linkItem.Target | Select-Object -First 1) } else { (Get-Content -LiteralPath $workingCopy -Raw -ErrorAction Stop).Trim() }
            # A relative target is relative to the symlink's own directory, not
            # to home/. Getting this wrong turns home/bin/antigravity -> agy into
            # home/agy, so an entry nested below home/ must still resolve from
            # its containing directory.
            $linkDir = Split-Path -Parent $workingCopy
            $resolved = if ([System.IO.Path]::IsPathRooted($linkText)) {
                [System.IO.Path]::GetFullPath($linkText)
            }
            else {
                [System.IO.Path]::GetFullPath((Join-Path $linkDir $linkText))
            }
            # The adapter publishes both directory links (agent submodules such
            # as .dsh) and file links (aliases such as
            # home/bin/antigravity -> agy). A directory only counts when it has
            # content, so an uninitialized submodule is skipped rather than
            # linked as an empty directory.
            $resolvedIsFile = Test-Path -LiteralPath $resolved -PathType Leaf
            $hasContent = $resolvedIsFile -or
            ((Test-Path -LiteralPath $resolved -PathType Container) -and
            [bool](Get-ChildItem -LiteralPath $resolved -Force -ErrorAction Stop | Select-Object -First 1))
        }
        catch {
            Add-Result -State 'skip' -Relative $relative -Detail "cannot read symlink entry: $($_.Exception.Message)"
            continue
        }
        if (-not $hasContent) {
            Add-Result -State 'skip' -Relative $relative -Detail "link target $resolved is missing or empty (submodule not initialized?)"
            continue
        }
        $source = $resolved
        $isDirectoryLink = -not $resolvedIsFile
    }
    elseif ($mode -eq '160000') {
        continue
    }
    else {
        # Same rule as the 120000 branch: an index-tracked source whose
        # working copy is absent (sparse checkout, deleted file) skips the
        # entry instead of linking to a nonexistent payload.
        if (-not (Get-Item -LiteralPath $workingCopy -Force -ErrorAction SilentlyContinue)) {
            Add-Result -State 'skip' -Relative $relative -Detail "working copy missing: $sourceRel"
            continue
        }
        $source = $workingCopy
    }

    # Directory sources (whole-directory manifest units such as vimfiles or
    # config/agy) are not git symlink entries, so $isDirectoryLink alone
    # misses them; the read-through probe needs the real source kind.
    $isDirectoryLink = $isDirectoryLink -or (Test-Path -LiteralPath $source -PathType Container)

    $target = Join-Path $HomeDir ($relative -replace '/', '\')
    $existing = Get-Item -LiteralPath $target -Force -ErrorAction SilentlyContinue

    if (-not $existing) {
        Add-Result -State 'absent' -Relative $relative -Source $source -IsDirectory $isDirectoryLink
        continue
    }

    if ($existing.LinkType -eq 'SymbolicLink') {
        $actual = [string]($existing.Target | Select-Object -First 1)
        if (-not [System.IO.Path]::IsPathRooted($actual)) { $actual = Join-Path (Split-Path -Parent $target) $actual }
        if (Test-SameLinkTarget -Actual $actual -Expected $source) {
            Add-Result -State 'linked' -Relative $relative -IsDirectory $isDirectoryLink
        }
        elseif (Test-OldManagedSource -Actual $actual -Relative $relative) {
            # Stale dotfiles-managed link: the source layout moved (e.g. the
            # manifest restructure). It points at this destination's exact
            # pre-manifest mirror source, so it is provably ours.
            Add-Result -State 'stale' -Relative $relative -Source $source -Detail "points to $actual" -LinkTarget $actual -IsDirectory $isDirectoryLink
        }
        elseif (Test-LegacyAgentConfigSource -Actual $actual -Expected $source) {
            # Stale link from before the agents/ -> agent-config/ rename:
            # provably ours (same repo, same unit, renamed root only).
            Add-Result -State 'stale' -Relative $relative -Source $source -Detail "points to $actual (pre-rename agents/ path)" -LinkTarget $actual -IsDirectory $isDirectoryLink
        }
        else {
            Add-Result -State 'conflict' -Relative $relative -Detail "symlink points to $actual (expected $source)"
        }
        continue
    }

    # A real directory where a directory unit belongs may be adopted only
    # when every entry inside is a known managed leftover; anything else is
    # a conflict (same contract as script/link). A junction or other reparse
    # point is never adopted: scanning through it could reach foreign data.
    if ($existing.PSIsContainer) {
        if ($existing.LinkType) {
            Add-Result -State 'conflict' -Relative $relative -Detail 'reparse point where a directory unit belongs; left untouched'
        }
        elseif (Test-Path -LiteralPath $source -PathType Container) {
            $snap = Get-DirAdoptionSnapshot -Dir $target -HomeDir $HomeDir
            if ($snap) {
                Add-Result -State 'adopt-dir' -Relative $relative -Source $source -IsDirectory $true -Snapshot $snap
            }
            else {
                Add-Result -State 'conflict' -Relative $relative -Detail 'directory exists and is not adoptable; left untouched'
            }
        }
        else {
            Add-Result -State 'conflict' -Relative $relative -Detail 'directory exists and is not adoptable; left untouched'
        }
        continue
    }

    # A locked or unreadable file (e.g. a credentials file held open) cannot be
    # proven identical, so it is a conflict rather than a fatal error.
    $same = $false
    if (-not $isDirectoryLink -and -not $existing.PSIsContainer) {
        try { $same = (Get-FileHash -LiteralPath $target -ErrorAction Stop).Hash -eq (Get-FileHash -LiteralPath $source -ErrorAction Stop).Hash }
        catch { $same = $false }
    }
    if ($same) {
        Add-Result -State 'identical' -Relative $relative -Detail 'unmanaged copy with identical content; left as is'
        continue
    }

    Add-Result -State 'conflict' -Relative $relative -Detail 'exists and differs from the managed source; left untouched'
}

$failed = 0
# Entries this run changed, for the post-deploy read-through probe: each
# record keeps what is needed to roll back exactly this change.
$changed = [System.Collections.Generic.List[object]]::new()
# Adopted directory units whose preserved trees await post-probe deletion.
$pendingBackups = [System.Collections.Generic.List[object]]::new()
foreach ($result in $results) {
    $line = $result.Relative
    switch ($result.State) {
        'absent' {
            if (-not $Apply) {
                Write-Host ("would-link {0}" -f $line)
                break
            }
            $target = Join-Path $HomeDir ($line -replace '/', '\')
            try {
                New-Item -ItemType Directory -Force -Path (Split-Path -Parent $target) | Out-Null
                New-Item -ItemType SymbolicLink -Path $target -Target $result.Source -ErrorAction Stop | Out-Null
                Write-Host ("linked     {0} -> {1}" -f $line, $result.Source)
                $changed.Add([pscustomobject]@{ Relative = $line; Target = $target; IsDirectory = $result.IsDirectory; Rollback = 'remove' })
            }
            catch {
                Write-Host ("error      {0}: {1} (enable Developer Mode or use an elevated shell)" -f $line, $_.Exception.Message)
                $failed++
            }
        }
        'linked' { Write-Host ("ok         {0}" -f $line) }
        'stale' {
            if (-not $Apply) {
                Write-Host ("would-link {0} (relocate stale managed link)" -f $line)
                break
            }
            $target = Join-Path $HomeDir ($line -replace '/', '\')
            # Planning ran earlier in this same invocation; re-read the
            # destination and require it to still be the recorded stale
            # managed link before removing it.
            $current = Get-Item -LiteralPath $target -Force -ErrorAction SilentlyContinue
            $stillStale = $false
            if ($current -and $current.LinkType -eq 'SymbolicLink') {
                $actualNow = [string]($current.Target | Select-Object -First 1)
                if (-not [System.IO.Path]::IsPathRooted($actualNow)) { $actualNow = Join-Path (Split-Path -Parent $target) $actualNow }
                $stillStale = (Test-SameLinkTarget -Actual $actualNow -Expected $result.LinkTarget)
            }
            if (-not $stillStale) {
                Write-Host ("conflict   {0}  (changed since plan; left untouched)" -f $line)
                $failed++
                break
            }
            # Build the replacement at a sibling temp path first: if symlink
            # creation is not permitted the existing link stays untouched,
            # and a later failure restores the recorded old link instead of
            # leaving the destination absent (dotfiles#359 audit R1).
            $tmpLink = "$target.dotfiles-tmp-$([guid]::NewGuid().ToString('N'))"
            try {
                New-Item -ItemType SymbolicLink -Path $tmpLink -Target $result.Source -ErrorAction Stop | Out-Null
            }
            catch {
                Write-Host ("error      {0}: {1} (existing link preserved; enable Developer Mode or use an elevated shell)" -f $line, $_.Exception.Message)
                $failed++
                break
            }
            try {
                Remove-LinkItem $target
                if (Test-Path -LiteralPath $target) { throw "destination reappeared during relocation" }
                # New-Item fails when anything occupies the destination —
                # unlike Move-Item it can never nest the link inside a
                # concurrently created directory (dotfiles#359 audit).
                New-Item -ItemType SymbolicLink -Path $target -Target $result.Source -ErrorAction Stop | Out-Null
                Remove-LinkItem $tmpLink
                Write-Host ("relocated {0} -> {1}" -f $line, $result.Source)
                $changed.Add([pscustomobject]@{ Relative = $line; Target = $target; IsDirectory = $result.IsDirectory; Rollback = 'restore-link'; OldTarget = $result.LinkTarget })
            }
            catch {
                # Restore the previous managed link if the destination is
                # absent; keep the temp replacement only if it is usable.
                if (-not (Test-Path -LiteralPath $target)) {
                    try { New-Item -ItemType SymbolicLink -Path $target -Target $result.LinkTarget -ErrorAction Stop | Out-Null } catch { }
                }
                Remove-LinkItem $tmpLink
                Write-Host ("error      {0}: {1}; previous link restored where possible" -f $line, $_.Exception.Message)
                $failed++
            }
        }
        'adopt-dir' {
            if (-not $Apply) {
                Write-Host ("would-link {0} (adopt directory of known managed links)" -f $line)
                break
            }
            $target = Join-Path $HomeDir ($line -replace '/', '\')
            # Re-snapshot and require it to be identical to the plan-time
            # record before mutating (same contract as managed_dir_adopt).
            $snapNow = Get-DirAdoptionSnapshot -Dir $target -HomeDir $HomeDir
            if (-not $snapNow -or (ConvertTo-AdoptionKey $snapNow) -ne (ConvertTo-AdoptionKey $result.Snapshot)) {
                Write-Host ("conflict   {0}  (changed since plan; left untouched)" -f $line)
                $failed++
                break
            }
            # Build the replacement at a sibling temp path first so a
            # permission failure leaves the existing directory untouched.
            $tmpLink = "$target.dotfiles-tmp-$([guid]::NewGuid().ToString('N'))"
            try {
                New-Item -ItemType SymbolicLink -Path $tmpLink -Target $result.Source -ErrorAction Stop | Out-Null
            }
            catch {
                Write-Host ("error      {0}: {1} (existing directory preserved; enable Developer Mode or use an elevated shell)" -f $line, $_.Exception.Message)
                $failed++
                break
            }
            # Deterministic injection point for fixtures (same role as
            # DOTFILES_TEST_ADOPT_HOOK in script/lib/managed-targets.sh).
            if ($env:DOTFILES_LINK_TEST_ADOPT_HOOK) {
                $env:DOTFILES_LINK_TEST_ADOPT_DIR = $target
                try { Invoke-Expression $env:DOTFILES_LINK_TEST_ADOPT_HOOK } catch { }
            }
            # The tree must still match the snapshot after the hook before
            # it is preserved; a changed tree is refused, not adopted.
            $snapPre = Get-DirAdoptionSnapshot -Dir $target -HomeDir $HomeDir
            if (-not $snapPre -or (ConvertTo-AdoptionKey $snapPre) -ne (ConvertTo-AdoptionKey $result.Snapshot)) {
                Remove-LinkItem $tmpLink
                Write-Host ("conflict   {0}  (changed during adoption; left untouched)" -f $line)
                $failed++
                break
            }
            # Preserve the proven tree by rename — nothing is deleted up
            # front, so failure never depends on recreating the tree, and
            # any foreign addition stays recoverable at the backup path.
            $backupDir = "$target.dotfiles-adopt-old-$([guid]::NewGuid().ToString('N'))"
            try {
                Move-Item -LiteralPath $target -Destination $backupDir -ErrorAction Stop
            }
            catch {
                Remove-LinkItem $tmpLink
                Write-Host ("error      {0}: {1}; existing directory left in place" -f $line, $_.Exception.Message)
                $failed++
                break
            }
            # Deterministic injection point for fixtures: runs after the
            # tree is preserved and before placement so a foreign entry can
            # race into the destination (same role as
            # DOTFILES_TEST_ADOPT_PLACE_HOOK in managed-targets.sh).
            if ($env:DOTFILES_LINK_TEST_ADOPT_PLACE_HOOK) {
                $env:DOTFILES_LINK_TEST_ADOPT_DIR = $target
                try { Invoke-Expression $env:DOTFILES_LINK_TEST_ADOPT_PLACE_HOOK } catch { }
            }
            try {
                # New-Item fails when anything occupies the destination —
                # it can never nest the link inside a racing directory.
                New-Item -ItemType SymbolicLink -Path $target -Target $result.Source -ErrorAction Stop | Out-Null
                $placed = Get-Item -LiteralPath $target -Force -ErrorAction Stop
                $actualPlaced = $null
                if ($placed -and $placed.LinkType -eq 'SymbolicLink') {
                    $actualPlaced = [string]($placed.Target | Select-Object -First 1)
                    if (-not [System.IO.Path]::IsPathRooted($actualPlaced)) { $actualPlaced = Join-Path (Split-Path -Parent $target) $actualPlaced }
                }
                if (-not $actualPlaced -or -not (Test-SameLinkTarget -Actual $actualPlaced -Expected $result.Source) -or
                    -not (Test-LinkReadThrough -Path $target -IsDir $true)) {
                    throw 'placement verification failed'
                }
                Remove-LinkItem $tmpLink
                # The preserved tree is deleted only after the post-deploy
                # read-through probe passes and only while it still holds
                # exactly the recorded set; otherwise it stays at $backupDir.
                $pendingBackups.Add([pscustomobject]@{ Relative = $line; Target = $target; BackupDir = $backupDir; Snapshot = $result.Snapshot })
                Write-Host ("adopted    {0} -> {1}" -f $line, $result.Source)
                $changed.Add([pscustomobject]@{ Relative = $line; Target = $target; IsDirectory = $true; Rollback = 'restore-moved-dir'; BackupDir = $backupDir })
            }
            catch {
                # Remove a partially created link only while it is ours,
                # then move the preserved tree back; if the destination is
                # occupied the tree stays at $backupDir — reported, never
                # deleted.
                $cur = Get-Item -LiteralPath $target -Force -ErrorAction SilentlyContinue
                if ($cur -and $cur.LinkType -eq 'SymbolicLink') {
                    $aNow = [string]($cur.Target | Select-Object -First 1)
                    if (-not [System.IO.Path]::IsPathRooted($aNow)) { $aNow = Join-Path (Split-Path -Parent $target) $aNow }
                    if (Test-SameLinkTarget -Actual $aNow -Expected $result.Source) { Remove-LinkItem $target }
                }
                if (-not (Test-Path -LiteralPath $target) -and (Test-Path -LiteralPath $backupDir)) {
                    try { Move-Item -LiteralPath $backupDir -Destination $target -ErrorAction Stop } catch { }
                }
                if (Test-Path -LiteralPath $backupDir) {
                    Write-Host ("error      {0}: {1}; previous deployment preserved at {2}" -f $line, $_.Exception.Message, $backupDir)
                }
                else {
                    Write-Host ("error      {0}: {1}; previous deployment restored" -f $line, $_.Exception.Message)
                }
                Remove-LinkItem $tmpLink
                $failed++
            }
        }
        'identical' { Write-Host ("identical  {0}  ({1})" -f $line, $result.Detail) }
        'skip' { Write-Host ("skip       {0}  ({1})" -f $line, $result.Detail) }
        'conflict' { Write-Host ("conflict   {0}  ({1})" -f $line, $result.Detail); $failed++ }
    }
}

if ($Apply) {
    # Post-deploy read-through probe (dotfiles#359 audit): link metadata
    # matching is not success — every managed symlink must be readable
    # through real I/O. Entries already correct before this run are only
    # reported; entries this run changed are rolled back on probe failure.
    foreach ($result in $results) {
        if ($result.State -ne 'linked') { continue }
        $target = Join-Path $HomeDir ($result.Relative -replace '/', '\')
        if (-not (Test-LinkReadThrough -Path $target -IsDir $result.IsDirectory)) {
            Write-Host ("error      {0}: link exists but cannot be read through" -f $result.Relative)
            $failed++
        }
    }
    foreach ($c in $changed) {
        if (Test-LinkReadThrough -Path $c.Target -IsDir $c.IsDirectory) { continue }
        Write-Host ("error      {0}: deployed link cannot be read through; rolling back" -f $c.Relative)
        switch ($c.Rollback) {
            'remove' { Remove-LinkItem $c.Target }
            'restore-link' {
                Remove-LinkItem $c.Target
                try { New-Item -ItemType SymbolicLink -Path $c.Target -Target $c.OldTarget -ErrorAction Stop | Out-Null } catch { }
            }
            'restore-moved-dir' {
                Remove-LinkItem $c.Target
                if ((Test-Path -LiteralPath $c.BackupDir) -and -not (Test-Path -LiteralPath $c.Target)) {
                    try { Move-Item -LiteralPath $c.BackupDir -Destination $c.Target -ErrorAction Stop } catch { }
                }
                if (Test-Path -LiteralPath $c.BackupDir) {
                    Write-Host ("warning   {0}: previous deployment preserved at {1}; review before removing" -f $c.Relative, $c.BackupDir)
                }
            }
        }
        $failed++
    }
    # Delete preserved adoption trees only now that every deployed link
    # passed the read-through probe, and only while each tree still holds
    # exactly the recorded set; anything else stays at its backup path.
    foreach ($b in $pendingBackups) {
        if (-not (Test-Path -LiteralPath $b.BackupDir)) { continue }
        $snapBackup = $null
        if (Test-DirAdoptionSnapshotMatch -Snap $b.Snapshot -Dir $b.BackupDir -SnapshotRoot $b.Target) {
            $snapBackup = ConvertTo-BackupAdoptionSnapshot -Snap $b.Snapshot -FromRoot $b.Target -ToRoot $b.BackupDir
            if (Remove-DirAdoptionSnapshot -Snap $snapBackup) { continue }
        }
        Write-Host ("warning   {0}: previous deployment preserved at {1}; review before removing" -f $b.Relative, $b.BackupDir)
    }
}

# Snippet deployment (#360) shares this contract: preflighted directory
# links per detected editor install. The payload gate keeps repositories
# without home/snippets/vscode untouched; a missing interpreter or a nonzero
# result is an error in -Apply mode, never a silent skip.
$snippetSource = Join-Path $SourceRoot 'snippets\vscode'
if ($Only.Count -eq 0 -and (Test-Path -LiteralPath $snippetSource -PathType Container)) {
    $snippetPy = Join-Path $RepoRoot 'script\snippet-sync.py'
    $pythonCmd = Find-PythonCommand
    if (-not $pythonCmd) {
        Write-Host 'error      snippets: no python interpreter on PATH; snippet deployment cannot run'
        if ($Apply) { $failed++ }
    }
    else {
        $snippetArgs = @()
        if ($pythonCmd -eq 'py') { $snippetArgs += '-3' }
        $snippetArgs += $snippetPy, $(if ($Apply) { 'link' } else { 'verify' })
        $env:SNIPPET_SYNC_HOME = $HomeDir
        if ($PSBoundParameters.ContainsKey('HomeDir')) {
            $env:SNIPPET_SYNC_APPDATA = Join-Path $HomeDir 'AppData\Roaming'
        }
        $snippetRc = 0
        try {
            $snippetOut = & $pythonCmd @snippetArgs 2>&1
            $snippetRc = $LASTEXITCODE
            foreach ($l in @($snippetOut)) { Write-Host $l }
        }
        catch {
            Write-Host ("error      snippets: {0}" -f $_.Exception.Message)
            $snippetRc = 1
        }
        if ($Apply -and $snippetRc -ne 0) { $failed++ }
    }
}

if ($Apply -and $composeHooks -and (Test-Path -LiteralPath (Join-Path $SourceRoot 'guard\agent-guard.mjs'))) {
    $guardSource = Join-Path $SourceRoot 'guard\agent-guard.mjs'
    $guardTarget = Join-Path $HomeDir '.config\dotfiles\agent-guard.mjs'
    $guardReady = $false
    try {
        $guardReady = (Test-Path -LiteralPath $guardTarget -PathType Leaf) -and
            ((Get-FileHash -LiteralPath $guardTarget -ErrorAction Stop).Hash -eq (Get-FileHash -LiteralPath $guardSource -ErrorAction Stop).Hash)
    }
    catch { $guardReady = $false }
    if (-not $guardReady) {
        Write-Host 'error      agent hooks: deployed shared guard is missing, unreadable, or differs from the source; hook configuration was not composed'
        $failed++
    }
    else {
    $previousHome = $env:HOME
    try {
        $env:HOME = $HomeDir
        & bun (Join-Path $RepoRoot 'script\agent-hooks.ts') compose
        if ($LASTEXITCODE -ne 0) { $failed++ }
        & bun (Join-Path $RepoRoot 'script\claude-settings.ts') compose
        if ($LASTEXITCODE -ne 0) { $failed++ }
    }
    catch {
        Write-Host ("error      Claude settings: {0}" -f $_.Exception.Message)
        $failed++
    }
    finally { $env:HOME = $previousHome }
    }
}

# Native Windows launcher is the .cmd counterpart of the manifest POSIX
# entry. Only apply it for a whole deployment or the explicitly selected entry.
if ($Apply -and $failed -eq 0 -and $seenDests.ContainsKey('.local/bin/agent-router') -and
    ($Only.Count -eq 0 -or $Only -contains '.local/bin/agent-router')) {
    & (Join-Path $RepoRoot 'script\agent-entrypoint.ps1') install -BinDir (Join-Path $HomeDir '.local\bin')
    if ($LASTEXITCODE -ne 0) { $failed++ }
}

if (-not $Apply) {
    Write-Host 'plan only; nothing was changed. Re-run with -Apply to link absent entries.'
    exit 0
}

# Safe entries were linked above. Conflicts and errors are reported through the
# exit status so a caller never mistakes a partial adoption for a complete one.
exit ([int]($failed -gt 0))
