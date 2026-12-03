<#
.SYNOPSIS
  Clean offline installer for PenX 1.0 on Windows (creates an isolated virtual environment,
  installs from a local wheelhouse with --no-index, and never modifies unrelated system software).
#>
param(
    [Parameter(Mandatory = $true)]
    [string]$Wheelhouse,
    [string]$InstallDir = "$env:LOCALAPPDATA\PenX",
    [string]$PythonExe = "python"
)

$ErrorActionPreference = "Stop"

if (-not (Test-Path $Wheelhouse)) {
    throw "Wheelhouse folder not found: $Wheelhouse"
}

Write-Host "Installing PenX 1.0 offline into $InstallDir (isolated venv)..."
& $PythonExe -m venv $InstallDir
if ($LASTEXITCODE -ne 0) { throw "Failed to create virtual environment (exit $LASTEXITCODE)" }
$VenvPython = Join-Path $InstallDir "Scripts\python.exe"
$VenvPenx   = Join-Path $InstallDir "Scripts\penx.exe"

& $VenvPython -m pip install --no-index --find-links $Wheelhouse penx
if ($LASTEXITCODE -ne 0) { throw "Offline pip install failed (exit $LASTEXITCODE)" }
& $VenvPenx --version
if ($LASTEXITCODE -ne 0) { throw "Installed penx verification failed (exit $LASTEXITCODE)" }
Write-Host "Installed successfully. Run: & `"$VenvPenx`" --help"
Write-Host "Optional: preview .pen file association with & `"$VenvPenx`" install-assoc --dry-run"
