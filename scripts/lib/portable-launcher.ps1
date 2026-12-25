$ErrorActionPreference = 'Stop'
$reaTrace = $env:REA_PORTABLE_LAUNCHER_TRACE -eq '1'
if ($reaTrace) {
  [Console]::Error.WriteLine('{"portable_launcher":{"event":"ps1_started"}}')
  [Console]::Error.Flush()
}
if (
  $PSScriptRoot.StartsWith('\\localhost\', [System.StringComparison]::OrdinalIgnoreCase) -or
  $PSScriptRoot.StartsWith('\\?\UNC\localhost\', [System.StringComparison]::OrdinalIgnoreCase)
) {
  [Console]::Error.WriteLine("Node cannot load this package through the localhost UNC alias. Access it through the computer's actual hostname or a local drive path.")
  exit 1
}
$reaNode = [IO.Path]::Combine($PSScriptRoot, 'runtime', 'node.exe')
$reaArguments = @([IO.Path]::Combine($PSScriptRoot, 'runtime', 'launch.mjs')) + $args
$reaQuotedArguments = @(
  foreach ($reaArgument in $reaArguments) {
    '"' + (([string]$reaArgument -replace '(\\*)"', '$1$1\"') -replace '(\\+)$', '$1$1') + '"'
  }
)
if ($reaTrace) {
  [Console]::Error.WriteLine('{"portable_launcher":{"event":"ps1_arguments_ready"}}')
  [Console]::Error.Flush()
}
$reaMcp = $args.Count -eq 1 -and $args[0] -cin @('mcp', '--mcp')
$reaReadsStdin = $args -contains '-'
$reaPipelineVariable = $null
$reaHasPipelineItem = $false
$reaObjectPipeline = $false
if ($reaReadsStdin -and -not $reaMcp) {
  $reaPipelineVariable = $ExecutionContext.SessionState.PSVariable.Get('input')
  if ($null -ne $reaPipelineVariable -and $null -ne $reaPipelineVariable.Value) {
    $reaHasPipelineItem = $reaPipelineVariable.Value.MoveNext()
  }
  $reaObjectPipeline = $reaHasPipelineItem -or ($MyInvocation.PipelinePosition -gt 1)
}
if ($reaMcp -or ($reaReadsStdin -and -not $reaObjectPipeline)) {
  $reaStart = [System.Diagnostics.ProcessStartInfo]::new()
  $reaStart.FileName = $reaNode
  $reaStart.UseShellExecute = $false
  $reaStart.CreateNoWindow = [Console]::IsInputRedirected -and [Console]::IsOutputRedirected
  $reaStart.RedirectStandardInput = $false
  $reaStart.RedirectStandardOutput = $false
  $reaStart.RedirectStandardError = $true
  $reaStart.WorkingDirectory = $ExecutionContext.SessionState.Path.CurrentFileSystemLocation.Path
  $reaStart.Arguments = $reaQuotedArguments -join ' '
  if ($reaTrace) {
    [Console]::Error.WriteLine('{"portable_launcher":{"event":"ps1_spawning_node"}}')
    [Console]::Error.Flush()
  }
  $reaChild = [System.Diagnostics.Process]::Start($reaStart)
  if ($reaTrace) {
    [Console]::Error.WriteLine(('{"portable_launcher":{"event":"ps1_node_started","pid":' + $reaChild.Id + '}}'))
    [Console]::Error.Flush()
  }
  try {
    $reaErrorCopy = $reaChild.StandardError.BaseStream.CopyToAsync([Console]::OpenStandardError())
    $reaChild.WaitForExit()
    [void]$reaErrorCopy.GetAwaiter().GetResult()
    $reaExitCode = $reaChild.ExitCode
  } finally {
    $reaChild.Dispose()
  }
  exit $reaExitCode
}
$reaPassing = $ExecutionContext.SessionState.PSVariable.Get('PSNativeCommandArgumentPassing')
if ($null -eq $reaPassing -or $reaPassing.Value -eq 'Legacy') {
  $reaArguments = $reaQuotedArguments
}
$reaOriginalEncoding = [Console]::OutputEncoding
$OutputEncoding = [Text.UTF8Encoding]::new($false)
$reaExitCode = 1
try {
  [Console]::OutputEncoding = $OutputEncoding
  $ErrorActionPreference = 'Continue'
  $global:LASTEXITCODE = 1
  if ($reaObjectPipeline) {
    & {
      if ($reaHasPipelineItem) {
        Write-Output -NoEnumerate $reaPipelineVariable.Value.Current
        while ($reaPipelineVariable.Value.MoveNext()) {
          Write-Output -NoEnumerate $reaPipelineVariable.Value.Current
        }
      }
    } | & $reaNode @reaArguments
  } else {
    & $reaNode @reaArguments
  }
  $reaExitCode = $LASTEXITCODE
} finally {
  [Console]::OutputEncoding = $reaOriginalEncoding
}
exit $reaExitCode
