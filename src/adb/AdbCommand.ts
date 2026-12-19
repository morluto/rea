import {
  AnalysisProtocolError,
  AnalysisResourceConstraintError,
  AnalysisTimeoutError,
  cancelledBy,
  isAborted,
  unsupportedTarget,
} from "../domain/analysisErrorCore.js";
import {
  primaryAnalysisError,
  type AnalysisError,
} from "../domain/analysisErrorBase.js";
import { ellipsisExcerpt } from "../domain/excerpt.js";
import { fixedAllowanceOptions } from "../domain/fixedAllowanceRemediation.js";
import { err, ok, type Result } from "../domain/result.js";
import { errorMessage } from "../kernel/errorMessage.js";
import {
  adbRunFailureError,
  runAdbProcess,
  type AdbCommandHost,
  type AdbExitedRun,
  type AdbRunFailure,
} from "./AdbProcess.js";
import { classifyLaunchFailure } from "../process/classifyProviderOutcome.js";
import { packageChangeFailureReason } from "./AdbShellOutput.js";
import {
  isSuccessfulDaemonStartNotice,
  isDaemonStartingNotice,
  hasOnlySuccessfulAdbStartupNotices,
} from "./AdbDeviceOutput.js";
import { ADB_BINARY_ENV } from "./AdbConfiguration.js";

const STDERR_EXCERPT_CHARACTERS = 512;

const LOCAL_FILE_DIAGNOSTICS = [
  ["cannot create", ":"],
  ["cannot create file/directory", ":"],
  ["cannot stat", ":"],
  ["cannot open", ":"],
  ["cannot write", ":"],
  ["failed to stat local file", ":"],
  ["failed to read all of", ":"],
  ["failed to access", ":"],
  ["failed to stat", ":"],
  ["failed to open", ":"],
  ["opening", " locally failed:"],
  ["reading", " locally failed:"],
] as const;

class AdbProtocolError extends AnalysisProtocolError {
  constructor(
    message: string,
    readonly run: AdbExitedRun,
  ) {
    super(message, { capturedOutput: run.capturedOutput });
  }
}

export const adbExitedRunOf = (
  error: AnalysisError,
): AdbExitedRun | undefined => {
  const primary = primaryAnalysisError(error);
  return primary instanceof AdbProtocolError ? primary.run : undefined;
};

const quoteShellOperand = (value: string): string =>
  /^[A-Za-z0-9_./:=@+,-]+$/u.test(value)
    ? value
    : "'" + value.replaceAll("'", "'\\''") + "'";

export const adbArguments = (
  serial: string | undefined,
  arguments_: readonly string[],
): readonly string[] => {
  const operands =
    arguments_[0] === "shell"
      ? ["shell", ...arguments_.slice(1).map(quoteShellOperand)]
      : [...arguments_];
  return serial === undefined ? operands : ["-s", serial, ...operands];
};

export interface AdbRunLimits {
  readonly timeoutMs: number;
  readonly maxOutputBytes: number;
  readonly volatileOutput?: boolean;
}

export interface AdbCommandTarget {
  readonly device: string;
  readonly path?: string;
  readonly localPath?: string;
}

export const runAdbCapture = async (
  operation: string,
  target: AdbCommandTarget,
  host: AdbCommandHost,
  arguments_: readonly string[],
  limits: AdbRunLimits,
  signal: AbortSignal | undefined,
  classifyExit: (run: AdbExitedRun) => AnalysisError | undefined = (run) =>
    run.exitCode === 0 ? undefined : adbExitFailure(operation, target, run),
): Promise<Result<{ stdout: Buffer; stderr: string }, AnalysisError>> => {
  if (isAborted(signal)) return err(cancelledBy(operation, signal));
  const started = await host.startServer?.();
  if (started !== undefined && !started.ok) return started;
  const outcome = await runAdbProcess(host, arguments_, limits, signal);
  if (!outcome.ok)
    return err(
      adbRunFailureError(operation, host, outcome.failure, (failure) =>
        failure.exited === undefined
          ? adbRunFailure(operation, host, limits, failure)
          : classifyExit(failure.exited),
      ),
    );
  const { run } = outcome;
  const exitFailure = classifyExit(run);
  if (exitFailure === undefined)
    return ok({ stdout: run.stdout, stderr: run.stderr });
  return err(exitFailure);
};

const adbRunFailure = (
  operation: string,
  host: AdbCommandHost,
  limits: AdbRunLimits,
  failure: AdbRunFailure,
): AnalysisError => {
  const detail = {
    cause: failure.cause,
    ...(failure.capturedOutput === undefined
      ? {}
      : { capturedOutput: failure.capturedOutput }),
  };
  if (failure.command?.reason === "output-limit") {
    const name = `The adb output capture allowance of ${String(limits.maxOutputBytes)} bytes (this release has no runtime override)`;
    const facts = { limit: limits.maxOutputBytes, unit: "bytes" };
    const allowance =
      limits.volatileOutput === true
        ? {
            fixedAllowance: { name, kind: "live" as const, ...facts },
            retryable: true as const,
          }
        : fixedAllowanceOptions(name, "capture", facts);
    return new AnalysisResourceConstraintError(
      operation,
      "memory",
      `adb output exceeded the ${String(limits.maxOutputBytes)}-byte capture budget`,
      { max_output_bytes: limits.maxOutputBytes },
      { ...detail, ...allowance },
    );
  }
  if (failure.command?.reason === "timeout")
    return new AnalysisTimeoutError(operation, limits.timeoutMs, {
      ...detail,
      userMessage: `adb ${operation} reached its ${String(limits.timeoutMs)} ms deadline (deadlineExpired). This release has no runtime override.`,
      remediationAction: `This ${String(limits.timeoutMs)} ms adb deadline has no runtime override. Allow execution, cleanup and delivery headroom in the outer MCP client deadline. Confirm outstanding work and cleanup before retrying.`,
    });
  const { launch } = failure;
  if (launch?.kind === "host-exhausted" || launch?.kind === "argument-list")
    return classifyLaunchFailure(launch, {
      providerId: "adb",
      operation,
      command: host.binary,
      selection: ADB_BINARY_ENV,
      details: detail,
    });
  return new AnalysisProtocolError(
    launch !== undefined
      ? `adb could not be started (${String(launch.code ?? "no system code")}) for ${operation}`
      : `adb failed for ${operation}: ${errorMessage(failure.cause)}`,
    detail,
  );
};

export const adbExitFailure = (
  operation: string,
  target: AdbCommandTarget,
  run: AdbExitedRun,
): AnalysisError => {
  const detail = { capturedOutput: run.capturedOutput };
  const stderr = run.stderr.trim();
  const excerpt = ellipsisExcerpt(stderr, STDERR_EXCERPT_CHARACTERS);
  let diagnosticStart = 0;
  while (diagnosticStart < stderr.length) {
    const newline = stderr.indexOf("\n", diagnosticStart);
    const line = stderr
      .slice(diagnosticStart, newline === -1 ? stderr.length : newline)
      .trimEnd();
    if (!isSuccessfulDaemonStartNotice(line) && !isDaemonStartingNotice(line))
      break;
    diagnosticStart = newline === -1 ? stderr.length : newline + 1;
  }
  const diagnostic = stderr
    .slice(diagnosticStart)
    .replace(
      /^(?:adb:\s*)?(?:error:\s*)?(?:(?:failed to get feature set|connect failed):\s*)?/iu,
      "",
    );
  if (
    /^(?:unauthorized\b|device(?: '[^'\n]*')? (?:unauthorized\b|offline\b|not found\b|still authorizing\b)|still authorizing\b|more than one device\b)/iu.test(
      diagnostic,
    )
  )
    return unsupportedTarget(
      operation,
      target.device,
      "android-device",
      excerpt,
      detail,
    );
  if (
    /No such file or directory|Permission denied|read: Permission denied/iu.test(
      diagnostic,
    )
  ) {
    const localPath = target.localPath;
    const path =
      localPath !== undefined &&
      LOCAL_FILE_DIAGNOSTICS.some(([verb, suffix]) =>
        [localPath, `'${localPath}'`, `"${localPath}"`].some((operand) =>
          diagnostic.startsWith(`${verb} ${operand}${suffix}`),
        ),
      )
        ? localPath
        : (target.path ?? target.device);
    return unsupportedTarget(
      operation,
      path,
      "android-device",
      excerpt,
      detail,
    );
  }
  const protocolError = new AdbProtocolError(
    excerpt === ""
      ? `adb exited with code ${String(run.exitCode)} for ${operation}`
      : excerpt,
    run,
  );
  if (
    operation === "install_adb_package" ||
    operation === "uninstall_adb_package"
  ) {
    const reason = packageChangeFailureReason(
      `${run.capturedOutput.stdout}\n${run.stderr}`,
    );
    if (reason !== null)
      return unsupportedTarget(
        operation,
        target.device,
        "android-package",
        reason,
        { cause: protocolError },
      );
  }
  return protocolError;
};

export const runAdb = async (
  ...arguments_: Parameters<typeof runAdbCapture>
): Promise<
  Result<{ stdout: string; stderr: string; stdoutBytes: number }, AnalysisError>
> => {
  const captured = await runAdbCapture(...arguments_);
  if (!captured.ok) return captured;
  return ok({
    stdout: captured.value.stdout.toString("utf8"),
    stderr: captured.value.stderr,
    stdoutBytes: captured.value.stdout.byteLength,
  });
};

export const packageChangeRefusal = (
  operation: string,
  serial: string,
  error: AnalysisError,
): Result<never, AnalysisError> | undefined => {
  const run = adbExitedRunOf(error);
  if (run === undefined) return undefined;
  const reason = packageChangeFailureReason(
    `${run.capturedOutput.stdout}\n${run.stderr}`,
  );
  return reason === null
    ? undefined
    : err(
        unsupportedTarget(operation, serial, "android-package", reason, {
          cause: error,
        }),
      );
};

export interface AdbPathProbe {
  readonly matches: boolean;
  readonly capturedOutput: {
    readonly stdout: string;
    readonly stderr: string;
    readonly stdout_bytes: number;
    readonly stderr_bytes: number;
    readonly exit_code: 0 | 1;
    readonly signal: null;
    readonly truncated: false;
  };
}
const completedAdbPathProbe = (
  matches: boolean,
  stderr: string,
): AdbPathProbe => ({
  matches,
  capturedOutput: {
    stdout: "",
    stderr,
    stdout_bytes: 0,
    stderr_bytes: Buffer.byteLength(stderr),
    exit_code: matches ? 0 : 1,
    signal: null,
    truncated: false,
  },
});
const recognizedProbeStderr = (stderr: string): boolean =>
  stderr === "" || hasOnlySuccessfulAdbStartupNotices(stderr);

export const probeAdbPathExistence = async (
  operation: string,
  serial: string,
  path: string,
  host: AdbCommandHost,
  limits: AdbRunLimits,
  signal: AbortSignal | undefined,
): Promise<Result<AdbPathProbe, AnalysisError>> => {
  return probeAdbPath(operation, serial, path, host, limits, signal, "-e");
};

export const probeAdbPathDirectory = async (
  operation: string,
  serial: string,
  path: string,
  host: AdbCommandHost,
  limits: AdbRunLimits,
  signal: AbortSignal | undefined,
): Promise<Result<AdbPathProbe, AnalysisError>> =>
  probeAdbPath(operation, serial, path, host, limits, signal, "-d");

const probeAdbPath = async (
  operation: string,
  serial: string,
  path: string,
  host: AdbCommandHost,
  limits: AdbRunLimits,
  signal: AbortSignal | undefined,
  predicate: "-d" | "-e",
): Promise<Result<AdbPathProbe, AnalysisError>> => {
  const fact =
    predicate === "-d" ? "destination_directory" : "destination_existence";
  let exitCode = 0;
  const probed = await runAdbCapture(
    operation,
    { device: serial, path },
    host,
    adbArguments(serial, ["shell", "test", predicate, path]),
    { ...limits, volatileOutput: true },
    signal,
    (run) => {
      exitCode = run.exitCode;
      if (
        (run.exitCode === 0 || run.exitCode === 1) &&
        run.stdout.length === 0 &&
        recognizedProbeStderr(run.stderr)
      )
        return undefined;
      if (run.exitCode === 0)
        return new AnalysisProtocolError(
          `The ADB path ${predicate === "-d" ? "directory" : "existence"} probe returned unexpected output; destination status is unknown`,
          {
            diagnostics: { [fact]: "unknown" },
            capturedOutput: run.capturedOutput,
          },
        );
      const failure = adbExitFailure(operation, { device: serial, path }, run);
      return !(failure instanceof AdbProtocolError)
        ? failure
        : new AnalysisProtocolError(failure.message, {
            cause: failure,
            diagnostics: { [fact]: "unknown" },
            capturedOutput: run.capturedOutput,
          });
    },
  );
  if (!probed.ok) return probed;
  return ok(completedAdbPathProbe(exitCode === 0, probed.value.stderr));
};
