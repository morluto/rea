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
    $random = [Security.Cryptography.RandomNumberGenerator]::GetBytes(18)
    $password = ConvertTo-SecureString ('Aa7!' + [Convert]::ToBase64String($random)) -AsPlainText -Force
    New-LocalUser -Name $name -Password $password | Out-Null
    "REA_PROBE_${Role}_NAME=$name" >> $env:GITHUB_ENV
    return [pscredential]::new("$env:COMPUTERNAME\$name", $password)
}

function Start-OwnedProbeProcess($Job, $Credential, $Executable, [string[]] $Arguments) {
    $info = [Diagnostics.ProcessStartInfo]::new()
    $info.FileName = $Executable
    foreach ($argument in $Arguments) { $info.ArgumentList.Add($argument) }
    $info.WorkingDirectory = $stage
    $info.Domain = $env:COMPUTERNAME
    $info.UserName = $Credential.GetNetworkCredential().UserName
    $info.Password = $Credential.Password
    $info.LoadUserProfile = $true
    $info.UseShellExecute = $false
    $info.StandardInputEncoding = [Text.UTF8Encoding]::new($false)
    $info.RedirectStandardInput = $true
    $info.RedirectStandardOutput = $true
    $info.RedirectStandardError = $true
    # Let CreateProcessWithLogonW build the account's own environment.
    $child = [Diagnostics.Process]::Start($info)
    $unadmitted.Add($child)
    $Job.Attach($child)
    $child.StandardInput.BaseStream.WriteByte(1)
    $child.StandardInput.BaseStream.Flush()
    [void]$unadmitted.Remove($child)
    return $child
}

# The credentialed launches and Task Scheduler cannot inherit the runner's job.
# Compile the fixed ownership helper before creating either ordinary account.
$assembly = Join-Path $stage 'HostedProbeJob.dll'
Add-Type -Path "$PSScriptRoot\HostedProbeJob.cs" -OutputAssembly $assembly
Add-Type -Path $assembly
$ownerJob = [HostedProbeJob]::new("REA-owner-$tag")
$peerJob = [HostedProbeJob]::new("REA-peer-$tag")
$systemJobName = "Global\REA-system-$tag"
$systemJob = [HostedProbeJob]::new($systemJobName)

$owner = New-ProbeAccount 'OWNER'
$peer = New-ProbeAccount 'PEER'
& icacls.exe $fixtures /grant "$($owner.UserName):(OI)(CI)M"
if ($LASTEXITCODE -ne 0) { throw 'Could not grant the owner a writable fixture parent.' }

$node = (Get-Command node.exe).Source
$verifier = (Resolve-Path 'scripts\verify-windows-private-runtime.mjs').Path
$failures = [Collections.Generic.List[Exception]]::new()
function Invoke-ProbeCleanup([scriptblock] $Cleanup) {
    try { & $Cleanup } catch { $failures.Add($_.Exception) }
}

function Stop-UnadmittedProbe($Child) {
    # Closing the pipe can fail independently of stopping the exact process we launched.
    Invoke-ProbeCleanup { $Child.StandardInput.Close() }
    Invoke-ProbeCleanup { if (-not $Child.HasExited) { $Child.Kill() } }
    if (-not $Child.WaitForExit(10000)) { throw 'Unadmitted probe did not exit.' }
}

$unadmitted = [Collections.Generic.List[Diagnostics.Process]]::new()
$registered = $false
$systemLaunchPending = $false
$ownerWaiting = $false
$observations = @()
try {
    $process = Start-OwnedProbeProcess $ownerJob $owner $node @($verifier, $fixtures, $probe, '--hosted')
    $stdout = $process.StandardOutput.ReadToEndAsync()
    # The owner checks its reads and pins the runtime before printing this line.
    do {
        $line = $process.StandardError.ReadLineAsync().WaitAsync([TimeSpan]::FromSeconds(60)).GetAwaiter().GetResult()
        if ($null -eq $line) { throw 'Owner exited before reporting the runtime.' }
        Write-Host $line
    } until ($line.StartsWith('Runtime: '))
    $ownerWaiting = $true
    $stderr = $process.StandardError.ReadToEndAsync()
    $root = $line.Substring('Runtime: '.Length)
    $pattern = '^' + [regex]::Escape($fixtures) + '\\rea-private-access-[A-Za-z0-9]{6}\\parent\\private-[0-9a-f]{32}\z'
    if ($root -notmatch $pattern) { throw 'Owner reported a path outside the expected fixture.' }

    $argsForReader = @('-NoProfile', '-NonInteractive', '-File', $reader, '-Root', $root, '-Probe', $probe)
    $observer = Start-OwnedProbeProcess $peerJob $peer $powershell ($argsForReader + '-WaitForJob')
    try {
        $observer.StandardInput.Close()
        $observation = $observer.StandardOutput.ReadToEndAsync()
        $diagnostic = $observer.StandardError.ReadToEndAsync()
        if (-not $observer.WaitForExit(60000)) { throw 'Peer probe timed out.' }
        $peerJob.StopAndConfirm()
        if ($observer.ExitCode -ne 0) { throw "Peer probe failed: $($diagnostic.Result)" }
        $peerJson = $observation.Result.Trim()
    } finally {
        try { $peerJob.StopAndConfirm() } finally { $observer.Dispose() }
    }

    $task = "REA-private-runtime-$tag"
    # SYSTEM runs a fixed command in the administrator-owned staging directory.
    # Read the owner's path as data and keep stderr for the Actions job log.
    [IO.File]::WriteAllText("$stage\runtime.txt", $root)
    $command = '-NoProfile -NonInteractive -Command "try { Add-Type -Path .\HostedProbeJob.dll; [HostedProbeJob]::JoinScheduledObserver(''JOB_NAME''); & .\private-runtime-read.ps1 -Probe .\process-boundary.exe -Root (Get-Content -Encoding UTF8 -LiteralPath .\runtime.txt) | Out-File .\system.json -Encoding utf8 } catch { $_ | Out-File .\system.err; exit 1 }"'
    # The name is generated by this runner. The owner-supplied path stays in runtime.txt.
    $command = $command.Replace('JOB_NAME', $systemJobName)
    $action = New-ScheduledTaskAction -Execute "$PSHOME\pwsh.exe" -WorkingDirectory $stage -Argument $command
    Register-ScheduledTask -TaskName $task -Action $action -User 'SYSTEM' -RunLevel Highest | Out-Null
    $registered = $true
    "REA_PROBE_TASK=$task" >> $env:GITHUB_ENV
    $systemLaunchPending = $true
    Start-ScheduledTask -TaskName $task
    $deadline = [Diagnostics.Stopwatch]::StartNew()
    do {
        if ($deadline.Elapsed.TotalSeconds -ge 60) { throw 'SYSTEM probe timed out.' }
        Start-Sleep -Milliseconds 250
        $result = Get-ScheduledTaskInfo -TaskName $task
        $state = (Get-ScheduledTask -TaskName $task).State
    } while ($result.LastRunTime.Year -lt 2000 -or $state -in 'Running','Queued')
    $systemLaunchPending = $false
    $result = Get-ScheduledTaskInfo -TaskName $task
    if ($result.LastTaskResult -ne 0) {
        if (Test-Path "$stage\system.err") { Get-Content "$stage\system.err" | Out-Host }
        throw "SYSTEM probe exited with $($result.LastTaskResult)."
    }
    $systemJob.StopAndConfirm()
    $systemJson = (Get-Content -Raw -LiteralPath "$stage\system.json").Trim()

    $observations = @($peerJson, $systemJson)
} catch {
    $failures.Add($_.Exception)
} finally {
    if ($registered) {
        Invoke-ProbeCleanup {
            $scheduled = Get-ScheduledTask -TaskName $task
            if ($scheduled.State -in 'Running','Queued') { $scheduled | Stop-ScheduledTask }
        }
    }
    # A scheduled launch with no observed completion can still join after a stop request.
    $observersStopped = -not $systemLaunchPending
    foreach ($child in $unadmitted.ToArray()) {
        try {
            Stop-UnadmittedProbe $child
            [void]$unadmitted.Remove($child)
            $child.Dispose()
        } catch {
            $observersStopped = $false
            $failures.Add($_.Exception)
        }
    }
    foreach ($job in $peerJob, $systemJob) {
        try { $job.StopAndConfirm() } catch {
            $observersStopped = $false
            $failures.Add($_.Exception)
        }
    }
    if ($process) {
        if ($ownerWaiting -and $observersStopped) {
            Invoke-ProbeCleanup {
                $process.StandardInput.WriteLine('hosted observers stopped')
                foreach ($json in $observations) {
                    Write-Host $json
                    $process.StandardInput.WriteLine($json)
                }
            }
        }
        # Without the shutdown receipt, EOF retains an already-published fixture.
        Invoke-ProbeCleanup { $process.StandardInput.Close() }
        Invoke-ProbeCleanup {
            if (-not $process.WaitForExit(60000)) { throw 'Owner did not finish cleanup.' }
            $ownerJob.StopAndConfirm()
            if ($null -ne $stderr) { Write-Host $stderr.Result }
            if ($null -ne $stdout) { Write-Host $stdout.Result }
            if ($process.ExitCode -ne 0) { throw "Owner verification failed with exit code $($process.ExitCode)." }
        }
    }
    Invoke-ProbeCleanup { $ownerJob.StopAndConfirm() }
    if ($process) { $process.Dispose() }
    foreach ($job in $systemJob, $peerJob, $ownerJob) { $job.Dispose() }
}
if ($failures.Count) { throw [AggregateException]::new('Private runtime qualification failed.', $failures) }
