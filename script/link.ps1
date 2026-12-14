#!/usr/bin/env pwsh
# script/link.ps1 — Windows-native adapter for the managed home/ entries.
#
#   link.ps1            plan only: report what would happen, change nothing
#   link.ps1 -Apply     create symlinks for entries whose target is absent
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
    [string]$RepoRoot = ''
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
    '.local/bin/agent'              = 'POSIX symlink to agent.ts; on Windows use script/agent.ps1 and `agent shortcuts create`'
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
    param([string]$State, [string]$Relative, [string]$Detail = '', [string]$Source = '', [bool]$IsDirectory = $false, [string]$LinkTarget = '')
    $results.Add([pscustomobject]@{
            State = $State; Relative = $Relative; Detail = $Detail; Source = $Source; IsDirectory = $IsDirectory; LinkTarget = $LinkTarget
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

# True when directory $Dir may be replaced by the managed directory symlink:
# every entry below it is a real directory or a symlink that is a known
# managed leftover for its destination-relative path under $HomeDir. An
# empty directory is adoptable; a single unmanaged file or foreign symlink
# makes the whole target a conflict (same contract as managed_dir_adoptable).
function Test-DirAdoptable {
    param([string]$Dir, [string]$HomeDir)
    $homeFull = [System.IO.Path]::GetFullPath($HomeDir).TrimEnd('\')
    foreach ($item in (Get-ChildItem -LiteralPath $Dir -Recurse -Force)) {
        if ($item.PSIsContainer -and -not $item.LinkType) { continue }
        if (-not $item.LinkType) { return $false }
        $actual = [string]($item.Target | Select-Object -First 1)
        if (-not $actual) { return $false }
        if (-not [System.IO.Path]::IsPathRooted($actual)) { $actual = Join-Path (Split-Path -Parent $item.FullName) $actual }
        if (-not $item.FullName.StartsWith($homeFull, [System.StringComparison]::OrdinalIgnoreCase)) { return $false }
        $rel = $item.FullName.Substring($homeFull.Length).TrimStart('\', '/') -replace '\\', '/'
        if (-not (Test-KnownLeftover -Actual $actual -Relative $rel)) { return $false }
    }
    return $true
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
            Add-Result -State 'linked' -Relative $relative
        }
        elseif (Test-OldManagedSource -Actual $actual -Relative $relative) {
            # Stale dotfiles-managed link: the source layout moved (e.g. the
            # manifest restructure). It points at this destination's exact
            # pre-manifest mirror source, so it is provably ours.
            Add-Result -State 'stale' -Relative $relative -Source $source -Detail "points to $actual" -LinkTarget $actual
        }
        elseif (Test-LegacyAgentConfigSource -Actual $actual -Expected $source) {
            # Stale link from before the agents/ -> agent-config/ rename:
            # provably ours (same repo, same unit, renamed root only).
            Add-Result -State 'stale' -Relative $relative -Source $source -Detail "points to $actual (pre-rename agents/ path)" -LinkTarget $actual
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
        elseif ((Test-Path -LiteralPath $source -PathType Container) -and (Test-DirAdoptable -Dir $target -HomeDir $HomeDir)) {
            Add-Result -State 'adopt-dir' -Relative $relative -Source $source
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
            # and a later failure leaves a recoverable link instead of an
            # absent destination.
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
                Remove-Item -LiteralPath $target -Force -ErrorAction Stop
                Move-Item -LiteralPath $tmpLink -Destination $target -ErrorAction Stop
                Write-Host ("relocated {0} -> {1}" -f $line, $result.Source)
            }
            catch {
                $kept = Test-Path -LiteralPath $tmpLink
                $hint = if ($kept) { "; replacement preserved at $tmpLink" } else { '' }
                Write-Host ("error      {0}: {1}$hint (enable Developer Mode or use an elevated shell)" -f $line, $_.Exception.Message)
                $failed++
            }
        }
        'adopt-dir' {
            if (-not $Apply) {
                Write-Host ("would-link {0} (adopt directory of known managed links)" -f $line)
                break
            }
            $target = Join-Path $HomeDir ($line -replace '/', '\')
            # Re-verify immediately before mutating: the plan ran earlier in
            # this same invocation, and a changed tree must stay untouched.
            if (-not (Test-DirAdoptable -Dir $target -HomeDir $HomeDir)) {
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
            try {
                # Remove deepest entries first. .NET Delete on a reparse point
                # removes the link itself, never the target's content; real
                # directories are already empty once their children are gone.
                $items = @(Get-ChildItem -LiteralPath $target -Recurse -Force)
                foreach ($item in ($items | Sort-Object { $_.FullName.Length } -Descending)) {
                    if ($item.PSIsContainer -or $item.LinkType -eq 'Junction') {
                        [System.IO.Directory]::Delete($item.FullName)
                    }
                    else {
                        [System.IO.File]::Delete($item.FullName)
                    }
                }
                [System.IO.Directory]::Delete($target)
                Move-Item -LiteralPath $tmpLink -Destination $target -ErrorAction Stop
                Write-Host ("adopted    {0} -> {1}" -f $line, $result.Source)
            }
            catch {
                $kept = Test-Path -LiteralPath $tmpLink
                if ($kept) { Remove-Item -LiteralPath $tmpLink -Force -ErrorAction SilentlyContinue }
                Write-Host ("error      {0}: {1}; adoption aborted, existing content preserved where possible" -f $line, $_.Exception.Message)
                $failed++
            }
        }
        'identical' { Write-Host ("identical  {0}  ({1})" -f $line, $result.Detail) }
        'skip' { Write-Host ("skip       {0}  ({1})" -f $line, $result.Detail) }
        'conflict' { Write-Host ("conflict   {0}  ({1})" -f $line, $result.Detail); $failed++ }
    }
}

if (-not $Apply) {
    Write-Host 'plan only; nothing was changed. Re-run with -Apply to link absent entries.'
    exit 0
}

# Safe entries were linked above. Conflicts and errors are reported through the
# exit status so a caller never mistakes a partial adoption for a complete one.
exit ([int]($failed -gt 0))
