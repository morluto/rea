import type { AnalysisCapturedOutput } from "../domain/analysisErrorBase.js";
import { AnalysisOutputError } from "../domain/analysisErrorCore.js";
import type { NativeCommandCapture } from "../providers/NativeCommandRunner.js";
import { withoutEchoedPathHeader } from "./parsers/echoedPath.js";

export const nativeCommandOperand = (
  capture: NativeCommandCapture,
): string | undefined => capture.arguments.at(-1);

export const isVtoolContainerRefusal = (
  capture: NativeCommandCapture,
): boolean => {
  const operandPath = nativeCommandOperand(capture);
  if (
    operandPath === undefined ||
    capture.tool !== "vtool" ||
    capture.exitCode !== 1 ||
    capture.signal !== null ||
    capture.stdout.trim() !== ""
  )
    return false;
  const diagnostic = capture.stderr.trimEnd();
  const suffix = ` error: ${operandPath} file is not mach-o`;
  if (!diagnostic.endsWith(suffix)) return false;
  const executable = diagnostic.slice(0, -suffix.length);
  return (
    !/[\r\n]/u.test(executable) &&
    (executable === "vtool" || executable.endsWith("/vtool"))
  );
};

const MISSING_UUID_DIAGNOSTIC = "missing LC_UUID load command";

const UNSUPPORTED_SLICE_DIAGNOSTICS: ReadonlySet<string> = new Set([
  "unknown platform",
  "old arm64e bind opcodes not supported",
  "chained fixups, seg_count does not match number of segments",
]);

const dyldFailureDiagnostic = (
  capture: NativeCommandCapture,
): string | null => {
  if (
    capture.tool !== "dyld_info" ||
    capture.exitCode === null ||
    capture.signal !== null
  )
    return null;

  let diagnostic: string | null = null;
  for (const output of [capture.stdout, capture.stderr]) {
    const body = withoutEchoedPathHeader(output, nativeCommandOperand(capture));
    for (const match of body.matchAll(/[^\n]+/gu)) {
      const line = match[0].trim().replace(/^(?:dyld_info:\s*)/u, "");
      if (!line) continue;
      if (diagnostic !== null) return null;
      diagnostic = line;
    }
  }
  return diagnostic;
};

export const isMissingUuidDyldFailure = (
  capture: NativeCommandCapture,
): boolean =>
  capture.stderr.trim().length === 0 &&
  dyldFailureDiagnostic(capture) === MISSING_UUID_DIAGNOSTIC;

export const dyldSliceRefusal = (
  capture: NativeCommandCapture,
): string | null => {
  if (isMissingUuidDyldFailure(capture)) return MISSING_UUID_DIAGNOSTIC;
  const diagnostic = dyldFailureDiagnostic(capture);
  if (diagnostic === null) return null;
  const refused =
    capture.exitCode === 0
      ? diagnostic !== `${capture.arguments[0]}:`
      : UNSUPPORTED_SLICE_DIAGNOSTICS.has(diagnostic);
  return refused ? diagnostic : null;
};

export const isUnbackedTextDyldFailure = (
  capture: NativeCommandCapture,
): boolean =>
  dyldFailureDiagnostic(capture) ===
  "section '__TEXT/__text' has offset=0 but is not a zero-fill section type";

export const parseDyldFileTypeRefusal = (
  capture: NativeCommandCapture,
): {
  readonly fileType: 3 | 4;
  readonly diagnostic: string;
} | null => {
  const diagnostic = dyldFailureDiagnostic(capture);
  if (diagnostic === null) return null;
  const fileType = Number(
    /^unknown (?:mh\.)?filetype ([34])$/u.exec(diagnostic)?.[1],
  );
  return fileType === 3 || fileType === 4 ? { fileType, diagnostic } : null;
};

export const nativeMachoCapturedOutput = (
  capture: NativeCommandCapture,
): AnalysisCapturedOutput => ({
  stdout: capture.stdout,
  stderr: capture.stderr,
  truncated: false,
  stdout_bytes: capture.stdoutBytes,
  stderr_bytes: capture.stderrBytes,
  exit_code: capture.exitCode,
  signal: capture.signal,
});

export const dyldRefusalLimitation = (
  mode: "imports" | "exports",
  diagnostic: string,
): string =>
  mode === "imports"
    ? `dyld_info -imports reported '${diagnostic}'; imports include nm symbol-table names only, without their libraries.`
    : `dyld_info -exports reported '${diagnostic}'; exports include nm symbol-table observations only.`;

export const unusableNativeCommandOutput = (
  capture: NativeCommandCapture,
): AnalysisOutputError =>
  new AnalysisOutputError(
    "inspect_macho",
    `${capture.tool} did not produce a usable inspection result`,
    {
      capturedOutput: nativeMachoCapturedOutput(capture),
    },
  );

export const conflictingUuidCommandEvidence = (
  command: NativeCommandCapture,
): AnalysisOutputError =>
  new AnalysisOutputError(
    "inspect_macho",
    "dyld_info reported a missing LC_UUID despite an observed LC_UUID load command",
    {
      capturedOutput: nativeMachoCapturedOutput(command),
    },
  );
