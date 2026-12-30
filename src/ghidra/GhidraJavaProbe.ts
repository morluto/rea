import { systemCodeFromError } from "../kernel/reportedSystemCode.js";
import type { ProcessInspectionFailure } from "../process/ProcessInspectionCleanup.js";
import { HOST_PLATFORM } from "../platform/HostPlatform.js";
import { launcherFailureOf } from "../process/launchFailure.js";
import { classifyLaunchFailure } from "../process/classifyProviderOutcome.js";
import { GhidraAdmissionError } from "./GhidraAdmissionError.js";
import {
  retainOwnedCommandCleanup,
  processInspectionCancellationError,
  processInspectionFailure,
  bindProcessInspectionCancellations,
} from "../providers/OwnedCommandCleanup.js";
import { analysisClientFailureForOperation } from "../providers/AnalysisClientFailure.js";
import { randomUUID } from "node:crypto";
import { AnalysisError } from "../domain/analysisErrorBase.js";
import { cancelledBy, carriedReason } from "../domain/analysisErrorCore.js";
import { ProviderAdapterError } from "../domain/providerAdapterError.js";
import { ownershipPreparationError } from "../providers/ownedProcessAvailability.js";
import { analysisErrorWithCleanupDependencies } from "../domain/analysisErrorCleanup.js";
import { jsonValueSchema } from "../domain/jsonValue.js";
import type { RetainedResourceScope } from "../ports/AnalysisProvider.js";
import { DarwinProcessOwnershipInspectionError } from "../process/DarwinProcessRunTokenReader.js";
import {
  processOwnershipAdmissionFailure,
  type ProcessOwnershipAdmissionFailureFacts,
} from "../process/ProcessOwnershipObservation.js";
import {
  OwnedCommandFailure,
  preparationHostCapacityFailure,
  runOwnedCommand,
  prepareOwnedCommand,
} from "../process/OwnedCommand.js";
import type { ProviderProcessSnapshot } from "../process/ProviderProcess.js";
import { utf8HeadExcerpt } from "../domain/utf8HeadExcerpt.js";
import { isExecutableFileSync } from "../filesystem/regularFileProbe.js";
import { posix, win32 } from "node:path";
import { err, ok, type Result } from "../domain/result.js";
import type { AnalysisCapturedOutput } from "../domain/analysisErrorBase.js";
import { errorMessage } from "../kernel/errorMessage.js";

const JAVA_PROBE_MAX_OUTPUT_BYTES = 1024 * 1024;
const GHIDRA_JAVA_PROBE_TIMEOUT_MS = 15_000;

export interface GhidraJavaObservation {
  readonly version: string;
  readonly major: number;
  readonly home: string;
  readonly bits: number | null;
  readonly unparsedBits?: string;
  readonly runtime: "jdk" | "jre";
  readonly vmName?: string;
  readonly osArch?: string;
  readonly osName?: string;
}

export interface GhidraJavaProbeFailure {
  readonly inspectionFailure?: ProcessInspectionFailure;
  readonly _tag: "GhidraJavaProbeFailure";
  readonly code:
    | "runtime_missing"
    | "runtime_unavailable"
    | "version_unresolved";
  readonly detail: string;
  readonly cancellation?: { readonly reason: unknown };
  readonly processErrorCode?: string;
  readonly processObservationFailure?: ProcessOwnershipAdmissionFailureFacts;
  readonly timeoutMs?: number;
  readonly output?: AnalysisCapturedOutput;
  readonly properties?: {
    readonly version: string | null;
    readonly home: string | null;
    readonly vmName: string | null;
    readonly osArch: string | null;
    readonly osName: string | null;
    readonly bits: number | null;
  };
}

const JAVA_DIAGNOSTIC_STREAM_BYTES = 8192;
const capturedProbeOutput = (
  observed: ProviderProcessSnapshot,
): AnalysisCapturedOutput => {
  const stdout = utf8HeadExcerpt(
    observed.stdout.text,
    JAVA_DIAGNOSTIC_STREAM_BYTES,
  );
  const stderr = utf8HeadExcerpt(
    observed.stderr.text,
    JAVA_DIAGNOSTIC_STREAM_BYTES,
  );
  return {
    stdout: stdout.text,
    stderr: stderr.text,
    truncated:
      stdout.truncated ||
      stderr.truncated ||
      observed.diagnosticTruncated === true ||
      observed.outputIncomplete === true,
    stdout_bytes: observed.stdout.observedBytes,
    stderr_bytes: observed.stderr.observedBytes,
    exit_code: observed.exitCode ?? null,
    signal: observed.signal ?? null,
  };
};

export interface GhidraJavaProbeOptions {
  readonly resourceOwner: RetainedResourceScope;
  readonly signal?: AbortSignal;
  readonly launcher?: NonNullable<
    Parameters<typeof runOwnedCommand>[2]
  >["launcher"];
  readonly timeoutMs?: number;
}

export const probeGhidraJava = async (
  command: string,
  environment: NodeJS.ProcessEnv,
  options: GhidraJavaProbeOptions,
): Promise<
  Result<GhidraJavaObservation, GhidraJavaProbeFailure | AnalysisError>
> => {
  try {
    return await options.resourceOwner.run(() =>
      observeGhidraJava(command, environment, options),
    );
  } catch (cause: unknown) {
    return err(
      analysisClientFailureForOperation(cause, "ghidra", "ghidra:java"),
    );
  }
};

const observeGhidraJava = async (
  command: string,
  environment: NodeJS.ProcessEnv,
  options: GhidraJavaProbeOptions,
): Promise<
  Result<GhidraJavaObservation, GhidraJavaProbeFailure | AnalysisError>
> => {
  const timeoutMs = options.timeoutMs ?? GHIDRA_JAVA_PROBE_TIMEOUT_MS;
  let interpreted:
    | Result<GhidraJavaObservation, GhidraJavaProbeFailure>
    | undefined;
  try {
    await prepareOwnedCommand(options.signal);
    await runOwnedCommand(
      {
        command,
        arguments: [
          "-Dstdout.encoding=UTF-8",
          "-Dstderr.encoding=UTF-8",
          "-Dsun.stdout.encoding=UTF-8",
          "-Dsun.stderr.encoding=UTF-8",
          "-XX:-UsePerfData",
          "-XshowSettings:properties",
          "-version",
        ],
        runId: randomUUID(),
        expectedCommand: null,
        hostEnvironment: environment,
        sweepTokenOwnedProcesses: true,
      },
      {
        timeoutMs,
        diagnosticBytes: JAVA_PROBE_MAX_OUTPUT_BYTES,
        acceptNonZeroExit: true,
        observeCompleted: (snapshot) => {
          interpreted = parseGhidraJavaOutput(command, snapshot);
        },
      },
      {
        signal: options.signal,
        ...(options.launcher === undefined
          ? {}
          : { launcher: options.launcher }),
      },
    );
    if (interpreted === undefined)
      throw new GhidraAdmissionError("output_unobserved");
    return interpreted;
  } catch (cause: unknown) {
    const commandFailure =
      cause instanceof OwnedCommandFailure ? cause : undefined;
    const preparation = processInspectionFailure(cause);
    const output =
      commandFailure?.snapshot === undefined || commandFailure.snapshot === null
        ? preparation instanceof DarwinProcessOwnershipInspectionError
          ? preparation.capturedOutput
          : undefined
        : capturedProbeOutput(commandFailure.snapshot);
    if (
      interpreted !== undefined &&
      !interpreted.ok &&
      commandFailure?.cancellation !== undefined
    )
      Object.defineProperty(interpreted.error, "cancellation", {
        value: commandFailure.cancellation,
      });
    const inspectionCancellation =
      commandFailure === undefined ||
      commandFailure.preparationFailure !== undefined
        ? processInspectionCancellationError(cause, "ghidra:java")
        : undefined;
    const cleanups = retainOwnedCommandCleanup(
      cause,
      options.resourceOwner,
      "ghidra",
      "ghidra:java",
    );
    let primary: AnalysisError | undefined;
    if (interpreted !== undefined && !interpreted.ok) {
      if (cleanups.length === 0) return interpreted;
      primary = probeFailureError(interpreted.error, cause);
    } else if (
      commandFailure?.reason === "cancelled" &&
      commandFailure.cancellation !== undefined
    ) {
      primary =
        inspectionCancellation ??
        cancelledBy(
          "ghidra:java",
          carriedReason(commandFailure.cancellation.reason),
          {
            ...(output === undefined ? {} : { capturedOutput: output }),
            ...(interpreted?.ok === true
              ? {
                  diagnostics: {
                    java_observation: jsonValueSchema.parse(interpreted.value),
                  },
                }
              : {}),
          },
        );
    } else if (inspectionCancellation !== undefined) {
      primary = inspectionCancellation;
    } else if (
      interpreted?.ok === true &&
      commandFailure?.cleanupOwner !== undefined
    ) {
      primary = new ProviderAdapterError("ghidra", "ghidra:java", {
        cause,
        ...(output === undefined ? {} : { capturedOutput: output }),
        diagnostics: {
          java_observation: jsonValueSchema.parse(interpreted.value),
          stage: "cleanup",
          ...(commandFailure.cancellation === undefined
            ? {}
            : { cancellation_observed: true }),
        },
      });
    } else if (
      preparation !== undefined &&
      commandFailure?.reason !== "timeout" &&
      preparationHostCapacityFailure(cause) === undefined
    ) {
      primary = ownershipPreparationError(
        "ghidra",
        "ghidra:java",
        cause,
        output,
      );
    } else if (cause instanceof AnalysisError) {
      primary = cause;
    }
    const launch =
      preparationHostCapacityFailure(cause) ??
      launcherFailureOf(commandFailure?.processError ?? cause);
    if (
      primary === undefined &&
      (launch?.kind === "host-exhausted" || launch?.kind === "argument-list")
    )
      primary = classifyLaunchFailure(launch, {
        providerId: "ghidra",
        operation: "ghidra:java",
        fixedArguments: true,
        command,
        details: { cause, diagnostics: { java_executable: command } },
      });
    if (primary === undefined) {
      const processObservationFailure =
        processOwnershipAdmissionFailure(commandFailure?.processError) ??
        processOwnershipAdmissionFailure(cause);
      const code =
        commandFailure?.reason === "timeout"
          ? "ETIMEDOUT"
          : commandFailure?.reason === "output-limit"
            ? "ENOBUFS"
            : (processObservationFailure?.admissionCode ??
              systemCodeFromError(commandFailure?.processError ?? cause));
      const detail =
        processObservationFailure === undefined
          ? `${command}: ${errorMessage(cause)}`
          : `Host process ownership observation failed (${processObservationFailure.admissionCode}${processObservationFailure.systemCode === undefined ? "" : `, ${processObservationFailure.systemCode}`}) before probing ${command}; Java was not executed.`;
      const failed: GhidraJavaProbeFailure = {
        _tag: "GhidraJavaProbeFailure",
        code:
          launch?.kind === "missing"
            ? "runtime_missing"
            : "runtime_unavailable",
        detail,
        ...(code === undefined ? {} : { processErrorCode: code }),
        ...(processObservationFailure === undefined
          ? {}
          : { processObservationFailure }),
        ...(commandFailure?.reason === "timeout" ? { timeoutMs } : {}),
        ...(output === undefined ? {} : { output }),
      };
      if (preparation !== undefined)
        Object.defineProperty(failed, "inspectionFailure", {
          value: preparation,
        });
      if (commandFailure?.cancellation !== undefined)
        Object.defineProperty(failed, "cancellation", {
          value: commandFailure.cancellation,
        });
      if (cleanups.length === 0) return err(failed);
      primary = probeFailureError(failed, cause);
    }
    for (const cleanup of cleanups)
      primary = analysisErrorWithCleanupDependencies(
        primary,
        cleanup,
        "ghidra:java",
      );
    return err(
      bindProcessInspectionCancellations(cause, primary, "ghidra:java"),
    );
  }
};

const probeFailureError = (
  failure: GhidraJavaProbeFailure,
  cause: unknown,
): ProviderAdapterError => {
  const { output, ...facts } = failure;
  return new ProviderAdapterError("ghidra", "ghidra:java", {
    cause,
    ...(output === undefined ? {} : { capturedOutput: output }),
    diagnostics: {
      java_probe_failure: jsonValueSchema.parse(facts),
      ...(failure.cancellation === undefined
        ? {}
        : { cancellation_observed: true }),
    },
  });
};

export const parseGhidraJavaOutput = (
  command: string,
  observed: ProviderProcessSnapshot,
): Result<GhidraJavaObservation, GhidraJavaProbeFailure> => {
  if (observed.exitCode !== 0 || observed.signal !== null)
    return err({
      _tag: "GhidraJavaProbeFailure",
      code: "runtime_unavailable",
      detail: `${command}: Java exited ${String(observed.exitCode)}${observed.signal == null ? "" : ` (${observed.signal})`}`,
      output: capturedProbeOutput(observed),
    });
  const output = `${observed.stdout.text}\n${observed.stderr.text}`;
  const version = javaProperty(output, "java.version") || null;
  const home = javaProperty(output, "java.home") || null;
  const vmName = javaProperty(output, "java.vm.name");
  const osArch = javaProperty(output, "os.arch");
  const osName = javaProperty(output, "os.name");
  const reportedBits = javaProperty(output, "sun.arch.data.model");
  const parsedBits =
    reportedBits !== null && /^\d+$/.test(reportedBits)
      ? Number(reportedBits)
      : null;
  const bits =
    parsedBits !== null && Number.isSafeInteger(parsedBits) ? parsedBits : null;
  const major = version === null ? undefined : javaMajor(version);
  if (version === null || home === null || major === undefined)
    return err({
      _tag: "GhidraJavaProbeFailure",
      code: "version_unresolved",
      detail: `${command}: successful Java probe did not establish a valid java.version and nonempty java.home`,
      output: capturedProbeOutput(observed),
      properties: { version, home, vmName, osArch, osName, bits },
    });
  return ok({
    version,
    major,
    home,
    ...(vmName === null ? {} : { vmName }),
    ...(osArch === null ? {} : { osArch }),
    ...(osName === null ? {} : { osName }),
    bits,
    ...(reportedBits === null || bits !== null
      ? {}
      : { unparsedBits: reportedBits }),
    runtime: isExecutableFileSync(
      (HOST_PLATFORM.platform === "win32" ? win32 : posix).join(
        home,
        "bin",
        HOST_PLATFORM.platform === "win32" ? "javac.exe" : "javac",
      ),
    )
      ? "jdk"
      : "jre",
  });
};
const javaProperty = (output: string, name: string): string | null =>
  new RegExp(
    `^[ \\t]*${name.replaceAll(".", "\\.")} = ([^\\r\\n]*)\\r?$`,
    "mu",
  ).exec(output)?.[1] ?? null;

// Runtime.Version's numeric/pre-release/build grammar; Java 8 used 1.8.0_... .
// https://docs.oracle.com/en/java/javase/24/docs/api/java.base/java/lang/Runtime.Version.html
const javaMajor = (version: string): number | undefined => {
  const legacy =
    /^1\.([1-8])(?:\.[0-9]+)*(?:_[0-9]+)?(?:-[-a-zA-Z0-9.]+)?$/u.exec(version);
  if (legacy?.[1] !== undefined) return Number(legacy[1]);
  const modern =
    /^(?<number>[1-9][0-9]*(?:(?:\.0)*\.[1-9][0-9]*)*)(?:(?:-[a-zA-Z0-9]+)?\+(?<build>0|[1-9][0-9]*)(?:-[-a-zA-Z0-9.]+)?|-[a-zA-Z0-9]+(?:-[-a-zA-Z0-9.]+)?|\+-[-a-zA-Z0-9.]+)?$/u.exec(
      version,
    );
  const number = modern?.groups?.number;
  if (number === undefined) return undefined;
  const parts = number.split(".").map(Number);
  const build = modern?.groups?.build;
  if (
    [...parts, ...(build === undefined ? [] : [Number(build)])].some(
      (value) => !Number.isSafeInteger(value) || value > 0x7fffffff,
    )
  )
    return undefined;
  return parts[0];
};
