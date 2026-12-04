#requires -Version 5.1
<#
.SYNOPSIS
Removes the explicit JobTrail history inventory below. Run with -ListOnly to preview.
.DESCRIPTION
Application data, chat history, login profiles, migration recovery, frozen fixtures,
current release assets and reusable development tools are outside this inventory.
Directory links are removed as links. Their targets are never traversed.
#>
[CmdletBinding(SupportsShouldProcess = $true, ConfirmImpact = 'Medium')]
param(
    [switch]$ListOnly
)

Set-StrictMode -Version 2.0
$ErrorActionPreference = 'Stop'

function Assert-ContainedPath {
    param([string]$Path, [string]$Root)

    $absolutePath = [System.IO.Path]::GetFullPath($Path)
    $absoluteRoot = [System.IO.Path]::GetFullPath($Root).TrimEnd('\')
    if (-not $absolutePath.StartsWith($absoluteRoot + '\', [System.StringComparison]::OrdinalIgnoreCase)) {
        throw "Cleanup target is outside its allowed root: $absolutePath"
    }

    # A junction in an ancestor could redirect an otherwise valid literal path.
    $ancestor = [System.IO.DirectoryInfo]::new([System.IO.Path]::GetDirectoryName($absolutePath))
    while ($null -ne $ancestor) {
        if ($ancestor.Exists -and (($ancestor.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0)) {
            throw "Cleanup target has a linked ancestor: $($ancestor.FullName)"
        }
        $ancestor = $ancestor.Parent
    }
}

function Get-CleanupEntries {
    param([string]$Path)

    $pending = [System.Collections.Generic.Stack[System.IO.FileSystemInfo]]::new()
    $pending.Push((Get-Item -LiteralPath $Path -Force))
    while ($pending.Count -gt 0) {
        $entry = $pending.Pop()
        $entry
        if (($entry -is [System.IO.DirectoryInfo]) -and
            (($entry.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -eq 0)) {
            foreach ($child in $entry.GetFileSystemInfos()) {
                $pending.Push($child)
            }
        }
    }
}

function Test-InstallerIdentity {
    param([object]$Target)

    if ($null -eq $Target.Sha256) {
        return $true
    }
    $installer = Get-Item -LiteralPath $Target.Path -Force
    if (($installer -isnot [System.IO.FileInfo]) -or
        (($installer.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0) -or
        ($installer.Length -ne $Target.ExpectedBytes)) {
        return $false
    }
    # PS 5.1 Get-FileHash uses Add-Member, which inherits -WhatIf and can lose Hash.
    $sha256 = [System.Security.Cryptography.SHA256]::Create()
    $stream = $null
    try {
        $stream = [System.IO.File]::OpenRead($Target.Path)
        $hash = [System.BitConverter]::ToString($sha256.ComputeHash($stream)).Replace('-', '')
        return $hash -eq $Target.Sha256
    }
    finally {
        if ($null -ne $stream) {
            $stream.Dispose()
        }
        $sha256.Dispose()
    }
}

$repoRoot = [System.IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..'))
$packageFile = Join-Path $repoRoot 'package.json'
if (-not (Test-Path -LiteralPath $packageFile -PathType Leaf)) {
    throw 'Run this script from the JobTrail scripts directory.'
}
$package = Get-Content -LiteralPath $packageFile -Raw -Encoding UTF8 | ConvertFrom-Json
if (($package.name -ne 'zhiji') -or
    -not (Test-Path -LiteralPath (Join-Path $repoRoot 'src/main/desktop.ts') -PathType Leaf)) {
    throw 'The script directory is not a JobTrail repository.'
}

# Literal inventory only. Never replace these entries with broad wildcard scans.
$relativeTargets = @(
    @{ Path = '.runtime/package-trim-2.9.0'; Reason = 'Package size experiments and superseded binaries' }
    @{ Path = '.runtime/release-review-2.9.0'; Reason = 'Isolated release review outputs and reports' }
    @{ Path = '.runtime/security-2026-11-13'; Reason = 'Isolated security probes and test outputs' }
    @{ Path = 'dist/exam-pdf-review'; Reason = 'Generated PDF review files and screenshots' }
    @{ Path = 'tools/inspect-dev-v5.cjs'; Reason = 'Retired local database inspection bundle' }
    @{ Path = 'tools/inspect-dev-v5.ts'; Reason = 'Retired local database inspection source' }
    @{ Path = 'tools/inspect-guopin-search.cjs'; Reason = 'Retired Guopin search probe bundle' }
    @{ Path = 'tools/inspect-guopin-search.ts'; Reason = 'Retired Guopin search probe source' }
    @{ Path = 'tools/repair-local-dev-v5.cjs'; Reason = 'Retired one-off local database repair bundle' }
    @{ Path = 'tools/repair-local-dev-v5.ts'; Reason = 'Retired one-off local database repair source' }
    @{ Path = 'tools/run-authorized-sessions.mjs'; Reason = 'Retired dated platform acceptance launcher' }
    @{ Path = 'tools/test-authorized-sessions.cjs'; Reason = 'Retired dated platform acceptance bundle' }
    @{ Path = 'tools/test-authorized-sessions.ts'; Reason = 'Retired dated platform acceptance source' }
    @{ Path = 'tools/verify-local-dev-startup.mjs'; Reason = 'Retired local database repair startup probe' }
    @{ Path = 'tools/verify-shixiseng-official.cjs'; Reason = 'Retired Shixiseng experiment bundle' }
    @{ Path = 'tools/verify-shixiseng-official.ts'; Reason = 'Retired Shixiseng experiment source' }
    @{ Path = 'tools/local-update-lab/logs'; Reason = 'Update lab experiment logs, reports and screenshots' }
    @{ Path = 'tools/local-update-lab/.state/tests'; Reason = 'Update lab isolated test outputs' }
    @{ Path = 'tools/local-update-lab/.state/release'; Reason = 'Update lab superseded release package copies' }
    @{ Path = 'tools/local-update-lab/.state/build'; Reason = 'Update lab regenerable compiled output' }
)

$targets = @(
    foreach ($relative in $relativeTargets) {
        [pscustomobject]@{
            Path = Join-Path $repoRoot $relative.Path
            Root = $repoRoot
            Reason = $relative.Reason
            Sha256 = $null
            ExpectedBytes = $null
        }
    }
)

# The old Desktop installer is eligible only while its exact identity matches.
$desktopRoot = [Environment]::GetFolderPath([Environment+SpecialFolder]::DesktopDirectory)
if (-not [string]::IsNullOrWhiteSpace($desktopRoot)) {
    $targets += [pscustomobject]@{
        Path = Join-Path $desktopRoot 'JobTrail-Setup-2.9.0.exe'
        Root = $desktopRoot
        Reason = 'Superseded pre-trim installer, exact size and SHA256 match'
        Sha256 = '5690cf43f2b290edea6ddd61b1bc4002b44bf4ee87437fb2e40c0eda108debeb'
        ExpectedBytes = [long]245205504
    }
}

$inventory = @()
foreach ($target in $targets) {
    Assert-ContainedPath -Path $target.Path -Root $target.Root
    $entries = @()
    $status = 'Missing'
    [long]$bytes = 0
    if (Test-Path -LiteralPath $target.Path) {
        if (Test-InstallerIdentity -Target $target) {
            $entries = @(Get-CleanupEntries -Path $target.Path)
            foreach ($entry in $entries) {
                if (($entry -is [System.IO.FileInfo]) -and
                    (($entry.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -eq 0)) {
                    $bytes += $entry.Length
                }
            }
            $status = 'Ready'
        }
        else {
            $status = 'Identity mismatch - kept'
        }
    }
    $inventory += [pscustomobject]@{
        Target = $target
        Status = $status
        Bytes = $bytes
    }
    Write-Host ("[{0}] {1}  ({2} entries, {3:N2} MiB)" -f $status, $target.Path, $entries.Count, ($bytes / 1MB))
    Write-Host ("  {0}" -f $target.Reason)
}

[long]$totalBytes = ($inventory | Measure-Object -Property Bytes -Sum).Sum
Write-Host ("Eligible total: {0:N2} MiB" -f ($totalBytes / 1MB))
if ($ListOnly) {
    return
}

$failedTargets = 0
foreach ($item in $inventory) {
    if ($item.Status -ne 'Ready') {
        continue
    }
    $target = $item.Target
    if (-not $PSCmdlet.ShouldProcess($target.Path, 'Delete listed JobTrail history')) {
        continue
    }
    try {
        Assert-ContainedPath -Path $target.Path -Root $target.Root
        if (-not (Test-InstallerIdentity -Target $target)) {
            throw 'Installer identity changed after inventory.'
        }
        # Refresh the tree so additions are considered and links stay untraversed.
        $entries = @(Get-CleanupEntries -Path $target.Path)
        foreach ($entry in ($entries | Sort-Object { $_.FullName.Length } -Descending)) {
            Assert-ContainedPath -Path $entry.FullName -Root $target.Root
            if ((($entry.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -eq 0) -and
                (($entry.Attributes -band [System.IO.FileAttributes]::ReadOnly) -ne 0)) {
                $entry.Attributes = $entry.Attributes -band (-bnot [System.IO.FileAttributes]::ReadOnly)
            }
            # DirectoryInfo.Delete() is non-recursive, including for junctions.
            $entry.Delete()
        }
        Write-Host ("Deleted: {0}" -f $target.Path)
    }
    catch {
        $failedTargets++
        Write-Warning ("Could not finish {0}: {1}" -f $target.Path, $_.Exception.Message)
    }
}

if ($failedTargets -gt 0) {
    throw "$failedTargets cleanup target(s) could not be removed completely. Close programs using these files and rerun."
}
Write-Host 'Cleanup finished. Repeating the script safely skips missing targets.'
