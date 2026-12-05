# One-click build: desktop app + native MXC resources -> portable zip -> installer exe
param(
    [ValidateSet('2026.11.13')]
    [string]$OpenClawVersion = '2026.11.13',
    [ValidateSet('zlib', 'lzma')]
    [string]$SetupCompression = 'zlib',
    [ValidateSet('Optimal', 'Fastest', 'NoCompression')]
    [string]$PortableCompression = 'Fastest',
    [switch]$IncludeInstallerZip,
    [switch]$Rebuild
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"
$buildTimer = [Diagnostics.Stopwatch]::StartNew()

# Force UTF-8 so child-process output isn't garbled (e.g. 'ΓÇó' instead of '•').
$OutputEncoding = [System.Text.UTF8Encoding]::new()
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new()
[Console]::InputEncoding  = [System.Text.UTF8Encoding]::new()
$env:PYTHONIOENCODING = 'utf-8'

$root = Split-Path -Parent $MyInvocation.MyCommand.Path

. "$root\scripts\windows\build-timing.ps1"
Start-BuildTiming -Timer $buildTimer

trap {
    Write-BuildTimingSummary -Status failed
    break
}

function Invoke-BuildCache {
    param([string[]]$Arguments)

    $cachePython = "$root\.venv\Scripts\python.exe"
    if (-not (Test-Path $cachePython)) { $cachePython = 'python' }
    $result = & $cachePython "$root\scripts\build_cache.py" @Arguments
    if ($LASTEXITCODE -ne 0) { throw "Build cache command failed: $Arguments" }
    if ($result) { return ($result | ConvertFrom-Json) }
}

function Get-BuildCache {
    param([string]$Stage, [string[]]$Context = @(), [string[]]$ExtraInputs = @(), [switch]$Disabled)

    $cachePythonAvailable = Test-Path "$root\.venv\Scripts\python.exe"
    if (-not $cachePythonAvailable) {
        $pythonCommand = Get-Command python -ErrorAction SilentlyContinue
        $cachePythonAvailable = $pythonCommand -and $pythonCommand.Source -notlike '*\WindowsApps\python.exe'
    }
    if ($Disabled -or -not $cachePythonAvailable) {
        Write-Host "  Cache disabled: $Stage (build environment requires rebuilding)" -ForegroundColor DarkGray
        return [pscustomobject]@{ stage = $Stage; key = $null; hit = $false }
    }
    $arguments = @('probe', '--root', $root, '--stage', $Stage)
    foreach ($value in $Context) {
        $arguments += '--context=' + [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($value))
    }
    foreach ($path in $ExtraInputs) { $arguments += "--extra-input=$path" }
    if ($Rebuild) { $arguments += '--rebuild' }
    $cache = Invoke-BuildCache -Arguments $arguments
    if ($cache.hit) {
        Write-Host "  Cache hit: $Stage (input/output content verified)" -ForegroundColor Green
    } else {
        Write-Host "  Cache miss: $Stage ($($cache.reason))" -ForegroundColor DarkGray
    }
    Write-Host ("  Cache timing: {0}: inputs {1:F2}s, lookup/output verification {2:F2}s" -f `
        $Stage, $cache.timings.inputs, $cache.timings.verification) -ForegroundColor DarkGray
    return $cache
}

function Save-BuildCache {
    param($Cache)

    if (-not $Cache.key) { return }
    Invoke-BuildCache -Arguments @('save', '--root', $root, '--stage', $Cache.stage, '--key', $Cache.key)
}

function Get-FileSetId {
    param(
        [Parameter(Mandatory = $true)][System.IO.FileInfo[]]$Files,
        [Parameter(Mandatory = $true)][string]$BasePath
    )

    $entries = $Files | Sort-Object FullName | ForEach-Object {
        $relativePath = $_.FullName.Substring($BasePath.Length).TrimStart('\').Replace('\', '/')
        $fileHash = (Get-FileHash $_.FullName -Algorithm SHA256).Hash.ToLowerInvariant()
        "$relativePath|$($_.Length)|$fileHash"
    }
    $bytes = [Text.Encoding]::UTF8.GetBytes(($entries -join "`n"))
    $hasher = [Security.Cryptography.SHA256]::Create()
    try {
        $hash = $hasher.ComputeHash($bytes)
        return ([BitConverter]::ToString($hash)).Replace('-', '').ToLowerInvariant()
    } finally {
        $hasher.Dispose()
    }
}

. "$root\scripts\windows\npm-registry.ps1"
Invoke-WithMicroClawNpmRegistry -DefaultConfigPath "$root\deployer\assets\npm-registry.json" -Operation {
param([string]$buildRegistry)

Start-BuildStage 'Preflight: resolve Node.js'
. "$root\scripts\windows\node-runtime.ps1"

# Prefer a supported standard MSI install, then the legacy zip and PATH.
$nodeCandidates = @(
    "$env:ProgramFiles\nodejs",
    "$env:LOCALAPPDATA\Programs\nodejs",
    "$env:USERPROFILE\.openclaw-node"
)
$nodeFound = $false
foreach ($candidate in $nodeCandidates) {
    if (Test-Path "$candidate\node.exe") {
        $version = & "$candidate\node.exe" --version
        if ($LASTEXITCODE -ne 0 -or -not (Test-SupportedNodeVersion $version)) {
            Write-Host "  Skipping unsupported Node: $candidate ($version)" -ForegroundColor Yellow
            continue
        }
        $env:PATH = "$candidate;$env:PATH"
        Write-Host "  Using Node: $candidate ($version)"
        $nodeFound = $true
        break
    }
}
if (-not $nodeFound) {
    # Fall back to whatever node.exe is already on PATH (e.g. nvm, chocolatey,
    # winget shims, or a non-standard install). Many dev machines keep node
    # outside the three "standard" locations above, and after an uninstall the
    # MSI directory is gone — but a system-wide node may still be available.
    $nodeCmd = Get-Command node.exe -ErrorAction SilentlyContinue
    if ($nodeCmd) {
        $nodeDir = Split-Path -Parent $nodeCmd.Source
        $version = & $nodeCmd.Source --version
        if ($LASTEXITCODE -eq 0 -and (Test-SupportedNodeVersion $version)) {
            Write-Host "  Using Node from PATH: $nodeDir ($version)"
            $nodeFound = $true
        }
    }
}
if (-not $nodeFound) {
    Write-Host "  ERROR: supported node.exe not found in any of:" -ForegroundColor Red
    foreach ($candidate in $nodeCandidates) { Write-Host "    - $candidate" -ForegroundColor Red }
    Write-Host "    - PATH (Get-Command node.exe)" -ForegroundColor Red
    Write-Host "  OpenClaw $OpenClawVersion requires Node.js >=24.16.0 <25 || >=26.1.0." -ForegroundColor Red
    Write-Host "  Install Node.js 26 (https://nodejs.org/) and re-run build.ps1." -ForegroundColor Red
    Write-BuildTimingSummary -Status failed
    exit 1
}

Start-BuildStage 'Preflight: initialize OpenClaw source'
$windowsNodeSharedProject = "$root\third_party\openclaw-windows-node\source\src\OpenClaw.Shared\OpenClaw.Shared.csproj"
if (-not (Test-Path $windowsNodeSharedProject)) {
    Write-Host "  Initializing pinned OpenClaw Windows Node source..." -ForegroundColor Yellow
    git -C $root submodule update --init --recursive -- third_party/openclaw-windows-node/source
    if ($LASTEXITCODE -ne 0 -or -not (Test-Path $windowsNodeSharedProject)) {
        Write-Host "  ERROR: unable to initialize the pinned OpenClaw Windows Node submodule" -ForegroundColor Red
        Write-BuildTimingSummary -Status failed
        exit 1
    }
}

# Bootstrap desktop dependencies before preparing the native and plugin resources.
Start-BuildStage 'Preflight: desktop dependencies'
Push-Location "$root\desktop"
try {
    $needsNpmInstall = -not (Test-Path "$root\desktop\node_modules")
    if (-not $needsNpmInstall) {
        $prev = $ErrorActionPreference
        $ErrorActionPreference = "Continue"
        npm ls --depth=0 *> $null
        $npmLsExit = $LASTEXITCODE
        $ErrorActionPreference = $prev
        if ($npmLsExit -ne 0) {
            $needsNpmInstall = $true
            Write-Host "  desktop dependencies are incomplete — running 'npm install'..." -ForegroundColor Yellow
        }
    } else {
        Write-Host "  desktop\node_modules not found — running 'npm install'..." -ForegroundColor Yellow
    }

    if ($needsNpmInstall) {
        $prev = $ErrorActionPreference
        $ErrorActionPreference = "Continue"
        npm install 2>&1 | ForEach-Object { Write-Host "  $_" }
        $ErrorActionPreference = $prev
        if ($LASTEXITCODE -ne 0) {
            Write-Host "  ERROR: npm install failed" -ForegroundColor Red
            Write-BuildTimingSummary -Status failed
            exit 1
        }
    }
} finally {
    Pop-Location
}

# -- Step 1: Build native security helpers --
Start-BuildStage 'Step 1/7: check native cache'
Write-Host "`n=== Step 1/7: Build security helpers ===" -ForegroundColor Cyan
$nativeContext = @(
    $buildRegistry,
    (& node --version),
    (& dotnet --info | Out-String),
    (& git -C "$root\third_party\openclaw-windows-node\source" rev-parse HEAD)
)
if ($LASTEXITCODE -ne 0) { throw 'Unable to verify pinned Windows Node revision' }
$nativeCache = Get-BuildCache -Stage native -Context $nativeContext `
    -ExtraInputs @((Get-Command node.exe).Source, (Get-Command dotnet.exe).Source)
Start-BuildStage 'Step 1/7: prepare packaged resources'
if (-not $nativeCache.hit) {
    Push-Location "$root\desktop"
    try {
        $resourceRegistryUri = [Uri]$buildRegistry
        Write-Host ("  OpenClaw resource npm registry: {0}://{1}" -f `
            $resourceRegistryUri.Scheme, $resourceRegistryUri.Authority)
        npm run prepare-packaged-resources
        if ($LASTEXITCODE -ne 0) {
            Write-Host "  ERROR: packaged runtime resource preparation failed" -ForegroundColor Red
            Write-BuildTimingSummary -Status failed
            exit 1
        }
    } finally {
        Pop-Location
    }
    Start-BuildStage 'Step 1/7: save native cache'
    Save-BuildCache -Cache $nativeCache
}

Start-BuildStage 'Preflight: verify core resource target'
& node "$root\desktop\scripts\openclaw-resource.mjs" $OpenClawVersion
if ($LASTEXITCODE -ne 0) { throw 'Packaged OpenClaw resources do not match the installer target' }

Start-BuildStage 'Preflight: desktop toolchain context'
$desktopGitHead = ''
$desktopGitDirty = ''
try {
    $rev = (& git -C $root rev-parse --short=7 HEAD 2>$null)
    if ($LASTEXITCODE -eq 0 -and $rev) {
        $desktopGitHead = $rev.Trim()
        $porcelain = (& git -C $root status --porcelain --untracked-files=no 2>$null)
        if ($LASTEXITCODE -eq 0 -and $porcelain) { $desktopGitDirty = 'dirty' }
    }
} catch { }
$desktopContext = @((& node --version), (& npm --version), $PSVersionTable.PSVersion.ToString(), $buildRegistry, $desktopGitHead, $desktopGitDirty)
$signingConfigured = [bool]($env:CSC_LINK -or $env:WIN_CSC_LINK -or $env:CSC_NAME -or
    $env:WIN_CSC_SUBJECT_NAME -or $env:WIN_CSC_SHA1 -or $env:TRUSTED_SIGNING_ENDPOINT -or
    $env:TRUSTED_SIGNING_ACCOUNT -or $env:TRUSTED_SIGNING_PROFILE)
Start-BuildStage 'Preflight: check desktop cache'
$desktopCache = Get-BuildCache -Stage desktop -Context $desktopContext `
    -ExtraInputs @((Get-Command node.exe).Source) -Disabled:$signingConfigured

# -- Step 2: Clean dist/ to prevent stale TypeScript output --
Start-BuildStage 'Step 2/7: clean stale build artifacts'
Write-Host "`n=== Step 2/7: Clean stale build artifacts ===" -ForegroundColor Cyan
$distDir = "$root\desktop\dist"
if (-not $desktopCache.hit -and (Test-Path $distDir)) {
    Remove-Item "$distDir\*.js" -Force -ErrorAction SilentlyContinue
    Remove-Item "$distDir\*.js.map" -Force -ErrorAction SilentlyContinue
    Remove-Item "$distDir\build-info.json" -Force -ErrorAction SilentlyContinue
    Write-Host "  Cleaned desktop\dist\"
}

# Ensure top-level dist/ exists for the build archives.
$outDist = "$root\dist"
if (-not (Test-Path $outDist)) {
    New-Item -ItemType Directory -Path $outDist -Force | Out-Null
    Write-Host "  Created $outDist"
}

# -- Step 3: Build & pack desktop --
Start-BuildStage 'Step 3/7: build and pack desktop'
Write-Host "`n=== Step 3/7: Build & pack desktop ===" -ForegroundColor Cyan
if (-not $desktopCache.hit) {
    Push-Location "$root\desktop"
    try {
        $prev = $ErrorActionPreference
        $ErrorActionPreference = "Continue"
        npm run pack:prepared 2>&1 | ForEach-Object { Write-Host "  $_" }
        $ErrorActionPreference = $prev
        if ($LASTEXITCODE -ne 0) {
            Write-Host "  ERROR: desktop build failed" -ForegroundColor Red
            Write-BuildTimingSummary -Status failed
            exit 1
        }
    } finally {
        Pop-Location
    }
}

# -- Verify: ensure packed asar contains freshly compiled code --
$desktopAsar = "$root\desktop\release\win-unpacked\resources\app.asar"
if (Test-Path $desktopAsar) {
    $asarAge = (Get-Item $desktopAsar).LastWriteTime
    $srcAge  = (Get-ChildItem "$root\desktop\src\*.ts" | Sort-Object LastWriteTime -Descending | Select-Object -First 1).LastWriteTime
    if ($asarAge -lt $srcAge) {
        Write-Host "  WARNING: app.asar is older than source - possible stale build!" -ForegroundColor Yellow
    } else {
        Write-Host "  Verified: app.asar is newer than source files" -ForegroundColor Green
    }
}
& node "$root\desktop\scripts\openclaw-resource.mjs" $OpenClawVersion "$root\desktop\release\win-unpacked\resources"
if ($LASTEXITCODE -ne 0) { throw 'Packed desktop OpenClaw resources do not match the installer target' }
Start-BuildStage 'Step 3/7: save desktop cache'
if (-not $desktopCache.hit) { Save-BuildCache -Cache $desktopCache }

# Step 4: Create portable zip
Start-BuildStage 'Step 4/7: check portable cache'
Write-Host "`n=== Step 4/7: Create portable zip ===" -ForegroundColor Cyan
$zipPath = "$root\dist\microclaw-portable.zip"
$portableContext = $desktopContext + @($PortableCompression)
$portableCache = Get-BuildCache -Stage portable -Context $portableContext

function New-BuildArchive {
    param([string]$SourceDirectory, [string]$Destination, [string]$Compression)

    Add-Type -AssemblyName System.IO.Compression.FileSystem
    $paths = @($SourceDirectory, $Destination) | ForEach-Object {
        $absolute = [IO.Path]::GetFullPath($_)
        if ([Environment]::OSVersion.Platform -ne [PlatformID]::Win32NT -or $absolute.StartsWith('\\?\')) {
            $absolute
        } elseif ($absolute.StartsWith('\\')) {
            '\\?\UNC\' + $absolute.Substring(2)
        } else {
            '\\?\' + $absolute
        }
    }
    $level = [Enum]::Parse([IO.Compression.CompressionLevel], $Compression)
    [IO.Compression.ZipFile]::CreateFromDirectory($paths[0], $paths[1], $level, $false)
}

Start-BuildStage 'Step 4/7: create portable zip'
if (-not $portableCache.hit) {
    if (Test-Path $zipPath) { Remove-Item $zipPath -Force }
    New-BuildArchive -SourceDirectory "$root\desktop\release\win-unpacked" `
        -Destination $zipPath -Compression $PortableCompression
    Start-BuildStage 'Step 4/7: save portable cache'
    Save-BuildCache -Cache $portableCache
}
$zipSizeMB = [math]::Round((Get-Item $zipPath).Length / 1MB, 1)
Write-Host "  -> $zipPath  ${zipSizeMB} MB"
Write-Host "  Portable compression: $PortableCompression" -ForegroundColor DarkGray

# Build identity consumed by repeat-install fast paths. It is generated before
# PyInstaller so the onedir bundle carries the identity of every managed input.
Start-BuildStage 'Step 4/7: generate install manifest'
$manifestPath = "$root\dist\install-manifest.json"
$skillsFiles = @(Get-ChildItem "$root\skills" -File -Recurse)
$installerIdentityFiles = @(
    Get-Item "$root\deploy.py"
    Get-Item "$root\MicroClawDeployer.spec"
    Get-Item "$root\requirements.txt"
    Get-Item "$root\desktop\src\openclaw-state-owner-compat.mjs"
    Get-ChildItem "$root\deployer" -File -Recurse |
        Where-Object { $_.FullName -notmatch '\\(__pycache__|logs)\\' }
    Get-ChildItem "$root\scripts" -File -Recurse
)
$versionSource = Get-Content "$root\deployer\openclaw_version.py" -Raw
if ($versionSource -notmatch 'OPENCLAW_TARGET_VERSION\s*=\s*"([^"]+)"') {
    Write-Host "  ERROR: could not resolve OPENCLAW_TARGET_VERSION" -ForegroundColor Red
    Write-BuildTimingSummary -Status failed
    exit 1
}
$installManifest = [ordered]@{
    schema = 2
    desktopArchiveSha256 = (Get-FileHash $zipPath -Algorithm SHA256).Hash.ToLowerInvariant()
    installerBundleId = Get-FileSetId -Files $installerIdentityFiles -BasePath $root
    managedSkillsId = Get-FileSetId -Files $skillsFiles -BasePath "$root\skills"
    openClawVersion = $OpenClawVersion
    mxcSchema = 1
    npmRegistry = $buildRegistry
}
$installManifest | ConvertTo-Json | Set-Content $manifestPath -Encoding utf8
Write-Host "  Install manifest: $manifestPath" -ForegroundColor DarkGray

# Step 5: Build installer (onedir mode to avoid WDAC blocking DLLs from temp)
Start-BuildStage 'Step 5/7: Python dependencies'
Write-Host "`n=== Step 5/7: Build installer ===" -ForegroundColor Cyan
Push-Location $root
$installerBuilt = $false

# --- Ensure Python dependencies are installed (like npm install for Node) ---
$uvCmd = Get-Command uv -ErrorAction SilentlyContinue
if ($uvCmd) {
    $uvUsable = $false
    try {
        $uvVersion = & $uvCmd.Source --version
        $uvUsable = $LASTEXITCODE -eq 0 -and $uvVersion -match '^uv '
    } catch [System.Management.Automation.ApplicationFailedException] {
        Write-Host "  WARNING: uv launch failed: $($_.Exception.Message)" -ForegroundColor Yellow
    }
    if (-not $uvUsable) {
        Write-Host "  WARNING: uv is unavailable; using the Python/pip build strategies." -ForegroundColor Yellow
        $uvCmd = $null
    }
}
$hasUvProject = $false
if ($uvCmd -and (Test-Path "$root\pyproject.toml")) {
    $hasUvProject = [bool](Select-String -Path "$root\pyproject.toml" -Pattern '^\s*\[project\]\s*$')
}
if ($hasUvProject) {
    # uv manages .venv automatically for installable projects.
    if (-not (Test-Path "$root\.venv\Scripts\pyinstaller.exe")) {
        Write-Host "  Python deps not found — running 'uv sync'..." -ForegroundColor Yellow
        $previousPreference = $ErrorActionPreference
        $ErrorActionPreference = "Continue"
        & $uvCmd.Source sync 2>&1 | ForEach-Object { Write-Host "  $_" }
        $uvExitCode = $LASTEXITCODE
        $ErrorActionPreference = $previousPreference
        if ($uvExitCode -ne 0) {
            Write-Host "  WARNING: uv sync failed" -ForegroundColor Yellow
        }
    }
} elseif ($uvCmd) {
    # This repository declares Python dependencies in requirements.txt.
    if (-not (Test-Path "$root\.venv\Scripts\pyinstaller.exe")) {
        $venvPython = "$root\.venv\Scripts\python.exe"
        $venvReady = Test-Path $venvPython
        if (-not $venvReady) {
            Write-Host "  Python environment not found — running 'uv venv --python 3.12'..." -ForegroundColor Yellow
            & $uvCmd.Source venv --python 3.12 "$root\.venv"
            $venvReady = $LASTEXITCODE -eq 0 -and (Test-Path $venvPython)
        }
        if ($venvReady) {
            Write-Host "  Python deps not found — running 'uv pip install -r requirements.txt'..." -ForegroundColor Yellow
            & $uvCmd.Source pip install --python $venvPython -r "$root\requirements.txt"
        }
        if (-not $venvReady -or $LASTEXITCODE -ne 0 -or
            -not (Test-Path "$root\.venv\Scripts\pyinstaller.exe")) {
            Write-Host "  WARNING: uv dependency installation failed" -ForegroundColor Yellow
        }
    }
} else {
    # This repository keeps runtime/build dependencies in requirements.txt;
    # pyproject.toml only configures Ruff and is not an installable uv project.
    $previousPreference = $ErrorActionPreference
    $ErrorActionPreference = "Continue"
    python -c "import PyInstaller" *> $null
    $pythonHasPyInstaller = $LASTEXITCODE -eq 0
    $ErrorActionPreference = $previousPreference
    if (-not (Test-Path "$root\.venv\Scripts\pyinstaller.exe") -and
        -not (Get-Command pyinstaller -ErrorAction SilentlyContinue) -and
        -not $pythonHasPyInstaller) {
        Write-Host "  Python deps not found — running 'pip install -r requirements.txt'..." -ForegroundColor Yellow
        $previousPreference = $ErrorActionPreference
        $ErrorActionPreference = "Continue"
        python -m pip install -r "$root\requirements.txt" 2>&1 | ForEach-Object { Write-Host "  $_" }
        $pipExitCode = $LASTEXITCODE
        $ErrorActionPreference = $previousPreference
        if ($pipExitCode -ne 0) {
            Write-Host "  WARNING: pip install failed" -ForegroundColor Yellow
        }
    }
}

# --- Run PyInstaller ---
Start-BuildStage 'Step 5/7: check installer cache'
$installerCache = Get-BuildCache -Stage installer -Disabled:($hasUvProject -or
    -not (Test-Path "$root\.venv\Scripts\pyinstaller.exe"))
if ($installerCache.hit) { $installerBuilt = $true }
$localInstallerBuilt = $false
Start-BuildStage 'Step 5/7: PyInstaller'
# Strategy 1: `uv run` — uses project .venv with all deps
if (-not $installerBuilt -and $hasUvProject) {
    Write-Host "  Trying: uv run pyinstaller" -ForegroundColor DarkGray
    & $uvCmd.Source run pyinstaller MicroClawDeployer.spec --noconfirm
    if ($LASTEXITCODE -eq 0) { $installerBuilt = $true }
}

# Strategy 2: project-local .venv
if (-not $installerBuilt -and (Test-Path "$root\.venv\Scripts\pyinstaller.exe")) {
    Write-Host "  Trying: .venv\Scripts\pyinstaller.exe" -ForegroundColor DarkGray
    & "$root\.venv\Scripts\pyinstaller.exe" MicroClawDeployer.spec --noconfirm
    if ($LASTEXITCODE -eq 0) {
        $installerBuilt = $true
        $localInstallerBuilt = $true
    }
}

# Strategy 3: pyinstaller on PATH
if (-not $installerBuilt) {
    $pyinstaller = Get-Command pyinstaller -ErrorAction SilentlyContinue |
        Select-Object -ExpandProperty Source
    if ($pyinstaller) {
        Write-Host "  Trying: $pyinstaller" -ForegroundColor DarkGray
        & $pyinstaller MicroClawDeployer.spec --noconfirm
        if ($LASTEXITCODE -eq 0) { $installerBuilt = $true }
    }
}

# Strategy 4: python -m PyInstaller
if (-not $installerBuilt) {
    $pythonCmd = Get-Command python -ErrorAction SilentlyContinue
    $pythonOk  = $false
    if ($pythonCmd) {
        $ver = & python --version 2>&1
        if ($LASTEXITCODE -eq 0 -and $ver -match '^Python ') { $pythonOk = $true }
    }
    if ($pythonOk) {
        Write-Host "  Trying: python -m PyInstaller" -ForegroundColor DarkGray
        python -m PyInstaller MicroClawDeployer.spec --noconfirm
        if ($LASTEXITCODE -eq 0) { $installerBuilt = $true }
    }
}

if (-not $installerBuilt) {
    Write-Host "  ERROR: Could not build installer. All strategies failed." -ForegroundColor Red
    Write-Host "  The .spec file requires both pyinstaller and pywebview." -ForegroundColor Red
    Write-Host "  Recommended: install uv (https://docs.astral.sh/uv/) then run build.ps1 again." -ForegroundColor Yellow
    Write-Host "  Or manually:  pip install -r requirements.txt" -ForegroundColor Yellow
}
Pop-Location

if (-not $installerBuilt) {
    Write-Host "`n=== Build FAILED: installer was not produced ===" -ForegroundColor Red
    Write-Host "  Portable zip was built at: $zipPath" -ForegroundColor Yellow
    Write-Host "  But MicroClawInstaller.exe is missing — end users cannot install." -ForegroundColor Yellow
    Write-BuildTimingSummary -Status failed
    exit 1
}
Start-BuildStage 'Step 5/7: save installer cache'
if (-not $installerCache.hit -and $localInstallerBuilt) { Save-BuildCache -Cache $installerCache }

# Step 6: Pack onedir output into a single distributable zip
Start-BuildStage 'Step 6/7: pack optional installer zip'
Write-Host "`n=== Step 6/7: Pack installer directory ===" -ForegroundColor Cyan
$installerDir = "$root\dist\MicroClawInstaller"
$installerZip = "$root\dist\MicroClawInstaller.zip"
if (-not (Test-Path $installerDir)) {
    Write-Host "  ERROR: installer directory not found at $installerDir" -ForegroundColor Red
    Write-Host "         PyInstaller reported success but produced no output." -ForegroundColor Red
    Write-BuildTimingSummary -Status failed
    exit 1
}
if ($IncludeInstallerZip) {
    if (Test-Path $installerZip) { Remove-Item $installerZip -Force }
    New-BuildArchive -SourceDirectory $installerDir -Destination $installerZip -Compression Optimal
    $instZipSizeMB = [math]::Round((Get-Item $installerZip).Length / 1MB, 1)
    Write-Host "  -> $installerZip  ${instZipSizeMB} MB" -ForegroundColor Green
} else {
    Write-Host "  Skipping optional installer zip; use -IncludeInstallerZip to create or refresh it." -ForegroundColor DarkGray
}

# Step 7: Build the single-exe setup (NSIS self-extractor) and code-sign it.
# This is the ONE file end users download. It extracts the onedir installer to a
# real directory under %LOCALAPPDATA% (not %TEMP%, preserving WDAC safety) and
# auto-launches MicroClawInstaller.exe. Only this stub needs signing to clear
# SmartScreen (it is the only file that carries Mark-of-the-Web on download).
Start-BuildStage 'Step 7/7: resolve NSIS and version'
Write-Host "`n=== Step 7/7: Build single-exe setup + sign ===" -ForegroundColor Cyan
$setupExe = "$root\dist\MicroClawSetup.exe"
$nsiScript = "$root\installer\microclaw-setup.nsi"
$setupIcon = "$root\deployer\assets\microclaw.ico"

# Resolve makensis: PATH first, then common install locations, then the copy
# in electron-builder's legacy or versioned cache (when previously downloaded).
$makensis = $null
$mkCmd = Get-Command makensis -ErrorAction SilentlyContinue
if ($mkCmd) { $makensis = $mkCmd.Source }
if (-not $makensis) {
    $mkCandidates = @(
        "${env:ProgramFiles(x86)}\NSIS\makensis.exe",
        "$env:ProgramFiles\NSIS\makensis.exe"
    )
    $mkCandidates += Get-ChildItem "$env:LOCALAPPDATA\electron-builder\Cache\nsis*" -Recurse -Filter makensis.exe -ErrorAction SilentlyContinue |
        Select-Object -ExpandProperty FullName
    $makensis = $mkCandidates | Where-Object { $_ -and (Test-Path $_) } | Select-Object -First 1
}

if (-not $makensis) {
    Write-Host "  ERROR: makensis (NSIS) not found. Install NSIS 3.x (e.g. 'choco install nsis')." -ForegroundColor Red
    Write-Host "         The onedir installer + zip were still produced." -ForegroundColor Yellow
    Write-BuildTimingSummary -Status failed
    exit 1
}
Write-Host "  Using makensis: $makensis"

# Derive a 4-part version (NSIS VIProductVersion requires X.X.X.X).
$pkgVersion = '0.0.0'
try {
    $pkgVersion = (Get-Content "$root\desktop\package.json" -Raw | ConvertFrom-Json).version
} catch { }
$verParts = @($pkgVersion -split '\.') + @('0','0','0','0')
$version4 = ($verParts[0..3]) -join '.'

# Fingerprint the complete onedir payload. The bootstrapper persists this ID
# only after extraction finishes, allowing subsequent launches of the same
# setup build to reuse the verified-complete staging directory.
Start-BuildStage 'Step 7/7: fingerprint setup payload'
$payloadEntries = Get-ChildItem $installerDir -File -Recurse | Sort-Object FullName | ForEach-Object {
    $relativePath = $_.FullName.Substring($installerDir.Length).TrimStart('\').Replace('\', '/')
    $fileHash = (Get-FileHash $_.FullName -Algorithm SHA256).Hash.ToLowerInvariant()
    "$relativePath|$($_.Length)|$fileHash"
}
$payloadManifest = [Text.Encoding]::UTF8.GetBytes(($payloadEntries -join "`n"))
$payloadHasher = [Security.Cryptography.SHA256]::Create()
try {
    $payloadHash = $payloadHasher.ComputeHash($payloadManifest)
    $payloadId = ([BitConverter]::ToString($payloadHash)).Replace('-', '').ToLowerInvariant()
} finally {
    $payloadHasher.Dispose()
}
Write-Host "  Payload ID: $payloadId" -ForegroundColor DarkGray

Start-BuildStage 'Step 7/7: check setup cache'
$setupCache = Get-BuildCache -Stage setup -Context @($payloadId, $SetupCompression, $version4) `
    -ExtraInputs @((Split-Path -Parent $makensis)) -Disabled:$signingConfigured
Start-BuildStage 'Step 7/7: NSIS compression'
if (-not $setupCache.hit) {
    if (Test-Path $setupExe) { Remove-Item $setupExe -Force }

    $prev = $ErrorActionPreference
    $ErrorActionPreference = "Continue"
    $setupTimer = [Diagnostics.Stopwatch]::StartNew()
    & $makensis `
        "/INPUTCHARSET" `
        "UTF8" `
        "/DPAYLOAD_DIR=$installerDir" `
        "/DOUT_FILE=$setupExe" `
        "/DICON=$setupIcon" `
        "/DVERSION=$version4" `
        "/DPAYLOAD_ID=$payloadId" `
        "/DSETUP_COMPRESSION=$SetupCompression" `
        $nsiScript 2>&1 | ForEach-Object { Write-Host "  $_" }
    $nsisExit = $LASTEXITCODE
    $ErrorActionPreference = $prev
    if ($nsisExit -ne 0 -or -not (Test-Path $setupExe)) {
        Write-Host "  ERROR: makensis failed (exit $nsisExit) — MicroClawSetup.exe not produced." -ForegroundColor Red
        Write-BuildTimingSummary -Status failed
        exit 1
    }
    $setupSizeMB = [math]::Round((Get-Item $setupExe).Length / 1MB, 1)
    Write-Host "  -> $setupExe  ${setupSizeMB} MB" -ForegroundColor Green
    $setupTimer.Stop()
    Write-Host "  Setup compression: $SetupCompression, $([math]::Round($setupTimer.Elapsed.TotalSeconds, 1)) seconds" -ForegroundColor DarkGray
} else {
    Write-Host "  Reusing complete setup EXE; extraction verification still runs." -ForegroundColor DarkGray
}

Start-BuildStage 'Step 7/7: extract setup for verification'
$verificationRoot = [IO.Path]::GetFullPath((Join-Path $root 'build')).TrimEnd('\') + '\'
$verificationDir = [IO.Path]::GetFullPath((Join-Path $verificationRoot ("setup-payload-check-" + [Guid]::NewGuid().ToString('N'))))
if (-not $verificationDir.StartsWith($verificationRoot, [StringComparison]::OrdinalIgnoreCase)) {
    throw "Unsafe setup verification directory: $verificationDir"
}
$verification = Start-Process -FilePath $setupExe -ArgumentList @('/EXTRACT_ONLY', "/D=$verificationDir") -WindowStyle Hidden -Wait -PassThru
if ($verification.ExitCode -ne 0) {
    throw "Final setup extraction failed (exit $($verification.ExitCode))."
}
Start-BuildStage 'Step 7/7: verify extracted payload'
$extractedFiles = @(Get-ChildItem -LiteralPath $verificationDir -File -Recurse |
    Where-Object { $_.FullName -ne (Join-Path $verificationDir '.payload-complete') })
$extractedId = Get-FileSetId -Files $extractedFiles -BasePath $verificationDir
if ($extractedId -ne $payloadId) {
    throw "Final setup payload differs from the verified installer directory."
}
Write-Host "  Verified: final setup extracts the complete current payload without launching installation" -ForegroundColor Green

# Code-sign the setup exe. This is a NO-OP unless Trusted Signing is configured
# (TRUSTED_SIGNING_ENDPOINT/ACCOUNT/PROFILE), so local + PR builds are unchanged.
# Run in a child process using the SAME PowerShell host (the signer calls
# `exit`, which would otherwise terminate this build script).
Start-BuildStage 'Step 7/7: sign setup'
$psHost = (Get-Process -Id $PID).Path
if (-not $psHost) { $psHost = 'powershell' }
& $psHost -NoProfile -File "$root\scripts\windows\sign-artifact.ps1" -Path $setupExe
if ($LASTEXITCODE -ne 0) {
    Write-Host "  ERROR: signing step failed (exit $LASTEXITCODE)." -ForegroundColor Red
    Write-BuildTimingSummary -Status failed
    exit 1
}
Start-BuildStage 'Step 7/7: save setup cache'
Save-BuildCache -Cache $setupCache

Write-Host "`n=== Done ===" -ForegroundColor Green
Write-Host "  Setup (one-exe): $setupExe"
Write-Host "  Installer dir:   $root\dist\MicroClawInstaller\"
if ($IncludeInstallerZip) { Write-Host "  Installer zip:   $installerZip" }
Write-Host "  Portable:        $zipPath"
Write-BuildTimingSummary
}
