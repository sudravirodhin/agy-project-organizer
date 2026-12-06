[CmdletBinding()]
param(
    [switch]$InstallPlugin,
    [string]$AnchorRepo = '',
    [switch]$DryRun,
    [switch]$Help
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

if ($Help) {
    Write-Output @'
Usage: install.ps1 [-InstallPlugin] [-AnchorRepo <dir>] [-DryRun] [-Help]

Install the `agy-project-organizer` Antigravity skill or plugin on Windows.

Parameters:
  -InstallPlugin     Install plugin bundle to ~\.gemini\config\plugins\agy-project-organizer
  -AnchorRepo <dir>  Install skill into <dir>\.agents\skills\agy-project-organizer
  -DryRun            Print planned actions without writing files
  -Help              Show this help message

Default (no target flag): installs global skill to ~\.gemini\config\skills\agy-project-organizer.
'@
    exit 0
}

$RepoRoot = $PSScriptRoot
$SkillSrc = Join-Path $RepoRoot 'skills\agy-project-organizer'
$GeminiDir = if (-not [string]::IsNullOrEmpty($env:AGY_GEMINI_DIR)) { $env:AGY_GEMINI_DIR } else { Join-Path $HOME '.gemini' }

$SkillDest = if (-not [string]::IsNullOrEmpty($AnchorRepo)) {
    Join-Path $AnchorRepo '.agents\skills\agy-project-organizer'
}
else {
    Join-Path $GeminiDir 'config\skills\agy-project-organizer'
}
$PluginDest = Join-Path $GeminiDir 'config\plugins\agy-project-organizer'

if ($DryRun) {
    Write-Output "Dry run - no files modified:"
    if ($InstallPlugin) {
        Write-Output "  Install plugin: $RepoRoot -> $PluginDest"
    }
    else {
        Write-Output "  Install skill:  $SkillSrc -> $SkillDest"
    }
    exit 0
}

if ($InstallPlugin) {
    if (Test-Path -LiteralPath $PluginDest) {
        Remove-Item -LiteralPath $PluginDest -Recurse -Force
    }
    New-Item -Path (Join-Path $PluginDest 'skills') -ItemType Directory -Force | Out-Null
    foreach ($fn in @('plugin.json', 'README.md', 'LICENSE')) {
        Copy-Item -LiteralPath (Join-Path $RepoRoot $fn) -Destination (Join-Path $PluginDest $fn) -Force
    }
    Copy-Item -LiteralPath (Join-Path $RepoRoot 'assets') -Destination (Join-Path $PluginDest 'assets') -Recurse -Force
    Copy-Item -LiteralPath $SkillSrc -Destination (Join-Path $PluginDest 'skills\agy-project-organizer') -Recurse -Force
    Write-Output "Installed plugin: $PluginDest"
}
else {
    if (Test-Path -LiteralPath $SkillDest) {
        Remove-Item -LiteralPath $SkillDest -Recurse -Force
    }
    New-Item -Path (Split-Path -Path $SkillDest -Parent) -ItemType Directory -Force | Out-Null
    Copy-Item -LiteralPath $SkillSrc -Destination $SkillDest -Recurse -Force
    Write-Output "Installed skill: $SkillDest"
}

if ($null -eq (Get-Command -Name 'node' -ErrorAction SilentlyContinue)) {
    Write-Output ""
    Write-Output "Tip: 'node' was not found on PATH. These scripts require Node.js >= 22."
}
else {
    $NodeMajor = [int]((node -p "process.versions.node.split('.')[0]" 2>$null))
    if ($NodeMajor -lt 22) {
        Write-Output ""
        Write-Output "Tip: Detected Node.js v$NodeMajor; Node.js >= 22 is recommended."
    }
}

if ($null -eq (Get-Command -Name 'agy-rc-restart' -ErrorAction SilentlyContinue)) {
    Write-Output ""
    Write-Output "Tip: 'agy-rc-restart' was not found on PATH."
    Write-Output "For safe detached Remote Control reloads inside active sessions, also install:"
    Write-Output "  https://github.com/sudravirodhin/agy-rc-restart"
}
