#Requires -Version 5.1
[CmdletBinding()]
param(
    [switch]$Setup,
    [switch]$Check,
    [ValidateSet('goals-chat-lifecycle', 'goals-agent-isolation')]
    [string]$Task = 'goals-chat-lifecycle',
    [string]$Config = (Join-Path $env:LOCALAPPDATA 'MicroClawBench/goals.json'),
    [string]$PythonExe
)
$ErrorActionPreference = 'Stop'
$taskPath = Join-Path $PSScriptRoot "tasks/$Task"
Push-Location $PSScriptRoot
try {
    if (-not $PythonExe) { $PythonExe = Join-Path $PSScriptRoot '.venv/Scripts/python.exe' }
    if ($Setup) {
        if (-not (Test-Path -LiteralPath $PythonExe)) {
            & python -m venv (Join-Path $PSScriptRoot '.venv')
            if ($LASTEXITCODE -ne 0) { throw 'Python environment creation failed.' }
        }
        & $PythonExe -m pip install -r requirements.txt
        if ($LASTEXITCODE -ne 0) { throw 'Harbor installation failed.' }
        & npm.cmd ci --ignore-scripts --no-audit --no-fund
        if ($LASTEXITCODE -ne 0) { throw 'Playwright installation failed.' }
    }
    & node runtime/config.mjs init $Config $Task
    if ($LASTEXITCODE -ne 0) { throw 'Configuration initialization failed.' }
    & node runtime/config.mjs protect $Config
    if ($LASTEXITCODE -ne 0) { throw 'Credential protection failed; the benchmark will not start.' }
    if ($Check) {
        & node runtime/config.mjs check $Config $Task
        exit $LASTEXITCODE
    }
    if (-not (Test-Path -LiteralPath $PythonExe)) { throw 'Run with -Setup first.' }
    & $PythonExe -X utf8 -m harbor.cli.main run --path $taskPath --agent oracle `
        --env microclaw_harbor.environment:WindowsDesktop `
        --environment-kwarg "config_path=$Config" --n-concurrent 1 `
        --jobs-dir (Join-Path $PSScriptRoot 'reports')
    exit $LASTEXITCODE
} finally { Pop-Location }
