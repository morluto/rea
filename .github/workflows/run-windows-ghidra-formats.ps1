param(
  [switch] $StandardUser,
  [string] $Node,
  [string] $Java,
  [string] $Ghidra,
  [string] $Scratch
)

$ErrorActionPreference = 'Stop'
$repo = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '../..')).Path

if ($StandardUser) {
  $env:TEMP = $Scratch
  $env:TMP = $Scratch
  $env:JAVA_HOME = $Java
  $env:GHIDRA_INSTALL_DIR = $Ghidra
  $env:PATH = "$(Split-Path -Parent $Node);$(Join-Path $Java 'bin');$env:PATH"
  $version = & (Join-Path $Java 'bin/java.exe') -XshowSettings:properties -version 2>&1
  if ($LASTEXITCODE -ne 0 -or ($version -join [Environment]::NewLine) -notmatch '(?m)^\s*java\.specification\.version = 25\s*$') {
    throw 'The standard-user process did not start JDK 25'
  }
  Set-Location -LiteralPath $repo
  & $Node scripts/verify-windows-ghidra-formats.mjs
  exit $LASTEXITCODE
}

$Node = (Get-Command node.exe).Source
$Java = $env:JAVA_HOME_25_X64
$Ghidra = $env:GHIDRA_INSTALL_DIR
$Scratch = Join-Path $env:SystemDrive 'rea-format-proof'
foreach ($path in @($repo, $Ghidra, $Scratch)) {
  $device = [IO.Path]::GetPathRoot($path)
  $volume = Get-Volume -DriveLetter $device.Substring(0, 1)
  if ($volume.FileSystem -ne 'NTFS' -or $volume.DriveType -ne 'Fixed') {
    throw 'The proof requires fixed NTFS storage'
  }
}
if (!(Test-Path -LiteralPath (Join-Path $Java 'bin/javac.exe'))) {
  throw 'JDK 25 must be installed on the Windows runner'
}

$user = 'rea_format_proof'
$password = ConvertTo-SecureString ([Guid]::NewGuid().ToString('N') + 'Aa0!') -AsPlainText -Force
$account = "$env:COMPUTERNAME\$user"
$owner = New-LocalUser -Name $user -Password $password
try {
  $principal = "*$($owner.SID.Value)"
  New-Item -Path $Scratch -ItemType Directory | Out-Null
  & icacls $Scratch /grant "${principal}:(OI)(CI)M"
  if ($LASTEXITCODE -ne 0) { throw 'Failed to grant access to proof scratch' }
  foreach ($path in @($repo, $Ghidra, $Java, (Split-Path -Parent $Node))) {
    & icacls $path /grant "${principal}:(OI)(CI)RX"
    if ($LASTEXITCODE -ne 0) { throw 'Failed to grant read-only proof access' }
  }

  $stdout = Join-Path $Scratch 'stdout.log'
  $stderr = Join-Path $Scratch 'stderr.log'
  $argv = @(
    '-NoLogo', '-NoProfile', '-NonInteractive', '-File', ('"{0}"' -f $PSCommandPath),
    '-StandardUser', '-Node', ('"{0}"' -f $Node), '-Java', ('"{0}"' -f $Java),
    '-Ghidra', ('"{0}"' -f $Ghidra), '-Scratch', ('"{0}"' -f $Scratch)
  )
  $launch = @{
    FilePath = Join-Path $PSHOME 'pwsh.exe'
    Credential = [PSCredential]::new($account, $password)
    LoadUserProfile = $true
    UseNewEnvironment = $true
    WorkingDirectory = $repo
    ArgumentList = $argv
    RedirectStandardOutput = $stdout
    RedirectStandardError = $stderr
    PassThru = $true
    Wait = $true
  }
  $child = Start-Process @launch
  Get-Content -LiteralPath $stdout
  Get-Content -LiteralPath $stderr
  if ($child.ExitCode -ne 0) { throw "Standard-user proof exited $($child.ExitCode)" }
} finally {
  Remove-LocalUser -SID $owner.SID
}
