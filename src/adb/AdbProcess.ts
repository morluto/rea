import { randomUUID } from "node:crypto";

import {
  AnalysisError,
  type AnalysisCapturedOutput,
} from "../domain/analysisErrorBase.js";
import { analysisErrorWithCancellation } from "../domain/analysisErrorCancellation.js";
import { analysisErrorWithCleanupDependencies } from "../domain/analysisErrorCleanup.js";
import {
  AnalysisProtocolError,
  cancelledBy,
  carriedReason,
} from "../domain/analysisErrorCore.js";
import { capturedProviderOutput } from "../process/capturedProviderOutput.js";
import { DarwinProcessOwnershipInspectionError } from "../process/DarwinProcessRunTokenReader.js";
import {
  launcherFailureOf,
  type LauncherFailure,
} from "../process/launchFailure.js";
import {
  OwnedCommandFailure,
  OwnedCommandStdoutBytes,
  prepareOwnedCommand,
  preparationHostCapacityFailure,
  runOwnedCommand,
} from "../process/OwnedCommand.js";
import type {
  ProcessTerminationPolicy,
  ProviderProcessSnapshot,
} from "../process/ProviderProcess.js";
import {
  bindProcessInspectionCancellations,
  processInspectionCancellationError,
  processInspectionFailure,
  retainArtifactCommandCleanup,
} from "../providers/OwnedCommandCleanup.js";
import { ownershipPreparationError } from "../providers/ownedProcessAvailability.js";
import type { ArtifactResourceScope } from "../resources/index.js";
import type { AdbBinarySelection } from "./AdbConfiguration.js";

export interface AdbCommandHost extends AdbBinarySelection {
  readonly resources: ArtifactResourceScope;
  readonly startServer?: () => Promise<
    import("../domain/result.js").Result<
      { readonly daemonStarted: boolean },
      AnalysisError
    >
  >;
  readonly launcher?: NonNullable<
    Parameters<typeof runOwnedCommand>[2]
  >["launcher"];
}

const ADB_TERMINATION: ProcessTerminationPolicy = {
  signal: "SIGTERM",
  graceMs: 5_000,
};

export interface AdbExitedRun {
  readonly stdout: Buffer;
  readonly stderr: string;
  readonly exitCode: number;
  readonly capturedOutput: AnalysisCapturedOutput;
}

export interface AdbRunFailure {
  readonly cause: unknown;
  readonly command: OwnedCommandFailure | undefined;
  readonly launch: LauncherFailure | undefined;
  readonly capturedOutput: AnalysisCapturedOutput | undefined;
  readonly exited: AdbExitedRun | undefined;
}

export type AdbRunOutcome =
  | { readonly ok: true; readonly run: AdbExitedRun }
  | { readonly ok: false; readonly failure: AdbRunFailure };

const exitedRun = (
  snapshot: ProviderProcessSnapshot,
  stdout: Buffer,
  exitCode: number,
): AdbExitedRun => {
  let capturedOutput: AnalysisCapturedOutput | undefined;
  return {
    stdout,
    stderr: snapshot.stderr.text,
    exitCode,
    get capturedOutput(): AnalysisCapturedOutput {
      return (capturedOutput ??= {
        stdout: stdout.toString("utf8"),
        stderr: snapshot.stderr.text,
        stdout_bytes: stdout.byteLength,
        stderr_bytes: snapshot.stderr.observedBytes,
        exit_code: exitCode,
        signal: null,
        truncated: false,
      });
    },
  };
};

const failureOutput = (
  command: OwnedCommandFailure | undefined,
  cause: unknown,
  stdout: Buffer,
): AnalysisCapturedOutput | undefined => {
  if (command?.snapshot == null) {
    const preparation = processInspectionFailure(cause);
    return preparation instanceof DarwinProcessOwnershipInspectionError
      ? preparation.capturedOutput
      : undefined;
  }
  const observed = capturedProviderOutput(command.snapshot);
  return {
    ...observed,
    stdout: stdout.toString("utf8"),
    stdout_bytes: stdout.byteLength,
    truncated:
      observed.truncated ||
      command.reason === "output-limit" ||
      command.snapshot.outputIncomplete === true,
  };
};

export const runAdbProcess = async (
  host: AdbCommandHost,
  arguments_: readonly string[],
  limits: { readonly timeoutMs: number; readonly maxOutputBytes: number },
  signal: AbortSignal | undefined,
): Promise<AdbRunOutcome> => {
  const stdout = new OwnedCommandStdoutBytes();
  let exited: AdbExitedRun | undefined;
  try {
    await prepareOwnedCommand(signal);
    await runOwnedCommand(
      {
        command: host.binary,
        arguments: arguments_,
        runId: `rea-adb-${randomUUID()}`,
        hostEnvironment: host.environment,
      },
      {
        timeoutMs: limits.timeoutMs,
        diagnosticBytes: limits.maxOutputBytes,
        stdout,
        maxStdoutBytes: limits.maxOutputBytes,
        acceptNonZeroExit: true,
        termination: ADB_TERMINATION,
        observeCompleted: (snapshot) => {
          if (typeof snapshot.exitCode === "number")
            exited = exitedRun(snapshot, stdout.bytes, snapshot.exitCode);
        },
      },
      {
        signal,
        ...(host.launcher === undefined ? {} : { launcher: host.launcher }),
      },
    );
    if (exited === undefined)
      throw new OwnedCommandFailure(
        "process",
        "adb completed without an exit status",
      );
    return { ok: true, run: exited };
  } catch (cause: unknown) {
    const command = cause instanceof OwnedCommandFailure ? cause : undefined;
    return {
      ok: false,
      failure: {
        cause,
        command,
        launch:
          launcherFailureOf(command?.processError ?? cause) ??
          preparationHostCapacityFailure(cause),
        capturedOutput:
          exited === undefined
            ? failureOutput(command, cause, stdout.bytes)
            : exited.capturedOutput,
        exited,
      },
    };
  }
};

const retainedOrPreparationError = (
  operation: string,
  { cause, command, capturedOutput }: AdbRunFailure,
  cleanup: AnalysisError | undefined,
): AnalysisError | undefined => {
  if (preparationHostCapacityFailure(cause) !== undefined) return undefined;
  if (cleanup !== undefined) return cleanup;
  return command?.reason === "timeout" ||
    processInspectionFailure(cause) === undefined
    ? undefined
    : ownershipPreparationError("adb", operation, cause, capturedOutput);
};

export const adbRunFailureError = (
  operation: string,
  host: AdbCommandHost,
  failure: AdbRunFailure,
  classify: (failure: AdbRunFailure) => AnalysisError | undefined,
): AnalysisError => {
  const { cause, command } = failure;
  const completed =
    failure.exited === undefined ? undefined : classify(failure);
  const cleanups = retainArtifactCommandCleanup(
    cause,
    host.resources,
    operation,
    failure.exited === undefined || completed !== undefined
      ? undefined
      : { capturedOutput: failure.exited.capturedOutput },
  );
  const inspectionCancellation =
    command === undefined || command.preparationFailure !== undefined
      ? processInspectionCancellationError(cause, operation)
      : undefined;
  const commandCancellation =
    command?.reason === "cancelled" && command.cancellation !== undefined
      ? (inspectionCancellation ??
        cancelledBy(
          operation,
          carriedReason(command.cancellation.reason),
          failure.capturedOutput === undefined
            ? {}
            : { capturedOutput: failure.capturedOutput },
        ))
      : inspectionCancellation;
  let primary: AnalysisError;
  if (completed !== undefined)
    primary =
      commandCancellation === undefined
        ? completed
        : analysisErrorWithCancellation(completed, commandCancellation);
  else if (commandCancellation !== undefined) primary = commandCancellation;
  else if (command === undefined && cause instanceof AnalysisError)
    primary = cause;
  else
    primary =
      retainedOrPreparationError(operation, failure, cleanups[0]) ??
      classify(failure) ??
      new AnalysisProtocolError(`adb failed for ${operation}`, { cause });
  for (const cleanup of cleanups)
    if (cleanup !== primary)
      primary = analysisErrorWithCleanupDependencies(
        primary,
        cleanup,
        operation,
      );
  return bindProcessInspectionCancellations(cause, primary, operation);
};
