$ErrorActionPreference = 'Stop'
$failures = [Collections.Generic.List[Exception]]::new()

function Find-ProbeTask([string] $Name) {
    Get-ScheduledTask | Where-Object { $_.TaskPath -eq '\' -and $_.TaskName -eq $Name }
}

function Find-ProbeAccount([string] $Sid) {
    Get-LocalUser | Where-Object { $_.SID.Value -eq $Sid }
}

foreach ($scenario in 'COMPLETION', 'INTERRUPTION') {
    $resourcePrefix = "REA_PROBE_$scenario"
    $taskName = [Environment]::GetEnvironmentVariable($resourcePrefix + '_TASK')
    if ($taskName) {
        try {
            $task = Find-ProbeTask $taskName
            if ($task) {
                if ($task.State -in 'Running', 'Queued') { $task | Stop-ScheduledTask }
                $task | Unregister-ScheduledTask -Confirm:$false
            }
            if (Find-ProbeTask $taskName) { throw "Expected the $scenario qualification task to be absent." }
        } catch { $failures.Add($_.Exception) }
    }
    foreach ($role in 'PEER', 'OWNER') {
        $sid = [Environment]::GetEnvironmentVariable(('{0}_{1}_SID' -f $resourcePrefix, $role))
        if ($sid) {
            try {
                $account = Find-ProbeAccount $sid
                if ($account) { Remove-LocalUser -SID $account.SID }
                if (Find-ProbeAccount $sid) { throw "Expected the $scenario $role qualification account to be absent." }
            } catch { $failures.Add($_.Exception) }
        }
    }
}
if ($failures.Count) { throw [AggregateException]::new('Private runtime qualification cleanup failed.', $failures) }
Write-Host 'Confirmed absence of the recorded private runtime qualification accounts and scheduled tasks.'
