# Fetch the llama.cpp runtime that the local inference engine (ADR 0417) links
# against, and generate the import libraries the MSVC linker needs.
#
#   powershell -ExecutionPolicy Bypass -File scripts/fetch-llama-runtime.ps1
#   powershell -ExecutionPolicy Bypass -File scripts/fetch-llama-runtime.ps1 -Build b12887
#
# Why this is not `cargo build`'s job: the engine ships as prebuilt DLLs, not as
# source we compile, so there is nothing for CMake to build. And the upstream
# archive contains no `.lib` at all — only `llama.dll` and friends — so the
# import libraries are generated here from the DLL export tables.
#
# Output lands in target/llama-runtime/:
#
#   target/llama-runtime/bin/         the DLLs (resolved at run time)
#   target/llama-runtime/*.lib        import libraries (used at link time)
#   target/llama-runtime/VERSION      the pinned build id
#
# Both directories are build artefacts, so they stay out of the tree.
#
# Re-running is cheap: an existing download is reused, an already-generated
# import library is not rebuilt.

[CmdletBinding()]
param(
    # llama.cpp release build id, e.g. `b12887`. Pinned in one place so the
    # runtime and the bindings in crates/llama-sys cannot drift apart silently.
    [string]$Build = "b12887",

    # Mirror prefix for the GitHub release download. The upstream host is slow
    # from some networks; this prefix is a plain pass-through and can be set to
    # '' to download directly.
    [string]$Mirror = "https://gh-proxy.com"
)

$ErrorActionPreference = 'Stop'

$repoRoot = Split-Path -Parent $PSScriptRoot
$runtimeRoot = Join-Path $repoRoot 'target\llama-runtime'
$binDir = Join-Path $runtimeRoot 'bin'
$zipPath = Join-Path $runtimeRoot 'llama-runtime.zip'
$versionFile = Join-Path $runtimeRoot 'VERSION'

function Fail([string]$message) {
    Write-Host "  FAIL $message" -ForegroundColor Red
    exit 1
}

function Step([string]$message) {
    Write-Host "==> $message"
}

# ---------------------------------------------------------------------------
# Locate the MSVC tools we need (dumpbin for exports, lib for import libraries)
# ---------------------------------------------------------------------------

function Find-MsvcTool([string]$name) {
    $vswhere = Join-Path ${env:ProgramFiles(x86)} 'Microsoft Visual Studio\Installer\vswhere.exe'
    if (-not (Test-Path $vswhere)) { return $null }
    $vsPath = & $vswhere -latest -products * -property installationPath 2>$null
    if (-not $vsPath) { return $null }
    $found = Get-ChildItem (Join-Path $vsPath 'VC\Tools\MSVC') -Directory -ErrorAction SilentlyContinue |
        Sort-Object Name -Descending |
        ForEach-Object { Join-Path $_.FullName "bin\Hostx64\x64\$name.exe" } |
        Where-Object { Test-Path $_ } |
        Select-Object -First 1
    return $found
}

$dumpbin = Find-MsvcTool 'dumpbin'
$lib = Find-MsvcTool 'lib'
if (-not $dumpbin -or -not $lib) {
    Fail "MSVC tools not found (need dumpbin.exe and lib.exe). Install Visual Studio with the C++ workload."
}

# ---------------------------------------------------------------------------
# Download
# ---------------------------------------------------------------------------

New-Item -ItemType Directory -Force -Path $binDir | Out-Null

$alreadyFetched = (Test-Path $versionFile) -and
                  ((Get-Content $versionFile -Raw).Trim() -eq $Build) -and
                  (Test-Path (Join-Path $binDir 'llama.dll'))

if ($alreadyFetched) {
    Step "llama.cpp $Build already present in target/llama-runtime/bin"
}
else {
    $asset = "llama-$Build-bin-win-cpu-x64.zip"
    $url = if ($Mirror) { "$Mirror/https://github.com/ggml-org/llama.cpp/releases/download/$Build/$asset" }
           else { "https://github.com/ggml-org/llama.cpp/releases/download/$Build/$asset" }

    Step "downloading $asset"
    if (-not (Test-Path $zipPath)) {
        # -C - resumes: the mirror answers with 206 and the transfer survives the
        # flaky links this has to work over. Without it a 25 MB download that
        # stalls at 80% starts over.
        for ($attempt = 1; $attempt -le 20; $attempt++) {
            & curl.exe -L -C - --max-time 60 --connect-timeout 15 -s -o $zipPath $url
            $code = $LASTEXITCODE
            $size = if (Test-Path $zipPath) { (Get-Item $zipPath).Length } else { 0 }
            Write-Host "    attempt $attempt : $([int]($size/1MB)) MB"
            # 33 = server does not support Range on a fresh file; treat as fatal
            if ($code -eq 33) { break }
            if ($code -eq 0) { break }
        }
    }
    if (-not (Test-Path $zipPath)) { Fail "download failed: $url" }

    Step "extracting"
    Expand-Archive -Path $zipPath -DestinationPath $binDir -Force
    if (-not (Test-Path (Join-Path $binDir 'llama.dll'))) {
        Fail "llama.dll missing after extraction; the archive layout changed"
    }
    Set-Content -Path $versionFile -Value $Build -NoNewline
    Remove-Item $zipPath -Force -ErrorAction SilentlyContinue
}

# ---------------------------------------------------------------------------
# Generate import libraries from the export tables
#
# The upstream archive ships DLLs only. Without these .lib files the linker
# fails with LNK1181 and no amount of Cargo configuration fixes it.
# ---------------------------------------------------------------------------

foreach ($dll in @('llama', 'ggml')) {
    $dllPath = Join-Path $binDir "$dll.dll"
    $libPath = Join-Path $runtimeRoot "$dll.lib"
    if (-not (Test-Path $dllPath)) { Fail "$dll.dll not found in $binDir" }
    if (Test-Path $libPath) {
        Write-Host "  OK   $dll.lib already generated"
        continue
    }

    Step "generating $dll.lib from $dll.dll exports"
    # Export rows look like:  `  42   2A 00012345 llama_model_free`
    # The symbol is the LAST whitespace-separated column — splitting on the
    # third column instead yields the RVA and produces a useless .def.
    $symbols = & $dumpbin /exports $dllPath 2>&1 |
        Select-String -Pattern '^\s+\d+\s+[0-9A-F]+\s+[0-9A-F]+\s+\S+$' |
        ForEach-Object { ($_.Line.Trim() -split '\s+')[-1] } |
        Where-Object { $_ -match '^[A-Za-z_][A-Za-z0-9_]*$' -and $_ -match "^$dll" } |
        Sort-Object -Unique

    if (-not $symbols -or $symbols.Count -eq 0) {
        Fail "no C exports found in $dll.dll"
    }

    $defPath = Join-Path $runtimeRoot "$dll.def"
    $defLines = @("LIBRARY $dll.dll", 'EXPORTS') + ($symbols | ForEach-Object { "  $_" })
    # Import libraries and .def files are ASCII by construction (C identifiers).
    $defLines -join "`r`n" | Set-Content -Path $defPath -Encoding ascii

    & $lib /DEF:"$defPath" /MACHINE:X64 /OUT:"$libPath" | Out-Null
    if ($LASTEXITCODE -ne 0) { Fail "lib.exe failed for $dll.dll" }
    Remove-Item $defPath -Force -ErrorAction SilentlyContinue
    Write-Host "  OK   $dll.lib ($($symbols.Count) symbols)"
}

Step "done"
Write-Host "  runtime : $binDir"
Write-Host "  build   : $Build"
Write-Host ""
Write-Host "Rebuild with the runtime on PATH, or set LLAMA_SYS_LINK_DIR=$runtimeRoot"

# Copy the runtime into the desktop resources tree so electron-builder picks
# it up via extraResources. The bundle layout is `resources/llama/llama.dll`
# and friends, matching DEFAULT_RUNTIME_RELPATH in local_inference.rs.
$resourcesLlama = Join-Path $repoRoot 'apps\desktop\resources\llama'
# llama.cpp loads its ggml backends (ggml-cpu-*.dll, ggml-rpc.dll) by name at
# runtime. Staging only llama.dll/ggml.dll/ggml-base.dll makes LoadLibrary fail
# with error 126 on a clean bundle, so stage every DLL in the runtime bin dir.
Step "staging for packaging"
New-Item -ItemType Directory -Path $resourcesLlama -Force | Out-Null
foreach ($dll in Get-ChildItem -Path $binDir -Filter '*.dll' -File) {
    Copy-Item $dll.FullName -Destination $resourcesLlama -Force
    Write-Host "  staged $($dll.Name)"
}
Write-Host "  staged: $resourcesLlama"
