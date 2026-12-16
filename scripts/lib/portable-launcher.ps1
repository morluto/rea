# Use PowerShell's native boundary for CLI cwd, pipelines and interactive TTY.
$ErrorActionPreference = 'Stop'
$reaTrace = $env:REA_PORTABLE_LAUNCHER_TRACE -eq '1'
if ($reaTrace) {
  [Console]::Error.WriteLine('{"portable_launcher":{"event":"ps1_started"}}')
  [Console]::Error.Flush()
}
# File URLs canonicalize localhost to an empty host, losing UNC identity.
if (
  $PSScriptRoot.StartsWith('\\localhost\', [System.StringComparison]::OrdinalIgnoreCase) -or
  $PSScriptRoot.StartsWith('\\?\UNC\localhost\', [System.StringComparison]::OrdinalIgnoreCase)
) {
  [Console]::Error.WriteLine("Node cannot load this package through the localhost UNC alias. Access it through the computer's actual hostname or a local drive path.")
  exit 1
}
# The package paths and native argument quoting need no PowerShell providers
# or cmdlet pipelines before a raw-stdin launch.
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
# Keep PowerShell's object pipeline separate from raw process stdin. A direct
# automatic-input reference opts the whole -File script into ConsoleHost reads.
$reaMcp = $args.Count -eq 1 -and $args[0] -cin @('mcp', '--mcp')
$reaReadsStdin = $args -contains '-'
$reaPipelineVariable = $null
$reaHasPipelineItem = $false
$reaObjectPipeline = $false
if ($reaReadsStdin -and -not $reaMcp) {
  # Resolve the automatic variable only after dispatch, without opting the
  # whole -File script into ConsoleHost's input-object reader.
  $reaPipelineVariable = $ExecutionContext.SessionState.PSVariable.Get('input')
  if ($null -ne $reaPipelineVariable -and $null -ne $reaPipelineVariable.Value) {
    $reaHasPipelineItem = $reaPipelineVariable.Value.MoveNext()
  }
  # An explicit empty object pipeline owns EOF too; it must not read the
  # shell's unrelated standard-input handle.
  $reaObjectPipeline = $reaHasPipelineItem -or ($MyInvocation.PipelinePosition -gt 1)
}
if ($reaMcp -or ($reaReadsStdin -and -not $reaObjectPipeline)) {
  $reaStart = [System.Diagnostics.ProcessStartInfo]::new()
  $reaStart.FileName = $reaNode
  $reaStart.UseShellExecute = $false
  $reaStart.CreateNoWindow = [Console]::IsInputRedirected -and [Console]::IsOutputRedirected
  # One redirected handle makes Framework explicitly inherit stdin/stdout.
  # The child owns its input reads; none remain in this PowerShell session.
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
  # Legacy binding accepts prequoted CRT tokens. Standard binding takes raw args.
  $reaArguments = $reaQuotedArguments
}
$reaOriginalEncoding = [Console]::OutputEncoding
$OutputEncoding = [Text.UTF8Encoding]::new($false)
$reaExitCode = 1
try {
  [Console]::OutputEncoding = $OutputEncoding
  # Native stderr is diagnostic output; the child's exit status decides failure.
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
