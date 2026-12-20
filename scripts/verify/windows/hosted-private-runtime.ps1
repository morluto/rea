param([switch] $InterruptAfterSystemAdmission)

# Run the interactive owner verifier on an ephemeral Windows runner. Only the
# fixture directory is writable by its owner; SYSTEM executes the staged copies.
$ErrorActionPreference = 'Stop'
$scenario = if ($InterruptAfterSystemAdmission) { 'INTERRUPTION' } else { 'COMPLETION' }
$resourcePrefix = "REA_PROBE_$scenario"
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
    $account = New-LocalUser -Name $name -Password $password
    ('{0}_{1}_SID={2}' -f $resourcePrefix, $Role, $account.SID.Value) >> $env:GITHUB_ENV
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

function Stop-UnadmittedProbes {
    foreach ($child in $unadmitted.ToArray()) {
        try {
            Stop-UnadmittedProbe $child
            [void]$unadmitted.Remove($child)
            $child.Dispose()
        } catch { $failures.Add($_.Exception) }
    }
    return $unadmitted.Count -eq 0
}

function Read-OwnedProbe($Job, $Credential, [string[]] $Arguments) {
    $observer = Start-OwnedProbeProcess $Job $Credential $powershell ($Arguments + '-WaitForJob')
    try {
        $observer.StandardInput.Close()
        $observation = $observer.StandardOutput.ReadToEndAsync()
        $diagnostic = $observer.StandardError.ReadToEndAsync()
        if (-not $observer.WaitForExit(60000)) { throw 'Local read probe timed out.' }
        $Job.StopAndConfirm()
        if ($observer.ExitCode -ne 0) { throw "Local read probe failed: $($diagnostic.Result)" }
        return $observation.Result.Trim()
    } finally {
        try { $Job.StopAndConfirm() } finally { $observer.Dispose() }
    }
}

$unadmitted = [Collections.Generic.List[Diagnostics.Process]]::new()
$interrupted = $false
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
    $peerJson = Read-OwnedProbe $peerJob $peer $argsForReader

    $task = "REA-private-runtime-$tag"
    # SYSTEM runs a fixed command in the administrator-owned staging directory.
    # Read the owner's path as data and keep stderr for the Actions job log.
    [IO.File]::WriteAllText("$stage\runtime.txt", $root)
    $command = '-NoProfile -NonInteractive -Command "try { Add-Type -Path .\HostedProbeJob.dll; [HostedProbeJob]::JoinScheduledObserver(''JOB_NAME''); OBSERVER_HOLD & .\private-runtime-read.ps1 -Probe .\process-boundary.exe -Root (Get-Content -Encoding UTF8 -LiteralPath .\runtime.txt) | Out-File .\system.json -Encoding utf8 } catch { $_ | Out-File .\system.err; exit 1 }"'
    # The name is generated by this runner. The owner-supplied path stays in runtime.txt.
    $hold = if ($InterruptAfterSystemAdmission) { 'Start-Sleep -Seconds 60;' } else { '' }
    $command = $command.Replace('JOB_NAME', $systemJobName).Replace('OBSERVER_HOLD', $hold)
    $action = New-ScheduledTaskAction -Execute "$PSHOME\pwsh.exe" -WorkingDirectory $stage -Argument $command
    Register-ScheduledTask -TaskName $task -Action $action -User 'SYSTEM' -RunLevel Highest | Out-Null
    $registered = $true
    ('{0}_TASK={1}' -f $resourcePrefix, $task) >> $env:GITHUB_ENV
    $systemLaunchPending = $true
    Start-ScheduledTask -TaskName $task
    $deadline = [Diagnostics.Stopwatch]::StartNew()
    if ($InterruptAfterSystemAdmission) {
        while ($systemJob.ActiveProcesses() -eq 0) {
            if ($deadline.Elapsed.TotalSeconds -ge 60) { throw 'SYSTEM probe did not join its job.' }
            Start-Sleep -Milliseconds 250
        }
        $interrupted = $true
        throw [OperationCanceledException]::new('Interrupted after SYSTEM joined its Job Object.')
    }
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
    if (-not $interrupted -or $_.Exception -isnot [OperationCanceledException]) {
        $failures.Add($_.Exception)
    }
} finally {
    if ($registered) {
        Invoke-ProbeCleanup {
            $scheduled = Get-ScheduledTask -TaskName $task
            if ($scheduled.State -in 'Running','Queued') { $scheduled | Stop-ScheduledTask }
        }
    }
    # A scheduled launch with no observed completion can still join after a stop request.
    $unadmittedStopped = Stop-UnadmittedProbes
    $observersStopped = $unadmittedStopped -and -not $systemLaunchPending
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
            $ownerStderr = if ($null -ne $stderr) { $stderr.Result } else { '' }
            if ($ownerStderr) { Write-Host $ownerStderr }
            if ($null -ne $stdout) { Write-Host $stdout.Result }
            if ($interrupted) {
                $failurePrefix = 'Hosted owner failures: '
                $failureLines = @($ownerStderr -split '\r?\n' | Where-Object { $_.StartsWith($failurePrefix, [StringComparison]::Ordinal) })
                if ($process.ExitCode -ne 1 -or $observersStopped -or $failureLines.Count -ne 1) {
                    throw 'The interrupted owner did not report unconfirmed observer shutdown.'
                }
                $fixture = Split-Path -Parent (Split-Path -Parent $root)
                $expectedFailures = @(
                    'Missing read observations: SYSTEM, unrelated user'
                    'Retaining the runtime because observer shutdown did not confirm'
                    "Retained verifier fixture $fixture because a cleanup that may still use it did not confirm."
                )
                $reportedFailures = @($failureLines[0].Substring($failurePrefix.Length) | ConvertFrom-Json)
                if (Compare-Object -CaseSensitive $expectedFailures $reportedFailures) {
                    throw 'The interrupted owner reported unexpected failures.'
                }
            } elseif ($process.ExitCode -ne 0) {
                throw "Owner verification failed with exit code $($process.ExitCode)."
            }
        }
    }
    Invoke-ProbeCleanup { $ownerJob.StopAndConfirm() }
    if ($process) { $process.Dispose() }
    foreach ($job in $systemJob, $peerJob, $ownerJob) { $job.Dispose() }
}
if ($failures.Count) { throw [AggregateException]::new('Private runtime qualification failed.', $failures) }
if ($interrupted) {
    $retentionJob = [HostedProbeJob]::new("REA-retention-$tag")
    try {
        $retained = Read-OwnedProbe $retentionJob $owner $argsForReader | ConvertFrom-Json
        $ownerAccount = Get-LocalUser -Name ($owner.GetNetworkCredential().UserName)
        $files = @($retained.files.PSObject.Properties)
        if ($retained.root -cne $root -or $retained.sid -ne $ownerAccount.SID.Value -or
            $retained.control -ne 0 -or $files.Count -ne 5 -or
            @($files | Where-Object Value -ne 0).Count -ne 0) {
            throw 'The owner could not read the published runtime after interruption.'
        }
    } catch {
        $failures.Add($_.Exception)
    } finally {
        [void](Stop-UnadmittedProbes)
        Invoke-ProbeCleanup { $retentionJob.StopAndConfirm() }
        $retentionJob.Dispose()
    }
    if ($failures.Count) { throw [AggregateException]::new('Retained runtime qualification failed.', $failures) }
    Write-Host 'SYSTEM joined its Job Object before the interruption, and the owner confirmed the published runtime was retained.'
}
