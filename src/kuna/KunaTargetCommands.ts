import {
  artifactFileCancellationCause,
  artifactFileCleanupError,
  ArtifactFileCleanupFailure,
  artifactFilePrimaryFacts,
  bindArtifactFileCleanup,
  ArtifactResourceScope,
  AnalysisCleanupLease,
  AnalysisCleanupLeaseGroup,
  ArtifactReaderFailure,
} from "../resources/index.js";
import { analysisErrorWithCancellation } from "../domain/analysisErrorCancellation.js";
import {
  retainProcessInspectionCleanup,
  processInspectionCancellationError,
} from "../providers/OwnedCommandCleanup.js";
import { basename, join } from "node:path";
import { realpath } from "node:fs/promises";
import type { Writable } from "node:stream";

import { AnalysisError } from "../domain/analysisErrorBase.js";
import {
  AnalysisArtifactChangedError,
  cancelledBy,
  carriedReason,
  OwnerCancellation,
} from "../domain/analysisErrorCore.js";
import type { BinaryTarget } from "../domain/binaryTargetTypes.js";
import { ProviderAdapterError } from "../domain/providerAdapterError.js";
import { ProviderCleanupError } from "../domain/providerCleanupError.js";
import {
  analysisErrorWithCleanupDependencies,
  providerCleanupErrorFromFailures,
} from "../domain/analysisErrorCleanup.js";
import { err, ok, type Result } from "../domain/result.js";
import { PrivateRuntimeRoot } from "../process/PrivateRuntimeRoot.js";
import { prepareProcessOwnershipInspection } from "../process/ProcessOwnershipObservation.js";
import type { ProviderProcessSnapshot } from "../process/ProviderProcess.js";
import {
  copyAndHash,
  runKunaCommand,
  type KunaInputPrefix,
  type KunaProcessLauncher,
} from "./KunaCommand.js";
import type { KunaDeadline } from "./KunaConfiguration.js";
import type { KunaInstallation } from "./KunaInstallation.js";
import { KUNA_PROVIDER_ID } from "./KunaRelease.js";
import type { KunaRunRelease } from "./KunaRunSlots.js";
import {
  classifyProviderFailure,
  type ProviderFailureDialect,
} from "../providers/classifyProviderFailure.js";
import { OwnedFileHandle } from "../filesystem/OwnedFileHandle.js";
import { errorMessage } from "../kernel/errorMessage.js";
import {
  kunaFunctionBoundsArguments,
  kunaFunctionBoundsChanged,
  kunaFunctionBoundsCopy,
  type KunaBoundsUse,
} from "./KunaFunctionBounds.js";

interface WorkspaceRoot {
  readonly root: PrivateRuntimeRoot;
  readonly cleanup: AnalysisCleanupLease;
}
interface Workspace extends WorkspaceRoot {
  readonly input: string;
  readonly boundsCopy: string;
  readonly bytes: number;
  readonly prefix: Buffer;
}

export interface KunaInputHead {
  readonly bytes: number;
  readonly prefix: Buffer;
}

export interface KunaTargetCommandSnapshot extends ProviderProcessSnapshot {
  readonly input: string;
}

export interface KunaTargetCommandRequest {
  readonly installation: KunaInstallation;
  readonly operation: string;
  readonly arguments: (input: string) => readonly string[];
  readonly functionBounds?: KunaBoundsUse;
  readonly outputBytes: number;
  readonly stdout?: Writable;
  readonly deadline: KunaDeadline;
  readonly signal: AbortSignal;
  readonly releaseRun?: KunaRunRelease;
}

const workspaceCopyFailure = (cause: unknown) =>
  new ProviderAdapterError(KUNA_PROVIDER_ID, "kuna:workspace", { cause });

const KUNA_WORKSPACE_COPY_DIALECT: ProviderFailureDialect = {
  providerId: KUNA_PROVIDER_ID,
  operation: "kuna:workspace",
  readCleanup: (read, primary) => {
    const reported =
      primary ??
      (read instanceof ArtifactFileCleanupFailure
        ? undefined
        : workspaceCopyFailure(artifactFilePrimaryFacts(read).cause));
    const error = new ProviderCleanupError(
      KUNA_PROVIDER_ID,
      read.cleanup.resources,
      { reason: read.cleanup.reason },
      {
        operation: "kuna:workspace",
        cause: read,
        ...(reported === undefined ? {} : { cleanupPrimary: reported }),
      },
    );
    bindArtifactFileCleanup(read, error);
    return error;
  },
  unclassified: (cause) =>
    workspaceCopyFailure(artifactFilePrimaryFacts(cause).cause),
};

export class KunaTargetCommands {
  readonly #resources = new ArtifactResourceScope();
  readonly #retained = new Map<AnalysisCleanupLease, ProviderCleanupError>();
  readonly #roots = new Set<WorkspaceRoot>();
  #workspace: Promise<Result<Workspace, AnalysisError>> | undefined;
  #closeAttempt: Promise<Result<null, ProviderCleanupError>> | undefined;
  #closing = false;

  constructor(
    private readonly target: BinaryTarget,
    private readonly lifetime: {
      readonly signal: AbortSignal;
      readonly launcher?: KunaProcessLauncher;
      readonly inputPrefix?: KunaInputPrefix;
    },
  ) {}

  get unconfirmedStops(): number {
    return this.#retained.size;
  }

  run(
    request: KunaTargetCommandRequest,
  ): Promise<Result<KunaTargetCommandSnapshot, AnalysisError>> {
    if (this.#closing || request.signal.aborted) {
      request.releaseRun?.();
      return Promise.resolve(
        err(
          cancelledBy(
            request.operation,
            request.signal.aborted
              ? request.signal
              : OwnerCancellation.ownerClosed,
          ),
        ),
      );
    }
    return this.#run(request);
  }

  prepare(signal?: AbortSignal): Promise<Result<null, AnalysisError>> {
    if (
      this.#closing ||
      this.lifetime.signal.aborted ||
      signal?.aborted === true
    )
      return Promise.resolve(
        err(
          cancelledBy(
            "kuna:workspace",
            signal?.aborted === true
              ? signal
              : this.lifetime.signal.aborted
                ? this.lifetime.signal
                : OwnerCancellation.ownerClosed,
          ),
        ),
      );
    return this.#admit(
      "kuna:workspace",
      signal === undefined
        ? this.lifetime.signal
        : AbortSignal.any([this.lifetime.signal, signal]),
      () =>
        this.#ensureWorkspace().then((workspace) =>
          workspace.ok ? ok(null) : workspace,
        ),
    );
  }

  inputHead(operation: string): Promise<Result<KunaInputHead, AnalysisError>> {
    if (this.#closing || this.lifetime.signal.aborted)
      return Promise.resolve(
        err(
          cancelledBy(
            operation,
            this.lifetime.signal.aborted
              ? this.lifetime.signal
              : OwnerCancellation.ownerClosed,
          ),
        ),
      );
    return this.#admit(operation, this.lifetime.signal, async () => {
      const workspace = await this.#ensureWorkspace();
      if (!workspace.ok) return workspace;
      const { bytes, prefix } = workspace.value;
      return ok({ bytes, prefix });
    });
  }

  async #run(
    request: KunaTargetCommandRequest,
  ): Promise<Result<KunaTargetCommandSnapshot, AnalysisError>> {
    const { releaseRun, functionBounds, ...options } = request;
    let retained = false;
    try {
      return await this.#admit(request.operation, request.signal, async () => {
        const workspace = await this.#ensureWorkspace();
        if (!workspace.ok) return workspace;
        let failedHashClose:
          | {
              readonly owner: OwnedFileHandle;
              readonly lease: AnalysisCleanupLease;
            }
          | undefined;
        const outcome = await runKunaCommand({
          ...options,
          arguments: [
            ...request.arguments(workspace.value.input),
            ...(functionBounds === undefined
              ? []
              : kunaFunctionBoundsArguments(
                  this.target.functionBounds,
                  workspace.value.boundsCopy,
                  functionBounds,
                )),
          ],
          workspace: workspace.value.root.path,
          timeoutMs: request.deadline.ms,
          launcher: this.lifetime.launcher,
          retainFailedFileClose: (owner, resource) => {
            const lease = new AnalysisCleanupLease(
              () => owner.close(),
              [resource],
            );
            this.#resources.retain({ kind: "lease", resource, lease });
            if (owner instanceof OwnedFileHandle)
              failedHashClose = { owner, lease };
            return lease;
          },
        });
        if (outcome.kind === "retained") {
          const process = new AnalysisCleanupLease(async () => {
            const stopped = await outcome.owner?.stop();
            if (stopped === undefined)
              throw new Error("Kuna process ownership remains unresolved");
            if (stopped.status === "incomplete")
              throw new Error(stopped.reason, { cause: stopped });
            releaseRun?.();
          }, outcome.processResources);
          new AnalysisCleanupLeaseGroup(outcome.error, [
            process,
            workspace.value.cleanup,
          ]);
          this.#retained.set(process, outcome.error);
          retained = true;
          return err(outcome.error);
        }
        const fileFailure =
          outcome.kind === "failed" ? outcome.fileCleanupFailure : undefined;
        if (outcome.kind === "ok")
          return ok({ ...outcome.snapshot, input: workspace.value.input });
        if (
          fileFailure !== undefined &&
          fileFailure.owner === failedHashClose?.owner
        )
          failedHashClose.lease.bindCleanupError(outcome.error);
        return err(outcome.error);
      });
    } finally {
      if (!retained) releaseRun?.();
    }
  }

  close(): Promise<Result<null, ProviderCleanupError>> {
    this.#closing = true;
    this.#closeAttempt ??= this.#closeCommands().finally(() => {
      this.#closeAttempt = undefined;
    });
    return this.#closeAttempt;
  }

  async #closeCommands(): Promise<Result<null, ProviderCleanupError>> {
    const failures: ProviderCleanupError[] = [];
    try {
      await this.#resources.close();
    } catch (cause: unknown) {
      const observation = ArtifactReaderFailure.cleanupObservation(
        cause,
        "Kuna command file descriptor",
      );
      const failure = new ProviderCleanupError(
        KUNA_PROVIDER_ID,
        observation.resources,
        { reason: observation.reason },
        { cause },
      );
      bindArtifactFileCleanup(cause, failure);
      failures.push(failure);
    }
    for (const [lease, error] of this.#retained) {
      try {
        await lease.release();
        this.#retained.delete(lease);
      } catch {
        failures.push(error);
      }
    }
    const workspace = await this.#workspace;
    if (this.#retained.size === 0) {
      if (workspace?.ok === true) {
        this.#roots.add(workspace.value);
        this.#workspace = undefined;
      }
      for (const owned of this.#roots)
        try {
          await owned.cleanup.release();
          this.#roots.delete(owned);
        } catch (cause: unknown) {
          const failure = new ProviderCleanupError(
            KUNA_PROVIDER_ID,
            [owned.root.path],
            { reason: errorMessage(cause) },
            { cause },
          );
          owned.cleanup.bindCleanupError(failure);
          failures.push(failure);
        }
    }
    return failures.length === 0
      ? ok(null)
      : err(
          providerCleanupErrorFromFailures(
            KUNA_PROVIDER_ID,
            failures,
            failures
              .map((failure) =>
                String(failure.diagnostics?.["reason"] ?? failure.message),
              )
              .join("; "),
            {
              operation: "close_binary",
              message: "Kuna command cleanup remains incomplete",
            },
          ),
        );
  }

  async #admit<T>(
    operation: string,
    signal: AbortSignal,
    work: () => Promise<Result<T, AnalysisError>>,
  ): Promise<Result<T, AnalysisError>> {
    try {
      return await this.#resources.run(work, signal);
    } catch (cause: unknown) {
      const fileCleanup = artifactFileCleanupError(
        cause,
        KUNA_PROVIDER_ID,
        operation,
      );
      if (fileCleanup !== undefined) return err(fileCleanup);
      if (
        cause instanceof ArtifactReaderFailure &&
        cause.reason === "cancelled"
      )
        return err(
          cancelledBy(
            operation,
            carriedReason(artifactFileCancellationCause(cause)),
          ),
        );
      if (this.#closing && cause instanceof ArtifactReaderFailure)
        return err(cancelledBy(operation, carriedReason(cause)));
      throw cause;
    }
  }

  async #ensureWorkspace(): Promise<Result<Workspace, AnalysisError>> {
    const pending = (this.#workspace ??= this.#createWorkspace());
    const result = await pending;
    if (
      this.#workspace === pending &&
      !result.ok &&
      !result.error.cleanupIncomplete
    )
      this.#workspace = undefined;
    return result;
  }

  async #createWorkspace(): Promise<Result<Workspace, AnalysisError>> {
    let owned: WorkspaceRoot | undefined;
    try {
      const root = await PrivateRuntimeRoot.create({ prefix: "rea-kuna-" });
      const copyResources = new ArtifactResourceScope();
      owned = {
        root,
        cleanup: new AnalysisCleanupLease(async () => {
          await copyResources.close();
          await root.close();
        }, [root.path]),
      };
      const input = join(root.path, basename(this.target.path));
      let copied: Awaited<ReturnType<typeof copyAndHash>>;
      try {
        copied = await copyAndHash(this.target.path, input, {
          signal: this.lifetime.signal,
          resources: copyResources,
          ...(this.lifetime.inputPrefix === undefined
            ? {}
            : { keep: this.lifetime.inputPrefix }),
        });
      } catch (cause: unknown) {
        return await this.#workspaceFailure(
          classifyProviderFailure(cause, KUNA_WORKSPACE_COPY_DIALECT),
          owned,
        );
      }
      if (copied.sha256 !== this.target.sha256)
        return await this.#workspaceFailure(
          new AnalysisArtifactChangedError(
            "kuna:workspace",
            this.target.path,
            "the target no longer matches the digest selected for analysis",
          ),
          owned,
        );
      const boundsCopy = kunaFunctionBoundsCopy(root.path, this.target.path);
      const { functionBounds } = this.target;
      if (functionBounds !== undefined) {
        let map: Awaited<ReturnType<typeof copyAndHash>>;
        try {
          map = await copyAndHash(functionBounds.path, boundsCopy, {
            signal: this.lifetime.signal,
            resources: copyResources,
          });
        } catch (cause: unknown) {
          return await this.#workspaceFailure(
            classifyProviderFailure(cause, KUNA_WORKSPACE_COPY_DIALECT),
            owned,
          );
        }
        if (map.sha256 !== functionBounds.sha256)
          return await this.#workspaceFailure(
            kunaFunctionBoundsChanged("kuna:workspace", functionBounds),
            owned,
          );
      }
      try {
        await prepareProcessOwnershipInspection(this.lifetime.signal);
      } catch (cause: unknown) {
        const primary =
          processInspectionCancellationError(cause, "kuna:workspace") ??
          new ProviderAdapterError(KUNA_PROVIDER_ID, "kuna:workspace", {
            cause,
          });
        throw retainProcessInspectionCleanup(
          cause,
          primary,
          this.#resources,
          "kuna:workspace",
        );
      }
      return ok({
        ...owned,
        input: await realpath(input),
        boundsCopy,
        bytes: copied.bytes,
        prefix: copied.prefix,
      });
    } catch (cause: unknown) {
      return this.#workspaceFailure(
        cause instanceof AnalysisError
          ? cause
          : new ProviderAdapterError(KUNA_PROVIDER_ID, "kuna:workspace", {
              cause,
              userMessage: `Kuna workspace failed: ${errorMessage(cause)}`,
            }),
        owned,
      );
    }
  }

  async #workspaceFailure(
    primary: AnalysisError,
    owned: WorkspaceRoot | undefined,
  ): Promise<Result<never, AnalysisError>> {
    let failure = primary;
    if (owned !== undefined) {
      try {
        await owned.cleanup.release();
      } catch (cause: unknown) {
        this.#roots.add(owned);
        const cleanup = new ProviderCleanupError(
          KUNA_PROVIDER_ID,
          [owned.root.path],
          { reason: errorMessage(cause) },
          { cause, operation: "kuna:workspace" },
        );
        owned.cleanup.bindCleanupError(cleanup);
        failure = analysisErrorWithCleanupDependencies(
          primary,
          cleanup,
          "kuna:workspace",
        );
      }
    }
    return err(
      this.lifetime.signal.aborted
        ? analysisErrorWithCancellation(
            failure,
            cancelledBy("kuna:workspace", this.lifetime.signal),
          )
        : failure,
    );
  }
}
