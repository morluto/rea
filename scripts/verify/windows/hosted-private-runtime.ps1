# Run the interactive owner verifier on an ephemeral Windows runner. Only the
# fixture directory is writable by its owner; SYSTEM executes the staged copies.
$ErrorActionPreference = 'Stop'
$tag = [guid]::NewGuid().ToString('N').Substring(0, 12)
$stage = (New-Item -ItemType Directory -Path "$env:ProgramFiles\REA-$tag").FullName
$fixtures = (New-Item -ItemType Directory -Path "$stage\fixtures").FullName
$probe = "$stage\process-boundary.exe"
$reader = "$stage\private-runtime-read.ps1"
Copy-Item -LiteralPath '.cache\windows-process-boundary\process-boundary.exe' -Destination $probe
Copy-Item -LiteralPath "$PSScriptRoot\private-runtime-read.ps1" -Destination $reader
$powershell = "$env:SystemRoot\System32\WindowsPowerShell\v1.0\powershell.exe"

function New-ProbeAccount([string] $Role) {
    $name = "rea$Role$tag"
    # net user prompts on passwords over 14 characters.
    $random = [Security.Cryptography.RandomNumberGenerator]::GetBytes(9)
    $password = 'Aa7!' + [Convert]::ToBase64String($random).Substring(0, 10)
    Write-Host "::add-mask::$password"
    & net.exe user $name $password /add | Out-Host
    if ($LASTEXITCODE -ne 0) { throw "Could not create the $Role account." }
    "REA_PROBE_${Role}_NAME=$name" >> $env:GITHUB_ENV
    return [pscredential]::new("$env:COMPUTERNAME\$name", (ConvertTo-SecureString $password -AsPlainText -Force))
}

function Start-ProbeProcess($Credential, $Executable, [string[]] $Arguments) {
    $info = [Diagnostics.ProcessStartInfo]::new()
    $info.FileName = $Executable
    foreach ($argument in $Arguments) { $info.ArgumentList.Add($argument) }
    $info.WorkingDirectory = $stage
    $info.Domain = $env:COMPUTERNAME
    $info.UserName = $Credential.GetNetworkCredential().UserName
    $info.Password = $Credential.Password
    $info.LoadUserProfile = $true
    $info.UseShellExecute = $false
    $info.RedirectStandardInput = $true
    $info.RedirectStandardOutput = $true
    $info.RedirectStandardError = $true
    # Let CreateProcessWithLogonW build the account's own environment.
    return [Diagnostics.Process]::Start($info)
}

$owner = New-ProbeAccount 'OWNER'
$peer = New-ProbeAccount 'PEER'
& icacls.exe $fixtures /grant "$($owner.UserName):(OI)(CI)M"
if ($LASTEXITCODE -ne 0) { throw 'Could not grant the owner a writable fixture parent.' }

$node = (Get-Command node.exe).Source
$verifier = (Resolve-Path 'scripts\verify-windows-private-runtime.mjs').Path
$process = Start-ProbeProcess $owner $node @($verifier, $fixtures, $probe)
$stdout = $process.StandardOutput.ReadToEndAsync()
try {
    # The owner checks its reads and pins the runtime before printing this line.
    do {
        $line = $process.StandardError.ReadLine()
        if ($null -eq $line) { throw "Owner exited before reporting the runtime. $($stdout.GetAwaiter().GetResult())" }
        Write-Host $line
    } until ($line.StartsWith('Runtime: '))
    $stderr = $process.StandardError.ReadToEndAsync()
    $root = $line.Substring('Runtime: '.Length)
    $pattern = '^' + [regex]::Escape($fixtures) + '\\rea-private-access-[A-Za-z0-9]{6}\\parent\\private-[0-9a-f]{32}\z'
    if ($root -notmatch $pattern) { throw 'Owner reported a path outside the expected fixture.' }

    $argsForReader = @('-NoProfile', '-NonInteractive', '-File', $reader, '-Root', $root, '-Probe', $probe)
    $observer = Start-ProbeProcess $peer $powershell $argsForReader
    try {
        $observer.StandardInput.Close()
        $observation = $observer.StandardOutput.ReadToEndAsync()
        $diagnostic = $observer.StandardError.ReadToEndAsync()
        $observer.WaitForExit()
        if ($observer.ExitCode -ne 0) { throw "Peer probe failed: $($diagnostic.Result)" }
        $peerJson = $observation.Result.Trim()
    } finally {
        $observer.Dispose()
    }

    $task = "REA-private-runtime-$tag"
    # SYSTEM runs a fixed command in the administrator-owned staging directory.
    # Read the owner's path as data and keep stderr for the Actions job log.
    [IO.File]::WriteAllText("$stage\runtime.txt", $root)
    $command = '-NoProfile -NonInteractive -Command "try { & .\private-runtime-read.ps1 -Probe .\process-boundary.exe -Root (Get-Content -Encoding UTF8 -LiteralPath .\runtime.txt) | Out-File .\system.json -Encoding utf8 } catch { $_ | Out-File .\system.err; exit 1 }"'
    $action = New-ScheduledTaskAction -Execute $powershell -WorkingDirectory $stage -Argument $command
    Register-ScheduledTask -TaskName $task -Action $action -User 'SYSTEM' -RunLevel Highest | Out-Null
    "REA_PROBE_TASK=$task" >> $env:GITHUB_ENV
    Start-ScheduledTask -TaskName $task
    do {
        Start-Sleep -Milliseconds 250
        $result = Get-ScheduledTaskInfo -TaskName $task
        $state = (Get-ScheduledTask -TaskName $task).State
    } while ($result.LastRunTime.Year -lt 2000 -or $state -in 'Running','Queued')
    $result = Get-ScheduledTaskInfo -TaskName $task
    if ($result.LastTaskResult -ne 0) {
        if (Test-Path "$stage\system.err") { Get-Content "$stage\system.err" | Out-Host }
        throw "SYSTEM probe exited with $($result.LastTaskResult)."
    }
    $systemJson = (Get-Content -Raw -LiteralPath "$stage\system.json").Trim()

    foreach ($json in $peerJson, $systemJson) {
        Write-Host $json
        $process.StandardInput.WriteLine($json)
    }
} finally {
    # EOF releases the owner's live fixture even when either observer fails.
    $process.StandardInput.Close()
    $process.WaitForExit()
    if ($null -ne $stderr) { Write-Host $stderr.Result }
    Write-Host $stdout.Result
    $exitCode = $process.ExitCode
    $process.Dispose()
}
if ($exitCode -ne 0) { throw "Owner verification failed with exit code $exitCode." }
