import type { AnalysisCleanupObservation } from "../domain/analysisErrorBase.js";
import { randomUUID } from "node:crypto";
import { capturedProviderOutput } from "../process/capturedProviderOutput.js";
import {
  OwnedCommandFailure,
  runOwnedCommand,
} from "../process/OwnedCommand.js";
import type {
  ProviderProcessSnapshot,
  ProviderProcessSupervisor,
} from "../process/ProviderProcess.js";

/** Output facts retained by the shared owned-command provider boundary. */
export interface OwnedCommandOutput {
  readonly stdout: string;
  readonly stderr: string;
  readonly outputTruncated: boolean;
  readonly stdoutInvalidUtf8: boolean;
  readonly stderrInvalidUtf8: boolean;
  /** Bytes retained in the diagnostic text, not the full observed stream. */
  readonly stdoutBytes: number;
  readonly stderrBytes: number;
  readonly code: number | null;
  readonly signal: string | null;
}

/** Read one process snapshot once at the provider boundary. */
export const ownedCommandOutputFromSnapshot = (
  snapshot: ProviderProcessSnapshot,
): OwnedCommandOutput => {
  const captured = capturedProviderOutput(snapshot);
  return {
    stdout: captured.stdout,
    stderr: captured.stderr,
    outputTruncated: snapshot.diagnosticTruncated === true,
    stdoutInvalidUtf8: snapshot.stdout.invalidUtf8 === true,
    stderrInvalidUtf8: snapshot.stderr.invalidUtf8 === true,
    stdoutBytes: snapshot.stdout.bytes,
    stderrBytes: snapshot.stderr.bytes,
    code: snapshot.exitCode ?? null,
    signal: snapshot.signal ?? null,
  };
};

export type RetainedCleanupOwner = Pick<ProviderProcessSupervisor, "stop">;

export interface OwnedCommandOutputFailureOptions extends Omit<
  OwnedCommandOutput,
  "code"
> {
  readonly code: number | string | null;
  readonly collectionFailure?: boolean;
  readonly cleanup?: AnalysisCleanupObservation;
  readonly cleanupOwner?: RetainedCleanupOwner;
  readonly cause?: unknown;
  readonly launchFailure?: boolean;
}

/** A provider-facing failure that retains output and unresolved cleanup. */
export class OwnedCommandOutputFailure extends Error {
  readonly stdout: string;
  readonly stderr: string;
  readonly code: number | string | null;
  readonly signal: string | null;
  readonly outputTruncated: boolean;
  readonly stdoutInvalidUtf8: boolean;
  readonly stderrInvalidUtf8: boolean;
  readonly stdoutBytes: number;
  readonly stderrBytes: number;
  readonly collectionFailure: boolean;
  readonly cleanup: AnalysisCleanupObservation | undefined;
  readonly cleanupOwner: RetainedCleanupOwner | undefined;
  readonly launchFailure: boolean;

  constructor(options: OwnedCommandOutputFailureOptions) {
    super("Owned provider command did not produce a complete result.", {
      cause: options.cause,
    });
    this.stdout = options.stdout;
    this.stderr = options.stderr;
    this.code = options.code;
    this.signal = options.signal;
    this.outputTruncated = options.outputTruncated;
    this.stdoutInvalidUtf8 = options.stdoutInvalidUtf8;
    this.stderrInvalidUtf8 = options.stderrInvalidUtf8;
    this.stdoutBytes = options.stdoutBytes;
    this.stderrBytes = options.stderrBytes;
    this.collectionFailure = options.collectionFailure ?? false;
    this.cleanup = options.cleanup;
    this.cleanupOwner = options.cleanupOwner;
    this.launchFailure = options.launchFailure ?? false;
  }
}

export interface OwnedCommandOutputRunnerOptions {
  readonly env: NodeJS.ProcessEnv;
  readonly signal: AbortSignal | undefined;
  readonly timeout: number;
  readonly maxBuffer: number;
}

export type OwnedCommandOutputRunner = (
  command: string,
  arguments_: readonly string[],
  options: OwnedCommandOutputRunnerOptions,
) => Promise<OwnedCommandOutput>;

/**
 * Run one provider command through the shared owned-process primitive.
 * Provider/application adapters decide how the returned failure is projected;
 * this boundary only preserves lifecycle and capture facts.
 */
export const createOwnedCommandOutputRunner =
  (
    runOwned: typeof runOwnedCommand,
    onCleanupOwner: (
      owner: RetainedCleanupOwner,
      cleanup: AnalysisCleanupObservation,
    ) => void,
  ): OwnedCommandOutputRunner =>
  async (command, arguments_, options) => {
    const spawnEnv = { ...options.env };
    try {
      const snapshot = await runOwned(
        {
          command,
          arguments: [...arguments_],
          runId: randomUUID(),
          expectedCommand: null,
          env: spawnEnv,
          hostEnvironment: {},
          sweepTokenOwnedProcesses: true,
        },
        {
          timeoutMs: options.timeout,
          diagnosticBytes: options.maxBuffer,
          acceptNonZeroExit: true,
        },
        { signal: options.signal },
      );
      const output = ownedCommandOutputFromSnapshot(snapshot);
      if (output.signal !== null)
        throw new OwnedCommandOutputFailure({
          ...output,
          code: output.code,
          signal: output.signal,
        });
      if (output.code !== 0)
        throw new OwnedCommandOutputFailure({
          ...output,
          code: output.code,
          signal: null,
        });
      return output;
    } catch (cause) {
      if (!(cause instanceof OwnedCommandFailure)) throw cause;
      if (cause.cleanupOwner !== undefined && cause.cleanupFailure !== null)
        onCleanupOwner(cause.cleanupOwner, {
          reason: cause.cleanupFailure,
          resources: cause.resources,
        });
      const output =
        cause.snapshot === null
          ? undefined
          : ownedCommandOutputFromSnapshot(cause.snapshot);
      const launchErrorCode =
        cause.cause instanceof Error
          ? Reflect.get(cause.cause, "code")
          : undefined;
      const code =
        cause.reason === "cancelled"
          ? "ABORT_ERR"
          : cause.reason === "timeout"
            ? "ETIMEDOUT"
            : cause.reason === "output-limit"
              ? "ERR_CHILD_PROCESS_STDIO_MAXBUFFER"
              : output === undefined
                ? typeof launchErrorCode === "string"
                  ? launchErrorCode
                  : "ERR_PROVIDER_LAUNCH"
                : output.code;
      throw new OwnedCommandOutputFailure({
        stdout: output?.stdout ?? "",
        stderr: output?.stderr ?? "",
        code,
        signal: output?.signal ?? null,
        outputTruncated:
          output?.outputTruncated === true || cause.reason === "output-limit",
        stdoutInvalidUtf8: output?.stdoutInvalidUtf8 === true,
        stderrInvalidUtf8: output?.stderrInvalidUtf8 === true,
        stdoutBytes: output?.stdoutBytes ?? 0,
        stderrBytes: output?.stderrBytes ?? 0,
        ...(cause.collectionFailure ? { collectionFailure: true } : {}),
        ...(cause.cleanupFailure === null
          ? {}
          : {
              cleanup: {
                reason: cause.cleanupFailure,
                resources: cause.resources,
              },
            }),
        ...(cause.cleanupOwner === undefined
          ? {}
          : { cleanupOwner: cause.cleanupOwner }),
        launchFailure: cause.reason === "process" && output === undefined,
        cause,
      });
    }
  };
