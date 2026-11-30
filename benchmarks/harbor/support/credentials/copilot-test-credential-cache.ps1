#Requires -Version 5.1
<#
.SYNOPSIS
Save/restore only this user's MicroClaw Copilot token for repeated reset tests.
.DESCRIPTION
Uses Windows DPAPI CurrentUser. Never prints tokens or writes plaintext files.
Close MicroClaw before Restore, then select the provider/model through its UI.
Does not restore model configuration, chats, other accounts or sandbox policy.
#>
[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)]
    [ValidateSet('Save', 'Restore', 'Status')]
    [string]$Action,
    [string]$StateDirectory = (Join-Path $env:USERPROFILE '.openclaw'),
    [string]$OpenClawPackageDirectory,
    [string]$CachePath = (Join-Path $env:LOCALAPPDATA 'MicroClawTestSecrets/copilot.dpapi'),
    [switch]$IsolatedProfile
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
$OutputEncoding = [Text.UTF8Encoding]::new($false)
$cacheDirectory = Split-Path -Parent $CachePath
if ($Action -eq 'Status') {
    [pscustomobject]@{ CachePath = $cachePath; Exists = (Test-Path -LiteralPath $cachePath) }
    return
}

# Only a fresh, marker-validated Harbor profile may be restored while another desktop is open.
# Normal manual Restore keeps its existing close-the-app requirement.
if ($IsolatedProfile) {
    if ($Action -ne 'Restore' -or -not $env:MICROCLAW_TEST_PROFILE -or -not $env:MICROCLAW_TEST_PROFILE_TOKEN) {
        throw 'Isolated restore requires the disposable profile marker.'
    }
    $markerPath = [IO.Path]::GetFullPath($env:MICROCLAW_TEST_PROFILE)
    $profileRoot = Split-Path -Parent $markerPath
    $expectedState = Join-Path $profileRoot 'state'
    if ([IO.Path]::GetFullPath($StateDirectory) -ne [IO.Path]::GetFullPath($expectedState)) {
        throw 'Credential restore target does not match the disposable profile.'
    }
    $markerItem = Get-Item -LiteralPath $markerPath
    if ($markerItem.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Redirected profile marker.' }
    $marker = Get-Content -LiteralPath $markerPath -Raw | ConvertFrom-Json
    if ($marker.kind -ne 'microclaw.test-profile.v1' -or $marker.disposable -ne $true -or
        $marker.token -ne $env:MICROCLAW_TEST_PROFILE_TOKEN) {
        throw 'Invalid disposable profile marker.'
    }
    if (Test-Path -LiteralPath (Join-Path $StateDirectory 'agents/main/agent')) {
        throw 'Isolated restore requires a fresh authentication directory.'
    }
}

foreach ($directory in @($cachePath, $StateDirectory)) {
    if (-not [IO.Path]::IsPathRooted($directory)) { throw 'An absolute local path is required.' }
    $currentDirectory = [IO.Path]::GetFullPath($directory)
    while ($currentDirectory) {
        $entry = Get-Item -LiteralPath $currentDirectory -Force -ErrorAction SilentlyContinue
        if ($entry -and ($entry.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
            throw 'Credential caching refuses redirected directories.'
        }
        $currentDirectory = [IO.Path]::GetDirectoryName($currentDirectory)
    }
}

if (-not $OpenClawPackageDirectory) {
    $OpenClawPackageDirectory = @(
        (Join-Path $env:APPDATA 'microclaw/runtime/openclaw/node_modules/openclaw'),
        (Join-Path $StateDirectory 'npm/node_modules/openclaw'),
        (Join-Path $env:APPDATA 'npm/node_modules/openclaw')
    ) | Where-Object { Test-Path -LiteralPath (Join-Path $_ 'package.json') } | Select-Object -First 1
}
if (-not $OpenClawPackageDirectory) { throw 'Installed OpenClaw package was not found.' }
$nodeCommand = Get-Command node.exe -ErrorAction Stop
$adapter = Join-Path $PSScriptRoot 'copilot-test-credentials.mjs'
Add-Type -AssemblyName System.Security
$entropy = [Text.Encoding]::UTF8.GetBytes('MicroClaw-Copilot-Test-Credential-Cache-v1')
$scope = [Security.Cryptography.DataProtectionScope]::CurrentUser
$plainBytes = $null
try {
    if ($Action -eq 'Save') {
        $payload = (& $nodeCommand.Source $adapter export $OpenClawPackageDirectory $StateDirectory 2>$null) -join "`n"
        if ($LASTEXITCODE -ne 0) { throw 'No Copilot credentials were cached; sign in and check the installed runtime.' }
        try { $parsed = $payload | ConvertFrom-Json } catch { throw 'Unexpected credential runtime output; nothing was saved.' }
        if ($parsed.schema -ne 1 -or $parsed.provider -ne 'github-copilot') { throw 'Invalid provider cache.' }
        $plainBytes = [Text.Encoding]::UTF8.GetBytes($payload)
        $encrypted = [Security.Cryptography.ProtectedData]::Protect($plainBytes, $entropy, $scope)
        New-Item -ItemType Directory -Force -Path $cacheDirectory | Out-Null
        $stagedCachePath = Join-Path $cacheDirectory ([Guid]::NewGuid().ToString('N') + '.dpapi')
        [IO.File]::WriteAllBytes($stagedCachePath, $encrypted)
        # Verify the on-disk ciphertext can be decrypted by this user.
        $verified = [Security.Cryptography.ProtectedData]::Unprotect([IO.File]::ReadAllBytes($stagedCachePath), $entropy, $scope)
        try {
            if ([Convert]::ToBase64String($verified) -ne [Convert]::ToBase64String($plainBytes)) {
                throw 'Encrypted credential cache verification failed.'
            }
        } finally { [Array]::Clear($verified, 0, $verified.Length) }
        Move-Item -LiteralPath $stagedCachePath -Destination $cachePath -Force
        [pscustomobject]@{ Action = 'Saved'; CachePath = $cachePath; ProfileCount = @($parsed.profiles.PSObject.Properties).Count; Protection = 'DPAPI CurrentUser' }
    } else {
        if (-not (Test-Path -LiteralPath $cachePath)) { throw 'No saved Copilot test credentials; complete the first sign-in.' }
        if (-not $IsolatedProfile -and (Get-Process -Name MicroClawDesktop -ErrorAction SilentlyContinue)) { throw 'Close MicroClaw before restoring credentials.' }
        $plainBytes = [Security.Cryptography.ProtectedData]::Unprotect([IO.File]::ReadAllBytes($cachePath), $entropy, $scope)
        $payload = [Text.Encoding]::UTF8.GetString($plainBytes)
        $result = $payload | & $nodeCommand.Source $adapter import $OpenClawPackageDirectory $StateDirectory 2>$null
        if ($LASTEXITCODE -ne 0) { throw 'Copilot credential restore failed; sign in again if required.' }
        $summary = ($result -join "`n") | ConvertFrom-Json
        [pscustomobject]@{ Action = 'Restored'; ProfileCount = $summary.restoredProfiles; NextStep = 'Open MicroClaw and verify/select the Copilot model.' }
    }
} finally {
    if ($plainBytes) { [Array]::Clear($plainBytes, 0, $plainBytes.Length) }
    $payload = $null
    $parsed = $null
}
