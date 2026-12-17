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
  type AnalysisPartialObservation,
} from "../domain/analysisErrorBase.js";
import { cancelledBy, isAborted } from "../domain/analysisErrorCore.js";
import { analysisErrorWithCleanupDependencies } from "../domain/analysisErrorCleanup.js";
import { ProviderCleanupError } from "../domain/providerCleanupError.js";
import {
  RuntimeControlUnavailableError,
  runtimeControlCapabilityError,
} from "../domain/runtimeControlUnavailableError.js";

export type PrivateScanRoot = Pick<PrivateRuntimeRoot, "path" | "close">;

export interface CompletedFileIdentity {
  readonly path: string;
  readonly sha256: string;
  readonly bytes: number;
}

export interface StagedSnapshotFile {
  readonly callerPath: string;
  readonly snapshotPath: string;
  readonly sha256: string;
  readonly bytes: number;
  readonly state: BigIntStats;
}

export interface PrivateScanOwner {
  readonly providerId: string;
  readonly operation: string;
  readonly prefix: string;
  readonly platform: NodeJS.Platform;
  readonly createRuntime?: (() => Promise<PrivateScanRoot>) | undefined;
  readonly openSnapshotFile?:
    | ((path: string) => Promise<FileHandle>)
    | undefined;
}

export class PrivateScanSnapshot {
  readonly files = new ArtifactResourceScope();
  #rootClosed = false;

  constructor(readonly root: PrivateScanRoot) {}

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

const createScanRoot = async (
  owner: PrivateScanOwner,
): Promise<PrivateScanRoot> => {
  try {
    return owner.createRuntime === undefined
      ? await PrivateRuntimeRoot.create({
          prefix: owner.prefix,
          platform: owner.platform,
        })
      : await owner.createRuntime();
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

export const stageSnapshotFile = async (
  owner: PrivateScanOwner,
  snapshot: PrivateScanSnapshot,
  file: {
    readonly sourcePath: string;
    readonly destinationPath: string;
    readonly maxFileBytes: number;
  },
  signal: AbortSignal | undefined,
  options?: {
    readonly observe?: (chunk: Buffer) => void;
    readonly onIdentity?: (identity: CompletedFileIdentity) => void;
  },
): Promise<StagedSnapshotFile> => {
  const { sourcePath, destinationPath, maxFileBytes } = file;
  const observe = options?.observe;
  const onIdentity = options?.onIdentity;
  let destHandle;
  try {
    destHandle =
      owner.openSnapshotFile === undefined
        ? await open(destinationPath, "wx", 0o600)
        : await owner.openSnapshotFile(destinationPath);
  } catch (cause: unknown) {
    throw privateWorkspaceFailure(
      owner.providerId,
      owner.operation,
      cause,
      snapshot.path,
    );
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
          throw privateWorkspaceFailure(
            owner.providerId,
            owner.operation,
            cause,
            snapshot.path,
          );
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

export const scanInPrivateSnapshot = async <
  T extends AnalysisPartialObservation,
>(
  resources: ArtifactResourceScope,
  owner: PrivateScanOwner,
  signal: AbortSignal | undefined,
  work: (snapshot: PrivateScanSnapshot) => Promise<T>,
): Promise<T> =>
  resources.run(async () => {
    const { providerId, operation } = owner;
    const snapshot = new PrivateScanSnapshot(await createScanRoot(owner));
    let outcome:
      | { readonly kind: "completed"; readonly value: T }
      | { readonly kind: "failed"; readonly cause: unknown };
    try {
      outcome = { kind: "completed", value: await work(snapshot) };
    } catch (cause: unknown) {
      outcome = { kind: "failed", cause };
    }
    const scanLease = AnalysisCleanupLease.forCloseOwner(
      snapshot,
      snapshot.path,
    );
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
      if (isAborted(signal))
        return {
          kind: "failed",
          cause: new ArtifactReaderFailure(
            "cancelled",
            "Artifact read cancelled",
            { cause: signal.reason, partialObservation: outcome.value },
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
        providerId,
        [snapshot.path],
        { reason: failure.reason },
        {
          operation,
          ...(failure.cause === undefined ? {} : { cause: failure.cause }),
        },
      );
      scanCleanup.bindCleanupResourceOwner(lease);
      lease.bindCleanupError(scanCleanup);
      return analysisErrorWithCleanupDependencies(
        primary,
        scanCleanup,
        operation,
      );
    };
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
    if (isAborted(signal))
      throw cancelledBy(operation, signal, {
        partialObservation: outcome.value,
      });
    return outcome.value;
  });
