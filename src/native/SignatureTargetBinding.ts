import { fixedAllowanceOptions } from "../domain/fixedAllowanceRemediation.js";
import { createHash } from "node:crypto";
import { addAbortListener } from "node:events";
import { constants, type BigIntStats } from "node:fs";
import { lstat, open, type FileHandle } from "node:fs/promises";
import { basename, join } from "node:path";
import type { BinaryTarget } from "../domain/binaryTargetTypes.js";
import type { InspectSignature } from "../domain/native/nativeInspection.js";
import {
  assertRegularFileActive,
  RegularFileOperationCancelled,
} from "../filesystem/RegularFile.js";
import { AnalysisError } from "../domain/analysisErrorBase.js";
import {
  AnalysisAccessDeniedError,
  AnalysisArtifactChangedError,
  AnalysisOutputError,
  cancelledBy,
  carriedReason,
  isAborted,
  AnalysisResourceConstraintError,
} from "../domain/analysisErrorCore.js";
import { InternalInvariantError } from "../domain/internalInvariant.js";
import { ProviderAdapterError } from "../domain/providerAdapterError.js";
import { ProviderCleanupError } from "../domain/providerCleanupError.js";
import { analysisErrorWithCleanupDependencies } from "../domain/analysisErrorCleanup.js";
import { analysisErrorWithCancellation } from "../domain/analysisErrorCancellation.js";
import { err, ok, type Result } from "../domain/result.js";
import { OwnedFileHandle } from "../filesystem/OwnedFileHandle.js";
import {
  ArtifactResourceScope,
  ArtifactReaderFailure,
  AnalysisCleanupLease,
  AnalysisCleanupLeaseGroup,
  bindArtifactFileCleanup,
  type ArtifactResourceOwner,
} from "../resources/index.js";
import { PrivateRuntimeRoot } from "../process/PrivateRuntimeRoot.js";
import { finalizedResult, runOwned } from "../providers/runOwned.js";

import { NATIVE_MACOS_PROVIDER_IDENTITY } from "./NativeMacosProviderIdentity.js";
import { errorMessage } from "../kernel/errorMessage.js";

type SignatureOwner = Extract<
  ArtifactResourceOwner,
  { readonly kind: "lease" }
> & {
  readonly lease: AnalysisCleanupLease;
};

export interface SignatureTargetBinding {
  readonly identity: string;
  readonly snapshotPath: string;
  readonly snapshotIdentity: string;
}

const identity = (stat: BigIntStats): string =>
  [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(":");

const changedTarget = (target: BinaryTarget, reason: string) =>
  err(
    new AnalysisArtifactChangedError("inspect_signature", target.path, reason),
  );

const signatureReadFailure = (
  target: BinaryTarget,
  cause: unknown,
): AnalysisError => {
  if (cause instanceof RegularFileOperationCancelled)
    return cancelledBy("inspect_signature", carriedReason(cause.reason));
  if (cause instanceof AnalysisError) return cause;
  const code =
    cause instanceof Error && "code" in cause ? cause.code : undefined;
  if (code === "EACCES" || code === "EPERM")
    return new AnalysisAccessDeniedError(
      "inspect_signature",
      target.path,
      code,
      { cause },
    );
  if (code === "ENOENT" || code === "ENOTDIR" || code === "ELOOP")
    return new AnalysisArtifactChangedError(
      "inspect_signature",
      target.path,
      `Registered signature target is no longer readable (${code}): ${target.path}`,
      { cause },
    );
  return new ProviderAdapterError(
    NATIVE_MACOS_PROVIDER_IDENTITY.id,
    "inspect_signature",
    {
      cause,
      diagnostics: {
        path: target.path,
        phase: "target-version-binding",
        system_code: typeof code === "string" ? code : null,
        reason: errorMessage(cause),
      },
    },
  );
};

export const withSignatureTarget = async (
  target: BinaryTarget,
  resources: ArtifactResourceScope,
  inspect: (
    binding: SignatureTargetBinding,
  ) => Promise<Result<InspectSignature, AnalysisError>>,
  signal?: AbortSignal,
  createRoot: () => Promise<Pick<PrivateRuntimeRoot, "path" | "close">> = () =>
    PrivateRuntimeRoot.create({ prefix: "rea-signature-" }),
): Promise<Result<InspectSignature, AnalysisError>> => {
  if (isAborted(signal))
    return err(cancelledBy("inspect_signature", carriedReason(signal.reason)));
  const admission = signal === undefined ? undefined : new AbortController();
  let scheduledAbort: ReturnType<typeof setImmediate> | undefined;
  const abortSubscription =
    signal === undefined || admission === undefined
      ? undefined
      : addAbortListener(signal, () => {
          const reason = signal.reason;
          scheduledAbort = setImmediate(() => admission.abort(reason));
        });
  try {
    return await resources.run(async () => {
      let root: Pick<PrivateRuntimeRoot, "path" | "close">;
      try {
        assertRegularFileActive(signal);
        root = await createRoot();
      } catch (cause: unknown) {
        const failure =
          cause instanceof RegularFileOperationCancelled
            ? signatureReadFailure(target, cause)
            : snapshotFailure(target, "create", cause);
        return err(
          isAborted(signal)
            ? analysisErrorWithCancellation(
                cause === signal.reason ? undefined : failure,
                cancelledBy("inspect_signature", signal),
              )
            : failure,
        );
      }
      const children = new ArtifactResourceScope();
      const owner: SignatureOwner = {
        kind: "lease",
        lease: new AnalysisCleanupLease(
          async () => {
            await children.close();
            await root.close();
          },
          {
            get cleanupResources() {
              return [...children.cleanupResources, root.path];
            },
          },
        ),
        resource: root.path,
      };
      const finalized = await runOwned(
        async (): Promise<Result<InspectSignature, AnalysisError>> => {
          let binding: Result<SignatureTargetBinding, AnalysisError>;
          try {
            binding = await bindSignatureTarget(
              target,
              join(root.path, basename(target.path)),
              children,
              signal,
            );
          } catch (cause: unknown) {
            return err(signatureReadFailure(target, cause));
          }
          if (!binding.ok) return binding;
          try {
            return await inspect(binding.value);
          } catch (cause: unknown) {
            if (cause instanceof InternalInvariantError) throw cause;
            return err(
              new AnalysisOutputError(
                "inspect_signature",
                "Native output parsing failed",
                { cause },
              ),
            );
          }
        },
        {
          providerId: NATIVE_MACOS_PROVIDER_IDENTITY.id,
          operation: "inspect_signature",
          signal,
          close: async (primary) => {
            const cleanup = await resources.release(owner);
            if (cleanup.kind === "failed")
              throw signatureCleanupFailure(
                target,
                [root.path],
                cleanup.cause,
                "cleanup",
                primary.ok ? primary.value : undefined,
              );
          },
          cleanupLeases: [owner.lease],
          partial: (inspected) => inspected,
        },
      );
      return finalizedResult(finalized);
    }, admission?.signal);
  } catch (cause: unknown) {
    const cancelled =
      cause instanceof ArtifactReaderFailure &&
      cause.reason === "cancelled" &&
      cause.cleanup === undefined
        ? cancelledBy("inspect_signature", carriedReason(cause.cause))
        : undefined;
    const primary = signatureReadFailure(target, cause);
    const outcome =
      cancelled ??
      (isAborted(signal)
        ? analysisErrorWithCancellation(
            cause === signal.reason ? undefined : primary,
            cancelledBy("inspect_signature", signal),
          )
        : primary);
    const retained =
      cause instanceof ArtifactReaderFailure && cause.cleanup !== undefined
        ? cause.cleanup
        : undefined;
    if (retained !== undefined) {
      const failure = signatureCleanupFailure(
        target,
        retained.resources,
        cause,
        "retry",
      );
      bindArtifactFileCleanup(cause, failure);
      return err(
        analysisErrorWithCleanupDependencies(
          outcome,
          failure,
          "inspect_signature",
        ),
      );
    }
    if (cancelled !== undefined && resources.hasPending) {
      const failure = signatureCleanupFailure(
        target,
        resources.cleanupResources,
        cause,
        "retry",
      );
      failure.bindCleanupResourceOwner({
        get cleanupResources() {
          return resources.cleanupResources;
        },
      });
      failure.bindCleanupReleaseClaim({
        get cleanupReleased() {
          return !resources.hasPending;
        },
      });
      return err(
        analysisErrorWithCleanupDependencies(
          outcome,
          failure,
          "inspect_signature",
        ),
      );
    }
    return err(outcome);
  } finally {
    abortSubscription?.[Symbol.dispose]();
    if (scheduledAbort !== undefined) clearImmediate(scheduledAbort);
  }
};

const signatureCleanupFailure = (
  target: BinaryTarget,
  resources: readonly string[],
  cause: unknown,
  phase: string,
  completed?: InspectSignature,
): AnalysisError =>
  new ProviderCleanupError(
    NATIVE_MACOS_PROVIDER_IDENTITY.id,
    resources,
    {
      reason: errorMessage(cause),
      phase: `signature-snapshot-${phase}`,
      path: target.path,
    },
    {
      operation: "inspect_signature",
      cause,
      ...(completed === undefined
        ? {}
        : { partialObservation: completed, completedObservation: completed }),
    },
  );

const snapshotFailure = (
  target: BinaryTarget,
  phase: string,
  cause: unknown,
): AnalysisError =>
  new ProviderAdapterError(
    NATIVE_MACOS_PROVIDER_IDENTITY.id,
    "inspect_signature",
    {
      cause,
      diagnostics: {
        path: target.path,
        phase: `signature-snapshot-${phase}`,
        reason: errorMessage(cause),
      },
    },
  );

const snapshotIO = async <T>(
  target: BinaryTarget,
  phase: string,
  operation: () => Promise<T>,
): Promise<T> => {
  try {
    return await operation();
  } catch (cause: unknown) {
    throw snapshotFailure(target, phase, cause);
  }
};

const SIGNATURE_COPY_CHUNK_BYTES = 1024 * 1024;

const writeAllSignatureBytes = async (
  target: BinaryTarget,
  snapshot: FileHandle,
  chunk: Buffer,
  length: number,
  fileOffset: number,
  signal?: AbortSignal,
): Promise<void> => {
  let written = 0;
  while (written < length) {
    assertRegularFileActive(signal);
    const { bytesWritten } = await snapshotIO(target, "write", () =>
      snapshot.write(chunk, written, length - written, fileOffset + written),
    );
    assertRegularFileActive(signal);
    if (bytesWritten === 0)
      throw snapshotFailure(
        target,
        "write",
        "Signature snapshot write made no progress",
      );
    written += bytesWritten;
  }
};

const copySignatureBytes = async (
  target: BinaryTarget,
  source: { readonly file: FileHandle; readonly stat: BigIntStats },
  snapshot: FileHandle,
  signal?: AbortSignal,
): Promise<string> => {
  const size = Number(source.stat.size);
  if (!Number.isSafeInteger(size))
    throw new AnalysisResourceConstraintError(
      "inspect_signature",
      "file-size",
      `Signature target size is not exactly representable: ${target.path}`,
      null,
      fixedAllowanceOptions("The exactly representable file size", "input", {
        limit: Number.MAX_SAFE_INTEGER,
        unit: "bytes",
      }),
    );
  const hash = createHash("sha256");
  const chunk =
    size === 0
      ? null
      : Buffer.allocUnsafe(Math.min(SIGNATURE_COPY_CHUNK_BYTES, size));
  let position = 0;
  while (position < size && chunk !== null) {
    assertRegularFileActive(signal);
    const { bytesRead } = await source.file.read(
      chunk,
      0,
      Math.min(chunk.length, size - position),
      position,
    );
    assertRegularFileActive(signal);
    if (bytesRead === 0)
      throw new AnalysisArtifactChangedError(
        "inspect_signature",
        target.path,
        `Signature target was truncated while hashing: ${target.path}`,
      );
    const bytes =
      bytesRead === chunk.length ? chunk : chunk.subarray(0, bytesRead);
    hash.update(bytes);
    await writeAllSignatureBytes(
      target,
      snapshot,
      chunk,
      bytesRead,
      position,
      signal,
    );
    position += bytesRead;
  }
  return hash.digest("hex");
};

const bindSignatureTarget = async (
  target: BinaryTarget,
  snapshotPath: string,
  resources: ArtifactResourceScope,
  signal?: AbortSignal,
): Promise<Result<SignatureTargetBinding, AnalysisError>> => {
  let sourceOwner: SignatureOwner | undefined;
  let snapshotOwner: SignatureOwner | undefined;
  const perform = async (): Promise<
    Result<SignatureTargetBinding, AnalysisError>
  > => {
    try {
      assertRegularFileActive(signal);
      const before = await lstat(target.path, { bigint: true });
      assertRegularFileActive(signal);
      if (!before.isFile() || before.isSymbolicLink())
        return changedTarget(
          target,
          `Signature target is no longer a regular file: ${target.path}`,
        );
      const file = await open(
        target.path,
        constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
      );
      const sourceHandle = new OwnedFileHandle(file);
      sourceOwner = {
        kind: "lease",
        resource: target.path,
        lease: new AnalysisCleanupLease(
          () => sourceHandle.close(),
          [target.path],
        ),
      };
      const opened = await file.stat({ bigint: true });
      assertRegularFileActive(signal);
      if (identity(opened) !== identity(before))
        return changedTarget(
          target,
          `Signature target changed before open: ${target.path}`,
        );
      const snapshot = await snapshotIO(target, "create-file", () =>
        open(snapshotPath, "wx", 0o600),
      );
      const snapshotHandle = new OwnedFileHandle(snapshot);
      snapshotOwner = {
        kind: "lease",
        resource: snapshotPath,
        lease: new AnalysisCleanupLease(
          () => snapshotHandle.close(),
          [snapshotPath],
        ),
      };
      const observed = await copySignatureBytes(
        target,
        { file, stat: opened },
        snapshot,
        signal,
      );
      if (observed !== target.sha256)
        return changedTarget(
          target,
          `Signature target digest changed: ${target.path}; expected ${target.sha256}, observed ${observed}`,
        );
      const after = await file.stat({ bigint: true });
      const current = await lstat(target.path, { bigint: true });
      assertRegularFileActive(signal);
      if (
        identity(after) !== identity(opened) ||
        identity(current) !== identity(opened)
      )
        return changedTarget(
          target,
          `Signature target changed while establishing its version: ${target.path}`,
        );
      await snapshotIO(target, "seal", () => snapshot.chmod(0o400));
      const snapshotOpened = await snapshot.stat({ bigint: true });
      const snapshotAtPath = await lstat(snapshotPath, { bigint: true });
      if (
        !snapshotOpened.isFile() ||
        !snapshotAtPath.isFile() ||
        snapshotAtPath.isSymbolicLink() ||
        identity(snapshotOpened) !== identity(snapshotAtPath)
      )
        return changedTarget(
          target,
          `Digest-verified signature snapshot changed while binding: ${target.path}`,
        );
      return ok({
        identity: identity(opened),
        snapshotPath,
        snapshotIdentity: identity(snapshotOpened),
      });
    } catch (cause: unknown) {
      return err(signatureReadFailure(target, cause));
    }
  };
  return finalizedResult(
    await runOwned(perform, {
      providerId: NATIVE_MACOS_PROVIDER_IDENTITY.id,
      operation: "inspect_signature",
      signal,
      close: async () => {
        const failed: SignatureOwner[] = [];
        const causes: unknown[] = [];
        for (const owner of [snapshotOwner, sourceOwner]) {
          if (owner === undefined) continue;
          const cleanup = await resources.release(owner);
          if (cleanup.kind === "failed") {
            failed.push(owner);
            causes.push(cleanup.cause);
          }
        }
        if (failed.length === 0) return;
        const cleanup = signatureCleanupFailure(
          target,
          failed.map((owner) => owner.resource),
          new AggregateError(
            causes,
            "Signature snapshot file handles could not be closed",
          ),
          "close",
        );
        new AnalysisCleanupLeaseGroup(
          cleanup,
          failed.map((owner) => owner.lease),
        );
        throw cleanup;
      },
      diagnostics: (binding) => ({
        snapshot_binding: {
          identity: binding.identity,
          snapshot_path: binding.snapshotPath,
        },
      }),
    }),
  );
};

export const verifySignatureTarget = async (
  target: BinaryTarget,
  binding: SignatureTargetBinding,
  signal?: AbortSignal,
): Promise<Result<void, AnalysisError>> => {
  try {
    assertRegularFileActive(signal);
    const current = await lstat(target.path, { bigint: true });
    assertRegularFileActive(signal);
    if (!current.isFile() || identity(current) !== binding.identity)
      return changedTarget(
        target,
        `Signature target changed during inspection: ${target.path}`,
      );
    let snapshot: BigIntStats;
    try {
      snapshot = await lstat(binding.snapshotPath, { bigint: true });
    } catch (cause: unknown) {
      const code =
        cause instanceof Error && "code" in cause ? cause.code : undefined;
      if (code === "ENOENT" || code === "ENOTDIR" || code === "ELOOP")
        return changedTarget(
          target,
          `Digest-verified signature snapshot is unavailable during inspection: ${target.path}`,
        );
      return err(signatureReadFailure(target, cause));
    }
    assertRegularFileActive(signal);
    return snapshot.isFile() &&
      !snapshot.isSymbolicLink() &&
      identity(snapshot) === binding.snapshotIdentity
      ? ok(undefined)
      : changedTarget(
          target,
          `Digest-verified signature snapshot changed during inspection: ${target.path}`,
        );
  } catch (cause: unknown) {
    return err(signatureReadFailure(target, cause));
  }
};
