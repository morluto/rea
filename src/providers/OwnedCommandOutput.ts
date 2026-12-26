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

export interface OwnedCommandOutput {
  readonly stdout: string;
  readonly stderr: string;
  readonly outputTruncated: boolean;
  readonly stdoutInvalidUtf8: boolean;
  readonly stderrInvalidUtf8: boolean;
  readonly stdoutBytes: number;
  readonly stderrBytes: number;
  readonly code: number | null;
  readonly signal: string | null;
}

export const ownedCommandOutputFromSnapshot = (
  snapshot: ProviderProcessSnapshot,
): OwnedCommandOutput => {
  const captured = capturedProviderOutput(snapshot);
  return {
    stdout: captured.stdout,
    stderr: captured.stderr,
    outputTruncated: captured.truncated,
    stdoutInvalidUtf8: snapshot.stdout.invalidUtf8 === true,
    stderrInvalidUtf8: snapshot.stderr.invalidUtf8 === true,
    stdoutBytes: snapshot.stdout.bytes,
    stderrBytes: snapshot.stderr.bytes,
    code: captured.exit_code ?? null,
    signal: captured.signal ?? null,
  };
};

export type RetainedCleanupOwner = Pick<ProviderProcessSupervisor, "stop">;

interface OwnedCommandOutputFailureOptions extends Omit<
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

interface OwnedCommandOutputRunnerOptions {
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

const failureCode = (
  failure: OwnedCommandFailure,
  exitCode: number | null,
): number | string | null => {
  switch (failure.reason) {
    case "cancelled":
      return "ABORT_ERR";
    case "timeout":
      return "ETIMEDOUT";
    case "output-limit":
      return "ERR_CHILD_PROCESS_STDIO_MAXBUFFER";
    case "process": {
      if (failure.snapshot !== null) return exitCode;
      const code =
        failure.cause instanceof Error
          ? Reflect.get(failure.cause, "code")
          : undefined;
      return typeof code === "string" ? code : "ERR_PROVIDER_LAUNCH";
    }
  }
};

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
      if (output.signal !== null || output.code !== 0)
        throw new OwnedCommandOutputFailure(output);
      return output;
    } catch (cause) {
      if (!(cause instanceof OwnedCommandFailure)) throw cause;
      const cleanup =
        cause.cleanupFailure === null
          ? undefined
          : { reason: cause.cleanupFailure, resources: cause.resources };
      if (cause.cleanupOwner !== undefined && cleanup !== undefined)
        onCleanupOwner(cause.cleanupOwner, cleanup);
      const output =
        cause.snapshot === null
          ? {
              stdout: "",
              stderr: "",
              signal: null,
              code: null,
              outputTruncated: false,
              stdoutInvalidUtf8: false,
              stderrInvalidUtf8: false,
              stdoutBytes: 0,
              stderrBytes: 0,
            }
          : ownedCommandOutputFromSnapshot(cause.snapshot);
      throw new OwnedCommandOutputFailure({
        ...output,
        code: failureCode(cause, output.code),
        collectionFailure: cause.collectionFailure,
        ...(cleanup === undefined ? {} : { cleanup }),
        ...(cause.cleanupOwner === undefined
          ? {}
          : { cleanupOwner: cause.cleanupOwner }),
        launchFailure: cause.reason === "process" && cause.snapshot === null,
        cause,
      });
    }
  };
