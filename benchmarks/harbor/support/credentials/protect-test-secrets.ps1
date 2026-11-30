#Requires -Version 5.1
[CmdletBinding()]
param([Parameter(Mandatory = $true)][ValidateSet('Protect', 'Unprotect')][string]$Action)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = [Text.UTF8Encoding]::new($false)
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$OutputEncoding = [Text.UTF8Encoding]::new($false)
Add-Type -AssemblyName System.Security
$entropy = [Text.Encoding]::UTF8.GetBytes('MicroClaw-Harbor-Secrets-v1')
$scope = [Security.Cryptography.DataProtectionScope]::CurrentUser
$bytes = $null
$plain = $null
try {
    # Values travel only through private pipes, never arguments or plaintext files.
    $inputText = [Console]::In.ReadToEnd()
    if ($inputText.Length -gt 2097152) { throw 'Input too large' }
    if ($Action -eq 'Protect') {
        $bytes = [Text.Encoding]::UTF8.GetBytes($inputText)
        $cipher = [Security.Cryptography.ProtectedData]::Protect($bytes, $entropy, $scope)
        [Console]::Out.Write([Convert]::ToBase64String($cipher))
    } else {
        $bytes = [Convert]::FromBase64String($inputText.Trim())
        $plain = [Security.Cryptography.ProtectedData]::Unprotect($bytes, $entropy, $scope)
        [Console]::Out.Write([Text.Encoding]::UTF8.GetString($plain))
    }
} catch {
    [Console]::Error.WriteLine('CREDENTIAL_PROTECTION_FAILED')
    exit 1
} finally {
    if ($bytes) { [Array]::Clear($bytes, 0, $bytes.Length) }
    if ($plain) { [Array]::Clear($plain, 0, $plain.Length) }
    $inputText = $null
}
