<#
.SYNOPSIS
    Builds the ProcureMate Camera Helper Windows executable.

.DESCRIPTION
    Creates an isolated virtualenv, installs the shipped agent dependencies
    plus PyInstaller, and freezes a single-file exe into dist/.

    Run from the agent root (the directory containing pyproject.toml):

        installer\windows\build.ps1

    Output: dist\ProcureMateCameraHelper\ProcureMateCameraHelper.exe

    The produced exe is UNSIGNED. Signing it with the org's code-signing
    certificate is a separate post-build step (see the TODO near the end) and
    is required before the binary is distributed to users (SmartScreen will
    otherwise warn).
#>
[CmdletBinding()]
param(
    # Skip recreating the venv if it already exists (faster iterative builds).
    [switch]$NoClean
)

$ErrorActionPreference = "Stop"

# Resolve the agent root (two levels up from installer\windows\) so the script
# works regardless of the caller's current directory.
$AgentRoot = (Resolve-Path (Join-Path $PSScriptRoot "..\..")).Path
Set-Location $AgentRoot
Write-Host "Building from $AgentRoot"

$VenvDir = Join-Path $AgentRoot ".venv-build"
$Python = Join-Path $VenvDir "Scripts\python.exe"

if ((Test-Path $VenvDir) -and -not $NoClean) {
    Write-Host "Removing existing build venv..."
    Remove-Item -Recurse -Force $VenvDir
}

if (-not (Test-Path $Python)) {
    # The agent pins requires-python >=3.10,<3.13, so the build interpreter must
    # be 3.10-3.12. Prefer the py launcher's 3.12 (newer machines default to a
    # 3.13+ `python`, which can't `pip install -e` the agent). Fall back to a
    # bare `python` only if the launcher / 3.12 isn't available.
    $Bootstrap = "python"
    $BootstrapArgs = @()
    if (Get-Command py -ErrorAction SilentlyContinue) {
        if ((& py -0p) -match "3\.12") {
            $Bootstrap = "py"
            $BootstrapArgs = @("-3.12")
        }
    }
    Write-Host "Creating build venv with: $Bootstrap $($BootstrapArgs -join ' ')"
    & $Bootstrap @BootstrapArgs -m venv $VenvDir
    if ($LASTEXITCODE -ne 0) { throw "virtualenv creation failed (exit $LASTEXITCODE)" }
}

# Fail early with a clear message if the venv interpreter is out of range.
$PyVer = & $Python -c "import sys;print('%d.%d' % sys.version_info[:2])"
if ($PyVer -notin @("3.10", "3.11", "3.12")) {
    throw "Build venv is Python $PyVer; the agent requires 3.10-3.12. Install Python 3.12 and re-run."
}
Write-Host "Build interpreter: Python $PyVer"

$AgentVersion = & $Python -c "from procuremate_agent.version import __version__; print(__version__)"
if ($env:GITHUB_REF_TYPE -eq "tag" -and $env:GITHUB_REF_NAME -ne "agent-v$AgentVersion") {
    throw "Release tag $env:GITHUB_REF_NAME does not match agent-v$AgentVersion"
}
& $Python -m procuremate_agent.version --write-windows-resource "installer\windows\version_info.txt"
if ($LASTEXITCODE -ne 0) { throw "Windows version metadata generation failed (exit $LASTEXITCODE)" }

# pip/PyInstaller write progress + warnings to stderr; under
# $ErrorActionPreference='Stop' a stderr line can surface as a terminating
# NativeCommandError even on success. Gate on $LASTEXITCODE instead.
$ErrorActionPreference = "Continue"

Write-Host "Installing agent + PyInstaller..."
# Prefer the hash-pinned lockfile, matching what macos/build.sh and linux/build.sh
# already did. Without this branch Windows was the one platform whose local builds
# came from unpinned ranges — i.e. not reproducible, and not the same dependency
# set CI ships.
$Lock = Join-Path $AgentRoot "requirements-windows.lock"
if (Test-Path $Lock) {
    Write-Host "Using hash-verified lockfile: $Lock"
    & $Python -m pip install --require-hashes -r $Lock
    if ($LASTEXITCODE -ne 0) { throw "locked dependency install failed (exit $LASTEXITCODE)" }
    & $Python -m pip install -e . --no-deps --no-build-isolation
    if ($LASTEXITCODE -ne 0) { throw "agent install failed (exit $LASTEXITCODE)" }
} elseif ($env:REQUIRE_LOCKFILE) {
    throw "REQUIRE_LOCKFILE is set but $Lock is missing. Run the 'Agent Lock' workflow and merge the lockfiles first."
} else {
    Write-Warning "$Lock not found - installing from unpinned ranges (local build)."
    & $Python -m pip install -e ".[build]"
    if ($LASTEXITCODE -ne 0) { throw "dependency install failed (exit $LASTEXITCODE)" }
}

Write-Host "Running PyInstaller..."
& $Python -m PyInstaller --noconfirm "installer\windows\procuremate-agent.spec"
if ($LASTEXITCODE -ne 0) { throw "PyInstaller failed (exit $LASTEXITCODE)" }

$ErrorActionPreference = "Stop"

$Exe = Join-Path $AgentRoot "dist\ProcureMateCameraHelper\ProcureMateCameraHelper.exe"
if (-not (Test-Path $Exe)) {
    throw "Build did not produce $Exe"
}
Write-Host "Built: $Exe"

# --- compile the installer ----------------------------------------------------
# ISCC is Inno Setup's compiler. Absent locally, the raw exe is still in dist\,
# so a developer build is not blocked — but CI must produce the real installer.
$Iscc = Get-Command ISCC.exe -ErrorAction SilentlyContinue
if (-not $Iscc) {
    foreach ($candidate in @(
        "$env:LOCALAPPDATA\Programs\Inno Setup 6\ISCC.exe",
        "${env:ProgramFiles(x86)}\Inno Setup 6\ISCC.exe",
        "$env:ProgramFiles\Inno Setup 6\ISCC.exe"
    )) {
        if (Test-Path $candidate) { $Iscc = $candidate; break }
    }
} else {
    $Iscc = $Iscc.Source
}

if ($Iscc) {
    Write-Host "Compiling installer with $Iscc ..."
    & $Iscc "/DAppVersion=$AgentVersion" "installer\windows\procuremate-agent.iss"
    if ($LASTEXITCODE -ne 0) { throw "Inno Setup compilation failed (exit $LASTEXITCODE)" }
    $Setup = Join-Path $AgentRoot "dist\ProcureMateCameraHelper-Setup.exe"
    if (-not (Test-Path $Setup)) { throw "ISCC reported success but $Setup is missing" }
    Write-Host "Installer: $Setup"
} elseif ($env:REQUIRE_INSTALLER) {
    throw "Inno Setup (ISCC.exe) not found and REQUIRE_INSTALLER is set. Install it: winget install JRSoftware.InnoSetup"
} else {
    Write-Warning "Inno Setup (ISCC.exe) not found - skipping installer build."
    Write-Warning "Install it with: winget install JRSoftware.InnoSetup"
}

# Standalone builds are local developer builds; nothing publishes them.
# For a signed local build, sign BOTH the inner exe and the finished Setup exe — a signed
# payload inside an unsigned installer still shows the user an unknown-publisher
# SmartScreen warning.

Write-Host "Done. Remaining: sign + package + publish (see README)."
