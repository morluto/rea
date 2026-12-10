# Use PowerShell's native boundary for CLI cwd, pipelines and interactive TTY.
$ErrorActionPreference = 'Stop'
$reaNode = Join-Path $PSScriptRoot 'runtime/node.exe'
$reaArguments = @((Join-Path $PSScriptRoot 'runtime/launch.mjs')) + $args
$reaQuotedArguments = @($reaArguments | ForEach-Object {
  '"' + (([string]$_ -replace '(\\*)"', '$1$1\"') -replace '(\\+)$', '$1$1') + '"'
})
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
  if ($null -eq ('ReaPortableStreamRelay' -as [type])) {
    Add-Type -TypeDefinition @'
using System;
using System.Diagnostics;
using System.IO;
using System.Text;
using System.Threading.Tasks;

public static class ReaPortableStreamRelay {
  private static Process StartWithRawInput(ProcessStartInfo start) {
    var encoding = Console.InputEncoding;
    if (encoding.GetPreamble().Length == 0) return Process.Start(start);
    // Framework's redirected StreamWriter flushes its BOM during Start,
    // before the relay can write any caller bytes through BaseStream.
    try {
      Console.InputEncoding = new UTF8Encoding(false);
      return Process.Start(start);
    } finally {
      Console.InputEncoding = encoding;
    }
  }

  private static async Task CopyInput(Stream source, Stream destination) {
    try {
      var buffer = new byte[81920];
      int count;
      while ((count = await source.ReadAsync(buffer, 0, buffer.Length).ConfigureAwait(false)) != 0) {
        await destination.WriteAsync(buffer, 0, count).ConfigureAwait(false);
        // Small pipe writes must reach the child before the caller sends more input.
        await destination.FlushAsync().ConfigureAwait(false);
      }
    } finally {
      destination.Close();
    }
  }

  public static int Run(ProcessStartInfo start) {
    using (var child = StartWithRawInput(start)) {
      var output = child.StandardOutput.BaseStream.CopyToAsync(Console.OpenStandardOutput());
      var error = child.StandardError.BaseStream.CopyToAsync(Console.OpenStandardError());
      var input = CopyInput(Console.OpenStandardInput(), child.StandardInput.BaseStream);
      // The child may exit while its caller keeps stdin open. Observe a later
      // broken pipe without waiting for input EOF or closing borrowed streams.
      input.ContinueWith(completed => { GC.KeepAlive(completed.Exception); },
        TaskContinuationOptions.OnlyOnFaulted | TaskContinuationOptions.ExecuteSynchronously);
      child.WaitForExit();
      Task.WaitAll(output, error);
      return child.ExitCode;
    }
  }
}
'@
  }
  $reaStart = [System.Diagnostics.ProcessStartInfo]::new()
  $reaStart.FileName = $reaNode
  $reaStart.UseShellExecute = $false
  $reaStart.CreateNoWindow = $true
  $reaStart.RedirectStandardInput = $true
  $reaStart.RedirectStandardOutput = $true
  $reaStart.RedirectStandardError = $true
  $reaStart.WorkingDirectory = $ExecutionContext.SessionState.Path.CurrentFileSystemLocation.Path
  $reaStart.Arguments = $reaQuotedArguments -join ' '
  exit ([ReaPortableStreamRelay]::Run($reaStart))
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
