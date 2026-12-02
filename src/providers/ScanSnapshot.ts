import type { BigIntStats } from "node:fs";
import { open, type FileHandle } from "node:fs/promises";

import {
  AnalysisCleanupLease,
  ArtifactReaderFailure,
  ArtifactResourceScope,
  completedStableArtifactStream,
  streamStableArtifact,
  withArtifactFileHandle,
} from "../resources/index.js";
import { PrivateRuntimeRoot } from "../process/PrivateRuntimeRoot.js";
import { privateWorkspaceFailure } from "../process/privateWorkspaceFailure.js";
import {
  AnalysisError,
  primaryAnalysisError,
  type AnalysisPartialObservation,
} from "../domain/analysisErrorBase.js";
import { cancelledBy, carriedReason } from "../domain/analysisErrorCore.js";
import { analysisErrorWithCancellation } from "../domain/analysisErrorCancellation.js";
import { ProviderAdapterError } from "../domain/providerAdapterError.js";
import type { Result } from "../domain/result.js";
import { OwnedCommandFailure } from "../process/OwnedCommand.js";
import { providerOutcomeOf } from "../process/ProviderOutcome.js";
import { capturedProviderOutput } from "../process/capturedProviderOutput.js";
import {
  classifyProviderOutcome,
  type ProviderOutcomeContext,
} from "../process/classifyProviderOutcome.js";
import {
  processInspectionCancellationError,
  retainArtifactCommandCleanup,
  retainProcessInspectionCleanup,
} from "./OwnedCommandCleanup.js";
import { analysisErrorWithCleanupDependencies } from "../domain/analysisErrorCleanup.js";
import { ProviderCleanupError } from "../domain/providerCleanupError.js";
import {
  RuntimeControlUnavailableError,
  runtimeControlCapabilityError,
} from "../domain/runtimeControlUnavailableError.js";

/** The provider and operation a scan snapshot's failures are attributed to. */
export interface ScanSnapshotOwner {
  readonly providerId: string;
  readonly operation: string;
}

/** The private root a scan snapshot lives in; tests substitute one. */
export type ScanSnapshotRoot = Pick<PrivateRuntimeRoot, "path" | "close">;

/** One selected file's completed digest and byte count before later failures. */
export interface CompletedFileIdentity {
  readonly path: string;
  readonly sha256: string;
  readonly bytes: number;
}

/** One selected file staged into the private snapshot with its hashed identity. */
export interface StagedSnapshotFile {
  readonly callerPath: string;
  readonly snapshotPath: string;
  readonly sha256: string;
  readonly bytes: number;
  readonly state: BigIntStats;
}

/**
 * Per-scan cleanup owner: closes child file handles and any retained command
 * before removing the private snapshot root, and retries in that order.
 */
export class ScanSnapshot {
  readonly files = new ArtifactResourceScope();
  #rootClosed = false;

  constructor(readonly root: ScanSnapshotRoot) {}

  get path(): string {
    return this.root.path;
  }

  get hasPendingFiles(): boolean {
    return this.files.hasPending;
  }

  get cleanupResources(): readonly string[] {
    return [
      ...new Set([
        ...this.files.cleanupResources,
        ...(this.#rootClosed ? [] : [this.root.path]),
      ]),
    ];
  }

  async close(): Promise<void> {
    await this.files.close();
    if (!this.#rootClosed) {
      await this.root.close();
      this.#rootClosed = true;
    }
  }
}

/** Create the private snapshot root for one scan, typed as a provider failure. */
export const createScanSnapshot = async (
  owner: ScanSnapshotOwner,
  prefix: string,
  platform: NodeJS.Platform,
  createRuntime?: () => Promise<ScanSnapshotRoot>,
): Promise<ScanSnapshot> => {
  try {
    return new ScanSnapshot(
      createRuntime === undefined
        ? await PrivateRuntimeRoot.create({ prefix, platform })
        : await createRuntime(),
    );
  } catch (cause: unknown) {
    if (cause instanceof RuntimeControlUnavailableError)
      throw runtimeControlCapabilityError(
        owner.providerId,
        owner.operation,
        cause,
      );
    throw privateWorkspaceFailure(
      owner.providerId,
      owner.operation,
      cause,
      null,
    );
  }
};

export interface StageSnapshotFileOptions {
  readonly openSnapshotFile?:
    | ((path: string) => Promise<FileHandle>)
    | undefined;
  /** Sees every byte staged, unchanged, in order. */
  readonly observe?: (chunk: Buffer) => void;
  readonly onIdentity?: (identity: CompletedFileIdentity) => void;
}

/**
 * Copy one stable caller-selected file into the snapshot while hashing it, so
 * the child reads only bytes whose digest this Evidence reports.
 */
export const stageSnapshotFile = async (
  owner: ScanSnapshotOwner,
  snapshot: ScanSnapshot,
  sourcePath: string,
  destinationPath: string,
  maxFileBytes: number,
  signal: AbortSignal | undefined,
  options: StageSnapshotFileOptions = {},
): Promise<StagedSnapshotFile> => {
  const { observe, onIdentity, openSnapshotFile } = options;
  const workspaceFailure = (cause: unknown) =>
    privateWorkspaceFailure(
      owner.providerId,
      owner.operation,
      cause,
      snapshot.path,
    );
  let destHandle;
  try {
    destHandle =
      openSnapshotFile === undefined
        ? await open(destinationPath, "wx", 0o600)
        : await openSnapshotFile(destinationPath);
  } catch (cause: unknown) {
    throw workspaceFailure(cause);
  }
  return withArtifactFileHandle(
    destinationPath,
    destHandle,
    snapshot.files,
    signal,
    async (dest) => {
      const writeChunk = async (bytes: Buffer): Promise<void> => {
        if (bytes.length === 0) return;
        try {
          await dest.writeFile(bytes);
        } catch (cause: unknown) {
          throw workspaceFailure(cause);
        }
      };
      let streamed;
      try {
        streamed = await streamStableArtifact(sourcePath, maxFileBytes, {
          retainBytes: () => 0,
          signal,
          resourceScope: snapshot.files,
          onChunk: async (chunk) => {
            observe?.(chunk);
            await writeChunk(chunk);
          },
        });
      } catch (cause: unknown) {
        const completed = completedStableArtifactStream(cause);
        if (completed !== undefined)
          onIdentity?.({
            path: sourcePath,
            sha256: completed.sha256,
            bytes: completed.size,
          });
        throw cause;
      }
      onIdentity?.({
        path: sourcePath,
        sha256: streamed.sha256,
        bytes: streamed.size,
      });
      const state = await dest.stat({ bigint: true });
      return {
        callerPath: sourcePath,
        snapshotPath: destinationPath,
        sha256: streamed.sha256,
        bytes: streamed.size,
        state,
      };
    },
  );
};

/**
 * Run one scan inside its snapshot, then release the snapshot through the
 * provider's resource scope. A snapshot whose child handles or process are
 * still open is retained, never removed; a failed release is composed onto
 * the scan's failure, bound to its lease so the provider retries it.
 */
export const runInScanSnapshot = async <T extends AnalysisPartialObservation>(
  owner: ScanSnapshotOwner,
  resources: ArtifactResourceScope,
  snapshot: ScanSnapshot,
  signal: AbortSignal | undefined,
  scan: () => Promise<T>,
): Promise<T> => {
  let outcome:
    | { readonly kind: "completed"; readonly value: T }
    | { readonly kind: "failed"; readonly cause: unknown };
  try {
    outcome = { kind: "completed", value: await scan() };
  } catch (cause: unknown) {
    outcome = { kind: "failed", cause };
  }
  const scanLease = AnalysisCleanupLease.forCloseOwner(snapshot, snapshot.path);
  const scanOwner = {
    kind: "lease" as const,
    resource: snapshot.path,
    lease: scanLease,
  };
  const completed = outcome.kind === "completed" ? outcome.value : undefined;
  const cleanupOutcome = ():
    | { readonly kind: "completed" }
    | { readonly kind: "failed"; readonly cause: unknown } => {
    if (outcome.kind === "failed")
      return { kind: "failed", cause: outcome.cause };
    if (signal?.aborted)
      return {
        kind: "failed",
        cause: new ArtifactReaderFailure(
          "cancelled",
          "Artifact read cancelled",
          {
            cause: signal.reason,
            partialObservation: outcome.value,
          },
        ),
      };
    return { kind: "completed" };
  };
  const composeSnapshotCleanup = (
    primary: AnalysisError,
    lease: AnalysisCleanupLease,
    failure: { readonly reason: string; readonly cause?: unknown },
  ): AnalysisError => {
    const scanCleanup = new ProviderCleanupError(
      owner.providerId,
      [snapshot.path],
      { reason: failure.reason },
      {
        operation: owner.operation,
        ...(failure.cause === undefined ? {} : { cause: failure.cause }),
      },
    );
    scanCleanup.bindCleanupResourceOwner(lease);
    lease.bindCleanupError(scanCleanup);
    return analysisErrorWithCleanupDependencies(
      primary,
      scanCleanup,
      owner.operation,
    );
  };
  // Never remove the snapshot root while child handles or the child
  // process remain open; retain the ordered per-scan owner to retry
  // child cleanup first and root removal second.
  if (snapshot.hasPendingFiles) {
    resources.retain(scanOwner);
    const pendingReason = `Snapshot directory ${snapshot.path} remains owned until child handles close`;
    if (outcome.kind === "failed" && outcome.cause instanceof AnalysisError)
      throw composeSnapshotCleanup(outcome.cause, scanLease, {
        reason: pendingReason,
      });
    throw resources.cleanupFailure(
      cleanupOutcome(),
      [
        {
          kind: "failed",
          cause: new Error(pendingReason),
          owner: scanOwner,
          lease: scanLease,
        },
      ],
      completed,
    );
  }
  const release = await resources.release(scanOwner);
  if (release.kind === "failed") {
    if (outcome.kind === "failed" && outcome.cause instanceof AnalysisError)
      throw composeSnapshotCleanup(outcome.cause, release.lease, {
        reason: ArtifactReaderFailure.cleanupObservation(
          release.cause,
          snapshot.path,
        ).reason,
        cause: release.cause,
      });
    throw resources.cleanupFailure(cleanupOutcome(), [release], completed);
  }
  if (outcome.kind === "failed") throw outcome.cause;
  if (signal?.aborted)
    throw cancelledBy(owner.operation, signal, {
      partialObservation: outcome.value,
    });
  return outcome.value;
};

/**
 * Classify one failed scan command run. Output that completed but could not
 * be parsed stays the primary failure, with the run's cancellation and
 * timeout kept beside it; any other failure is classified through the shared
 * command outcome owner. Unresolved process cleanup moves to `resources`,
 * which retries it before the next run and on close.
 */
export const scanCommandFailure = (
  owner: ScanSnapshotOwner,
  cause: unknown,
  completed: Result<unknown, AnalysisError> | undefined,
  context: ProviderOutcomeContext,
  resources: ArtifactResourceScope,
  signal: AbortSignal | undefined,
) => {
  const { providerId, operation } = owner;
  if (completed !== undefined && !completed.ok) {
    let failure = retainProcessInspectionCleanup(
      cause,
      completed.error,
      resources,
      operation,
    );
    const cancellation =
      cause instanceof OwnedCommandFailure && cause.cancellation !== undefined
        ? cancelledBy(operation, carriedReason(cause.cancellation.reason))
        : signal?.aborted
          ? cancelledBy(operation, signal)
          : undefined;
    if (cancellation !== undefined)
      failure = analysisErrorWithCancellation(failure, cancellation);
    if (cause instanceof OwnedCommandFailure && cause.reason === "timeout") {
      const outcome = providerOutcomeOf(cause);
      if (outcome !== undefined)
        primaryAnalysisError(failure).retainSecondaryFailure(
          classifyProviderOutcome(outcome, context),
        );
    }
    return failure;
  }
  if (cause instanceof AnalysisError) return cause;
  const outcome = providerOutcomeOf(cause);
  // A command that exited 0 failed only because its cleanup is unproven.
  if (
    outcome?.kind === "exited" &&
    outcome.exitCode === 0 &&
    outcome.signal === null
  ) {
    const [cleanup, ...more] = retainArtifactCommandCleanup(
      cause,
      resources,
      operation,
      outcome.output === undefined
        ? undefined
        : { capturedOutput: capturedProviderOutput(outcome.output.snapshot) },
    );
    if (cleanup !== undefined)
      return more.reduce(
        (primary, failure) =>
          analysisErrorWithCleanupDependencies(primary, failure, operation),
        cleanup,
      );
  }
  const primary =
    processInspectionCancellationError(cause, operation) ??
    (outcome === undefined
      ? new ProviderAdapterError(providerId, operation, { cause })
      : classifyProviderOutcome(outcome, context));
  return retainProcessInspectionCleanup(cause, primary, resources, operation);
};
