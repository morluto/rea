import type { AnalysisCapturedOutput } from "../domain/analysisErrorBase.js";
import type { ProviderProcessSnapshot } from "./ProviderProcess.js";

export const capturedProviderOutput = (
  snapshot: ProviderProcessSnapshot,
): AnalysisCapturedOutput => ({
  stdout: snapshot.stdout.text,
  stderr: snapshot.stderr.text,
  stdout_bytes: snapshot.stdout.observedBytes,
  stderr_bytes: snapshot.stderr.observedBytes,
  exit_code: snapshot.exitCode ?? null,
  signal: snapshot.signal ?? null,
  truncated: snapshot.diagnosticTruncated === true,
});

export interface ProviderResultDiagnostics {
  readonly stdout: string;
  readonly stderr: string;
  readonly truncated: boolean;
}

export const providerResultDiagnostics = ({
  stdout,
  stderr,
  truncated,
}: AnalysisCapturedOutput): ProviderResultDiagnostics => ({
  stdout,
  stderr,
  truncated,
});
