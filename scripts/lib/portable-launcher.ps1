# Use PowerShell's native boundary for CLI cwd, pipelines and interactive TTY.
$ErrorActionPreference = 'Stop'
$reaNode = Join-Path $PSScriptRoot 'runtime/node.exe'
$reaArguments = @((Join-Path $PSScriptRoot 'runtime/launch.mjs')) + $args
$reaQuotedArguments = @($reaArguments | ForEach-Object {
  '"' + (([string]$_ -replace '(\\*)"', '$1$1\"') -replace '(\\+)$', '$1$1') + '"'
})
# PowerShell's pipeline buffers native input, and .NET Framework does not
# wire inherited pipes for an unredirected CREATE_NO_WINDOW child.
if ($args.Count -eq 1 -and $args[0] -cin @('mcp', '--mcp')) {
  if ($null -eq ('ReaPortableMcpRelay' -as [type])) {
    Add-Type -TypeDefinition @'
using System;
using System.Diagnostics;
using System.IO;
using System.Threading.Tasks;

public static class ReaPortableMcpRelay {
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
    using (var child = Process.Start(start)) {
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
  exit ([ReaPortableMcpRelay]::Run($reaStart))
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
  # A '-' argument asks the CLI to read its request from stdin. Test the
  # caller's raw arguments: the Legacy branch above already replaced
  # $reaArguments with quoted tokens. Forwarding only that form keeps an
  # inherited stdin untouched, because ExpectingInput is also true for a
  # `-File` invocation whose parent merely keeps stdin open.
  if ($MyInvocation.ExpectingInput -and $args -contains '-') {
    $input | & $reaNode @reaArguments
  } else {
    & $reaNode @reaArguments
  }
  $reaExitCode = $LASTEXITCODE
} finally {
  [Console]::OutputEncoding = $reaOriginalEncoding
}
exit $reaExitCode
