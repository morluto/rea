import { addAbortListener } from "node:events";
import { isMissingPathError } from "../filesystem/isMissingPathError.js";
import {
  regularFileState,
  sameRegularFileState,
  type RegularFileState,
} from "../filesystem/RegularFile.js";
import { classifyProviderFailure } from "../providers/classifyProviderFailure.js";
import type { Stats } from "node:fs";
import {
  assertKunaProjectState,
  type KunaProjectFileStates,
} from "./KunaProjectState.js";
import { randomUUID } from "node:crypto";
import {
  mkdir,
  lstat,
  mkdtemp,
  readdir,
  realpath,
  readFile,
  rename,
  rm,
  utimes,
} from "node:fs/promises";
import { basename, join } from "node:path";

import writeFileAtomic from "write-file-atomic";

import {
  ArtifactResourceScope,
  bindArtifactFileCleanup,
  AnalysisCleanupLease,
} from "../resources/index.js";
import {
  analysisErrorWithCleanupDependencies,
  withDelegatedCleanupOwner,
} from "../domain/analysisErrorCleanup.js";
import type { AnalysisError } from "../domain/analysisErrorBase.js";
import {
  AnalysisResourceConstraintError,
  cancelledBy,
  carriedReason,
  OwnerCancellation,
} from "../domain/analysisErrorCore.js";
import { ProviderCleanupError } from "../domain/providerCleanupError.js";
import { ProviderAdapterError } from "../domain/providerAdapterError.js";
import { err, ok, type Result } from "../domain/result.js";
import {
  observeStableFile,
  type StableFileObservation,
  stableFileHashCause,
} from "../filesystem/StableFileHash.js";
import {
  RegularFileCleanupFailure,
  regularFileCancellation,
} from "../filesystem/OwnedRegularFile.js";
import type { KunaSpecCloseOwner } from "./KunaSpecIdentity.js";
import type { KunaInstallation } from "./KunaInstallation.js";
import {
  DEFAULT_KUNA_CACHE_MAX_BYTES,
  MAXIMUM_KUNA_CACHE_MAX_BYTES,
  MINIMUM_KUNA_CACHE_MAX_BYTES,
  type KunaDeadline,
} from "./KunaConfiguration.js";
import {
  exportKunaProject,
  KUNA_EXPORT_OPERATION,
  kunaExportFailureDialect,
  readKunaExport,
  type KunaExport,
  type KunaExportStatus,
} from "./KunaProjectExport.js";
import type { ProviderProcessSupervisor } from "../process/ProviderProcess.js";
import type { KunaProcessLauncher } from "./KunaCommand.js";
import { KUNA_PROVIDER_ID } from "./KunaRelease.js";
import { releaseProducerIdentity } from "../filesystem/ProducerIdentity.js";
import { errorMessage } from "../kernel/errorMessage.js";
import type { TargetFunctionBounds } from "../domain/functionBounds.js";
import { kunaFunctionBoundsParameter } from "./KunaFunctionBounds.js";
import {
  KEY_PATTERN,
  MANIFEST_MAX_BYTES,
  kunaProjectKey,
  manifestBytes,
  parseManifest,
  type KunaProject,
  type KunaProjectManifest,
} from "./KunaCacheManifest.js";

export class KunaPublishedProjectCleanupError extends ProviderCleanupError {
  constructor(
    readonly project: KunaProject,
    cleanup: ProviderCleanupError,
  ) {
    super(
      KUNA_PROVIDER_ID,
      cleanup.cleanupResources,
      {
        ...cleanup.diagnostics,
        published_export: {
          kind: "project-export",
          key: project.key,
          directory: project.directory,
          manifest: project.manifest,
        },
      },
      {
        operation: KUNA_EXPORT_OPERATION,
        cause: cleanup,
        remediationAction:
          "The immutable project export is published and remains available. Retry only the retained staging cleanup with close_binary; do not rerun the export to recover it.",
      },
    );
    withDelegatedCleanupOwner(this, cleanup);
  }
}

export interface KunaProjectRequest {
  readonly installation: KunaInstallation;
  readonly targetPath: string;
  readonly targetSha256: string;
  readonly functionBounds?: TargetFunctionBounds;
  readonly signal?: AbortSignal;
  readonly onStatus?: (status: KunaExportStatus) => void;
  readonly deadline: KunaDeadline;
}

interface RetainedProcess {
  readonly key: string;
  readonly error: ProviderCleanupError;
  readonly owner: ProviderProcessSupervisor | undefined;
  readonly staging: string;
  retry: Promise<void> | undefined;
}

interface RetainedHashFile {
  readonly key: string;
  readonly staging: string | null;
  readonly resource: string;
  readonly lease: AnalysisCleanupLease;
  originatingFailure?: AnalysisError;
  lastCloseFailure?: ProviderCleanupError;
}

class KunaOwnerRelease {
  #released = false;
  #successor: KunaOwnerRelease | undefined;

  get released(): boolean {
    return this.#released || (this.#successor?.released ?? false);
  }

  confirm(): void {
    this.#released = true;
  }

  transferTo(successor: KunaOwnerRelease): void {
    this.#successor = successor;
  }
}

interface CleanupFailureOwner {
  readonly error: AnalysisError;
  readonly owners: readonly object[];
}

interface StagedResult {
  readonly result: Result<KunaProject, AnalysisError>;
  readonly fileCleanupFailure?: RegularFileCleanupFailure;
  readonly retainStaging: boolean;
}

interface InflightBuild {
  readonly key: string;
  readonly promise: Promise<Result<KunaProject, AnalysisError>>;
  readonly controller: AbortController;
  readonly listeners: Set<(status: KunaExportStatus) => void>;
  status: KunaExportStatus | undefined;
  waiters: number;
}

const isDamaged = (cause: unknown): boolean =>
  cause instanceof Error &&
  "code" in cause &&
  ["ENOENT", "ENOTDIR", "EISDIR", "ENOTFILE", "ESTALE"].includes(
    String(cause.code),
  );

const isPublishedByAnother = (cause: unknown): boolean =>
  cause instanceof Error &&
  "code" in cause &&
  (cause.code === "EEXIST" || cause.code === "ENOTEMPTY");

export class KunaProjectCache {
  readonly #selectedRoot: string;
  #canonicalRoot: string | undefined;
  readonly #maxBytes: number;
  readonly #launcher: KunaProcessLauncher | undefined;
  readonly #inflight = new Map<string, InflightBuild>();
  readonly #unfinished = new Set<InflightBuild>();
  readonly #verified = new Map<
    string,
    {
      readonly project: KunaProject;
      readonly manifestState: RegularFileState;
    }
  >();
  readonly #pins = new Map<string, number>();
  #eviction: Promise<void> = Promise.resolve();
  #capacity: "within_limit" | "pinned" | "building" = "within_limit";
  #maintenance: Promise<void> | undefined;
  #maintenanceRequested = false;
  readonly #retainedProcesses = new Set<RetainedProcess>();
  readonly #retainedFiles = new Map<
    string,
    {
      readonly key: string | null;
      readonly error: ProviderCleanupError;
      readonly cleanupOwner: object;
    }
  >();
  readonly #copyScopes = new Map<
    string,
    {
      readonly key: string;
      readonly resources: ArtifactResourceScope;
      error?: ProviderCleanupError;
      retry?: Promise<ProviderCleanupError | undefined>;
    }
  >();
  readonly #retainedHashFiles = new Map<KunaSpecCloseOwner, RetainedHashFile>();
  readonly #hashRecords = new WeakMap<KunaSpecCloseOwner, RetainedHashFile>();
  #hashRetry: Promise<void> = Promise.resolve();
  readonly #ownerReleases = new WeakMap<object, KunaOwnerRelease>();
  readonly #errorOwnerReleases = new WeakMap<
    AnalysisError,
    KunaOwnerRelease[]
  >();
  readonly #stagingCleanupOwners = new Map<string, object>();

  constructor(
    root: string,
    options: {
      readonly maxBytes: number;
      readonly launcher?: KunaProcessLauncher;
    },
  ) {
    this.#selectedRoot = root;
    this.#maxBytes = options.maxBytes;
    this.#launcher = options.launcher;
  }

  async #resolveRoot(): Promise<string> {
    return (this.#canonicalRoot ??= await realpath(this.#selectedRoot));
  }

  get hasPendingCleanup(): boolean {
    return (
      this.#retainedProcesses.size > 0 ||
      this.#retainedFiles.size > 0 ||
      this.#retainedHashFiles.size > 0 ||
      [...this.#copyScopes.values()].some(({ error }) => error !== undefined)
    );
  }

  unconfirmedStops(key: string): number {
    let count = 0;
    for (const retained of this.#retainedProcesses)
      if (retained.key === key && !this.#ownerReleases.get(retained)?.released)
        count++;
    return count;
  }

  pin(key: string): () => void {
    this.#pins.set(key, (this.#pins.get(key) ?? 0) + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const count = (this.#pins.get(key) ?? 1) - 1;
      if (count === 0) {
        this.#pins.delete(key);
        if (this.#capacity !== "within_limit") this.#scheduleEviction();
      } else this.#pins.set(key, count);
    };
  }

  async lookup(
    key: string,
    signal?: AbortSignal,
  ): Promise<KunaProject | undefined> {
    if (!KEY_PATTERN.test(key))
      throw new ProviderAdapterError(KUNA_PROVIDER_ID, KUNA_EXPORT_OPERATION, {
        userMessage:
          "Kuna cache lookup requires a content-addressed project key",
      });
    await this.#retryHashFiles(key);
    const cleanup = this.#cleanupResult(this.#hashCleanupFailures(key));
    if (!cleanup.ok) throw cleanup.error;
    let root: string;
    try {
      root = await this.#resolveRoot();
    } catch (cause: unknown) {
      if (isMissingPathError(cause)) return undefined;
      throw cause;
    }
    const projects = await this.#admitProjects(root);
    if (projects === undefined) return undefined;
    const admitted = await this.#admitEntry(projects, key);
    if (admitted === undefined) {
      await this.#discard(key);
      return undefined;
    }
    let verified = this.#verified.get(key);
    if (
      verified !== undefined &&
      !sameRegularFileState(verified.manifestState, admitted.manifest)
    ) {
      this.#verified.delete(key);
      verified = undefined;
    }
    if (verified !== undefined) {
      try {
        await assertKunaProjectState(
          verified.project.directory,
          verified.project.manifest.files,
          verified.project.fileStates,
          signal,
        );
      } catch (cause: unknown) {
        if (!isDamaged(cause)) throw cause;
        await this.#discard(key);
        return undefined;
      }
      if (await this.#touch(key)) return verified.project;
      this.#verified.delete(key);
      return undefined;
    }
    const entry = join(root, "projects", key);
    let text: string;
    try {
      text = await readFile(join(entry, "manifest.json"), "utf8");
    } catch (cause: unknown) {
      if (isMissingPathError(cause)) return undefined;
      throw cause;
    }
    const manifest = parseManifest(text);
    if (manifest?.key !== key) {
      await this.#discard(key);
      return undefined;
    }
    const directory = join(entry, "project");
    const fileStates: Partial<
      Record<keyof KunaProjectFileStates, RegularFileState>
    > = {};
    for (const role of Object.keys(
      manifest.files,
    ) as (keyof KunaProjectFileStates)[]) {
      const file = manifest.files[role];
      let observed: StableFileObservation;
      try {
        const path = join(directory, file.path);
        observed = await observeStableFile(path, {
          ...(signal === undefined ? {} : { signal }),
          retainFailedClose: (owner) =>
            this.#retainHashFile(owner, key, null, path),
        });
      } catch (cause: unknown) {
        if (cause instanceof RegularFileCleanupFailure)
          throw this.#replaceHashCloseError(
            key,
            null,
            classifyProviderFailure(cause, kunaExportFailureDialect(signal)),
            cause,
          );
        if (regularFileCancellation(cause) !== undefined) throw cause;
        if (!isDamaged(stableFileHashCause(cause))) throw cause;
        await this.#discard(key);
        return undefined;
      }
      fileStates[role] = observed.state;
      if (observed.sha256 !== file.sha256 || observed.bytes !== file.bytes) {
        await this.#discard(key);
        return undefined;
      }
    }
    const parsed = await readKunaExport(
      directory,
      manifest.files,
      manifest.summary,
      fileStates as KunaProjectFileStates,
      signal,
    ).catch((cause: unknown) => {
      if (!isDamaged(cause)) throw cause;
      return undefined;
    });
    if (parsed === undefined || !parsed.ok) {
      await this.#discard(key);
      return undefined;
    }
    const project = {
      key,
      directory,
      manifest,
      fileStates: fileStates as KunaProjectFileStates,
      ...parsed.value,
    };
    if (!(await this.#touch(key))) return undefined;
    this.#verified.set(key, {
      project,
      manifestState: regularFileState(admitted.manifest),
    });
    return project;
  }

  async build(
    request: KunaProjectRequest,
  ): Promise<Result<KunaProject, AnalysisError>> {
    if (request.signal?.aborted === true)
      return err(cancelledBy(KUNA_EXPORT_OPERATION, request.signal));
    const { installation } = request;
    const key = kunaProjectKey({
      targetSha256: request.targetSha256,
      targetBasename: basename(request.targetPath),
      kunaSha256: installation.sha256,
      kunaCommand: installation.configuration.command,
      kunaExecutable: installation.executable,
      kunaVersion: installation.version,
      jobs: installation.configuration.jobs,
      externalSpecs: installation.externalSpecIdentities,
      functionBounds:
        request.functionBounds &&
        kunaFunctionBoundsParameter(request.functionBounds),
    });
    const running = this.#inflight.get(key);
    if (running !== undefined && !running.controller.signal.aborted)
      return this.#await(running, request);
    const controller = new AbortController();
    const listeners = new Set<(status: KunaExportStatus) => void>();
    // #produce reports its first status only after an await, once `created` exists.
    const promise = this.#produce(key, request, controller.signal, (status) => {
      created.status = status;
      for (const listener of listeners) listener(status);
    });
    const created: InflightBuild = {
      key,
      promise,
      controller,
      listeners,
      status: undefined,
      waiters: 0,
    };
    this.#inflight.set(key, created);
    this.#unfinished.add(created);
    void promise.then(() => {
      this.#unfinished.delete(created);
      if (this.#inflight.get(key) === created) this.#inflight.delete(key);
      if (this.#unfinished.size === 0 && this.#capacity === "building")
        this.#scheduleEviction();
    });
    return this.#await(created, request);
  }

  async settled(key: string): Promise<Result<null, ProviderCleanupError>> {
    await Promise.allSettled(
      [...this.#unfinished]
        .filter((entry) => entry.key === key && entry.controller.signal.aborted)
        .map((entry) => entry.promise),
    );
    await this.#retryProcesses((retained) => retained.key === key);
    await this.#retryFiles(key);
    return this.#cleanupResult(this.#retainedCleanupFailures(key));
  }

  async close(): Promise<Result<null, ProviderCleanupError>> {
    await Promise.allSettled(
      [...this.#unfinished].map((entry) => entry.promise),
    );
    while (this.#maintenance !== undefined) await this.#maintenance;
    await this.#retryProcesses(() => true);
    await this.#retryFiles();
    return this.#cleanupResult(this.#retainedCleanupFailures());
  }

  async #retryProcesses(
    selected: (retained: RetainedProcess) => boolean,
  ): Promise<void> {
    for (const retained of [...this.#retainedProcesses].filter(selected)) {
      if (!this.#retainedProcesses.has(retained)) continue;
      retained.retry ??= this.#retryProcess(retained).finally(() => {
        retained.retry = undefined;
      });
      await retained.retry;
    }
  }

  async #retryProcess(retained: RetainedProcess): Promise<void> {
    const stopped = await retained.owner?.stop();
    if (stopped === undefined || stopped.status === "incomplete") return;
    this.#confirmOwnerRelease(retained);
    await this.#retireStaging(retained.staging, retained.key);
    this.#retainedProcesses.delete(retained);
  }

  async #retryFiles(key?: string): Promise<void> {
    await this.#retryHashFiles(key);
    for (const [staging, retained] of [...this.#copyScopes])
      if (
        retained.error !== undefined &&
        (key === undefined || retained.key === key)
      )
        await this.#retireStaging(staging, retained.key);
    for (const [path, retained] of [...this.#retainedFiles])
      if (key === undefined || retained.key === key)
        await this.#removeRetired(path).catch(() => undefined);
  }

  async #retryHashFiles(key?: string): Promise<void> {
    const previous = this.#hashRetry;
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.#hashRetry = previous.then(() => current);
    await previous;
    try {
      const staging = new Map<string, string>();
      for (const [owner, retained] of [...this.#retainedHashFiles]) {
        if (key !== undefined && retained.key !== key) continue;
        try {
          await retained.lease.release();
          this.#retainedHashFiles.delete(owner);
          this.#confirmOwnerRelease(owner);
          if (retained.staging !== null)
            staging.set(retained.staging, retained.key);
        } catch (cause: unknown) {
          const original = retained.originatingFailure;
          const closeFailure = new ProviderCleanupError(
            KUNA_PROVIDER_ID,
            [retained.resource],
            { reason: errorMessage(cause) },
            {
              operation: KUNA_EXPORT_OPERATION,
              cause:
                original === undefined
                  ? cause
                  : new AggregateError(
                      [original, cause],
                      "Hash operation and descriptor cleanup both failed",
                    ),
            },
          );
          retained.lastCloseFailure = closeFailure;
          this.#bindCleanupError(closeFailure, [
            owner,
            ...(retained.staging === null
              ? []
              : [this.#stagingCleanupOwner(retained.staging)]),
          ]);
        }
      }
      for (const [path, retainedKey] of staging)
        if (
          ![...this.#retainedHashFiles.values()].some(
            ({ staging: ownerStaging }) => ownerStaging === path,
          )
        )
          await this.#retireStaging(path, retainedKey);
    } finally {
      release();
    }
  }

  #hashCleanupFailures(key?: string): CleanupFailureOwner[] {
    return [...this.#retainedHashFiles.entries()]
      .filter(([, retained]) => key === undefined || retained.key === key)
      .flatMap(([owner, retained]) => {
        const failure =
          retained.lastCloseFailure ?? retained.originatingFailure;
        return failure === undefined
          ? []
          : [
              {
                error: failure,
                owners: [
                  owner,
                  ...(retained.staging === null
                    ? []
                    : [this.#stagingCleanupOwner(retained.staging)]),
                ],
              },
            ];
      });
  }

  #retainedCleanupFailures(key?: string): CleanupFailureOwner[] {
    return [
      ...[...this.#copyScopes.entries()].flatMap(([staging, retained]) =>
        retained.error === undefined ||
        (key !== undefined && retained.key !== key)
          ? []
          : [
              {
                error: retained.error,
                owners: [this.#stagingCleanupOwner(staging)],
              },
            ],
      ),
      ...[...this.#retainedProcesses]
        .filter((retained) => key === undefined || retained.key === key)
        .map((retained) => ({
          error: retained.error,
          owners: [retained, this.#stagingCleanupOwner(retained.staging)],
        })),
      ...[...this.#retainedFiles.values()]
        .filter((retained) => key === undefined || retained.key === key)
        .map((retained) => ({
          error: retained.error,
          owners: [retained.cleanupOwner],
        })),
      ...this.#hashCleanupFailures(key),
    ];
  }

  #cleanupResult(
    failures: readonly CleanupFailureOwner[],
  ): Result<null, ProviderCleanupError> {
    const result = cleanupResult(failures.map(({ error }) => error));
    if (result.ok) return result;
    const owners = new Set(failures.flatMap(({ owners }) => owners));
    this.#bindCleanupError(result.error, [...owners]);
    return result;
  }

  #bindCleanupError(error: AnalysisError, owners: readonly object[]): void {
    if (owners.length === 0) return;
    let releases = this.#errorOwnerReleases.get(error);
    if (releases === undefined) {
      const bound: KunaOwnerRelease[] = [];
      releases = bound;
      this.#errorOwnerReleases.set(error, bound);
      error.bindCleanupReleaseClaim({
        get cleanupReleased() {
          return bound.every((release) => release.released);
        },
      });
    }
    for (const owner of owners) {
      const release = this.#ownerRelease(owner);
      if (!releases.includes(release)) releases.push(release);
    }
  }

  #ownerRelease(owner: object): KunaOwnerRelease {
    let release = this.#ownerReleases.get(owner);
    if (release === undefined) {
      release = new KunaOwnerRelease();
      this.#ownerReleases.set(owner, release);
    }
    return release;
  }

  #fileCleanupOwner(path: string): object {
    return this.#retainedFiles.get(path)?.cleanupOwner ?? {};
  }

  #stagingCleanupOwner(path: string): object {
    let owner = this.#stagingCleanupOwners.get(path);
    if (owner === undefined) {
      owner = {};
      this.#stagingCleanupOwners.set(path, owner);
    }
    return owner;
  }

  #confirmOwnerRelease(owner: object): void {
    this.#ownerRelease(owner).confirm();
  }

  #transferCleanupOwner(from: object, to: object): void {
    this.#ownerRelease(from).transferTo(this.#ownerRelease(to));
  }

  async #retireStaging(
    staging: string,
    key: string,
  ): Promise<ProviderCleanupError | undefined> {
    const copying = this.#copyScopes.get(staging);
    if (copying === undefined) return this.#retireCopiedStaging(staging, key);
    copying.retry ??= this.#retireCopiedStaging(staging, key).finally(() => {
      if (!copying.resources.hasPending) this.#copyScopes.delete(staging);
      delete copying.retry;
    });
    return copying.retry;
  }

  async #retireCopiedStaging(
    staging: string,
    key: string,
  ): Promise<ProviderCleanupError | undefined> {
    const copying = this.#copyScopes.get(staging);
    if (copying !== undefined) {
      try {
        await copying.resources.close();
      } catch (cause: unknown) {
        const failure = new ProviderCleanupError(
          KUNA_PROVIDER_ID,
          copying.resources.cleanupResources,
          { reason: errorMessage(cause) },
          { cause, operation: KUNA_EXPORT_OPERATION },
        );
        bindArtifactFileCleanup(cause, failure);
        copying.error = failure;
        this.#bindCleanupError(failure, [this.#stagingCleanupOwner(staging)]);
        return failure;
      }
    }
    let cleanupPath = staging;
    const stagingOwner = this.#stagingCleanupOwners.get(staging);
    try {
      const retired = join(
        await this.#resolveRoot(),
        "trash",
        `build-${randomUUID()}`,
      );
      await rename(staging, retired);
      cleanupPath = retired;
      await this.#removeRetired(retired, key);
      if (stagingOwner !== undefined) this.#confirmOwnerRelease(stagingOwner);
      return undefined;
    } catch (cause: unknown) {
      const failure =
        cause instanceof ProviderCleanupError
          ? cause
          : this.#retainFileCleanup(cleanupPath, cause, key);
      if (stagingOwner !== undefined)
        this.#transferCleanupOwner(
          stagingOwner,
          this.#fileCleanupOwner(cleanupPath),
        );
      return failure;
    } finally {
      this.#stagingCleanupOwners.delete(staging);
    }
  }

  #await(
    entry: InflightBuild,
    request: KunaProjectRequest,
  ): Promise<Result<KunaProject, AnalysisError>> {
    entry.waiters += 1;
    const onStatus = request.onStatus;
    const listener =
      onStatus === undefined
        ? undefined
        : (status: KunaExportStatus) => onStatus(status);
    if (listener !== undefined) entry.listeners.add(listener);
    return new Promise((resolve) => {
      let settled = false;
      const leave = () => {
        if (listener !== undefined) entry.listeners.delete(listener);
        entry.waiters -= 1;
      };
      const onAbort = () => {
        if (settled) return;
        settled = true;
        leave();
        if (entry.waiters === 0)
          entry.controller.abort(OwnerCancellation.noLongerNeeded);
        resolve(
          err(
            cancelledBy(
              KUNA_EXPORT_OPERATION,
              carriedReason(request.signal?.reason),
            ),
          ),
        );
      };
      const subscription =
        request.signal && addAbortListener(request.signal, onAbort);
      void entry.promise.then((result) => {
        subscription?.[Symbol.dispose]();
        if (settled) return;
        settled = true;
        leave();
        resolve(result);
      });
      if (listener !== undefined && entry.status !== undefined)
        listener(entry.status);
    });
  }

  async #produce(
    key: string,
    request: KunaProjectRequest,
    signal: AbortSignal,
    onStatus: (status: KunaExportStatus) => void,
  ): Promise<Result<KunaProject, AnalysisError>> {
    let staging: string;
    try {
      const existing = await this.lookup(key, signal);
      if (existing !== undefined) return ok(existing);
      await mkdir(this.#canonicalRoot ?? this.#selectedRoot, {
        recursive: true,
        mode: 0o700,
      });
      const root = await this.#resolveRoot();
      await Promise.all(
        ["projects", "staging", "trash", "home"].map((name) =>
          mkdir(join(root, name), { recursive: true, mode: 0o700 }),
        ),
      );
      await this.#sweep(signal);
      staging = await mkdtemp(join(root, "staging", "build-"));
    } catch (cause: unknown) {
      return err(
        classifyProviderFailure(cause, kunaExportFailureDialect(signal)),
      );
    }
    const built = await this.#exportAndPublish(
      key,
      staging,
      request,
      signal,
      onStatus,
    ).catch((cause: unknown): StagedResult => ({
      result: err(
        classifyProviderFailure(cause, kunaExportFailureDialect(signal)),
      ),
      retainStaging: false,
      ...(cause instanceof RegularFileCleanupFailure
        ? { fileCleanupFailure: cause }
        : {}),
    }));
    if (built.retainStaging) return built.result;
    const retainedStaging = [...this.#retainedHashFiles.values()].some(
      (retained) => retained.staging === staging,
    );
    if (retainedStaging) {
      if (
        !built.result.ok &&
        built.result.error.cleanupIncomplete &&
        built.fileCleanupFailure !== undefined
      )
        this.#replaceHashCloseError(
          key,
          staging,
          built.result.error,
          built.fileCleanupFailure,
        );
      return built.result;
    }
    const retired = await this.#retireStaging(staging, key);
    if (retired !== undefined)
      return err(
        built.result.ok
          ? new KunaPublishedProjectCleanupError(built.result.value, retired)
          : analysisErrorWithCleanupDependencies(
              built.result.error,
              retired,
              KUNA_EXPORT_OPERATION,
            ),
      );
    if (built.result.ok) await this.#evict(key).catch(() => undefined);
    return built.result;
  }

  async #exportAndPublish(
    key: string,
    staging: string,
    request: KunaProjectRequest,
    signal: AbortSignal,
    onStatus: (status: KunaExportStatus) => void,
  ): Promise<StagedResult> {
    const copyResources = new ArtifactResourceScope();
    this.#copyScopes.set(staging, { key, resources: copyResources });
    const outcome = await exportKunaProject({
      installation: request.installation,
      targetPath: request.targetPath,
      targetSha256: request.targetSha256,
      functionBounds: request.functionBounds,
      workspace: staging,
      output: join(staging, "entry", "project"),
      signal,
      onStatus,
      launcher: this.#launcher,
      copyResources,
      retainFailedFileClose: (owner, resource) =>
        this.#retainHashFile(owner, key, staging, resource),
      deadline: request.deadline,
    });
    if (outcome.kind === "retained") {
      const retained: RetainedProcess = {
        key,
        error: outcome.error,
        owner: outcome.owner,
        staging,
        retry: undefined,
      };
      this.#retainedProcesses.add(retained);
      this.#bindCleanupError(outcome.error, [
        retained,
        this.#stagingCleanupOwner(staging),
      ]);
      return { result: err(outcome.error), retainStaging: true };
    }
    return {
      result: outcome.result.ok
        ? await this.#publish(
            key,
            staging,
            request,
            outcome.result.value,
            signal,
          )
        : outcome.result,
      retainStaging: false,
      ...(outcome.fileCleanupFailure === undefined
        ? {}
        : { fileCleanupFailure: outcome.fileCleanupFailure }),
    };
  }

  async #publish(
    key: string,
    staging: string,
    request: KunaProjectRequest,
    exported: KunaExport,
    signal: AbortSignal,
  ): Promise<Result<KunaProject, AnalysisError>> {
    const manifest: KunaProjectManifest = {
      producer: releaseProducerIdentity(),
      key,
      inputs: {
        target_sha256: request.targetSha256,
        target_basename: basename(request.targetPath),
        kuna_sha256: request.installation.sha256,
        kuna_command: request.installation.configuration.command,
        kuna_executable: request.installation.executable,
        kuna_version: request.installation.version,
        jobs: request.installation.configuration.jobs,
        external_specs: [...request.installation.externalSpecIdentities],
        ...(request.functionBounds === undefined
          ? {}
          : {
              function_bounds: kunaFunctionBoundsParameter(
                request.functionBounds,
              ),
            }),
      },
      files: exported.files,
      summary: exported.summary,
      created_at: new Date().toISOString(),
    };
    const total = manifestBytes(manifest);
    if (total > this.#maxBytes)
      return err(
        new AnalysisResourceConstraintError(
          KUNA_EXPORT_OPERATION,
          "capacity",
          `This export occupies ${String(total)} bytes, more than the whole Kuna cache may hold.`,
          { cache_max_bytes: this.#maxBytes, export_bytes: total },
          {
            limit: {
              control_kind: "environment",
              environment: "REA_KUNA_CACHE_MAX_BYTES",
              effective_value: this.#maxBytes,
              unit: "bytes",
              minimum: MINIMUM_KUNA_CACHE_MAX_BYTES,
              maximum: MAXIMUM_KUNA_CACHE_MAX_BYTES,
              default_value: DEFAULT_KUNA_CACHE_MAX_BYTES,
              applies_at: "next_startup",
            },
            remediationAction:
              "Raise REA_KUNA_CACHE_MAX_BYTES above the export size, or analyze this target with another provider.",
          },
        ),
      );
    await writeFileAtomic(
      join(staging, "entry", "manifest.json"),
      `${JSON.stringify(manifest, null, 2)}\n`,
      { mode: 0o600 },
    );
    const manifestState = regularFileState(
      await lstat(join(staging, "entry", "manifest.json")),
    );
    const destination = join(await this.#resolveRoot(), "projects", key);
    try {
      await rename(join(staging, "entry"), destination);
    } catch (cause: unknown) {
      if (!isPublishedByAnother(cause)) throw cause;
      const winner = await this.lookup(key, signal);
      if (winner !== undefined) return ok(winner);
      throw cause;
    }
    const project = {
      key,
      directory: join(destination, "project"),
      manifest,
      fileStates: exported.fileStates,
      functions: exported.functions,
      inventory: exported.inventory,
    };
    this.#verified.set(key, { project, manifestState });
    return ok(project);
  }

  async #sweep(signal: AbortSignal): Promise<void> {
    const root = await this.#resolveRoot();
    for (const name of await readdir(join(root, "trash"))) {
      signal.throwIfAborted();
      await this.#removeRetired(join(root, "trash", name)).catch(
        () => undefined,
      );
    }
  }

  #evict(keep: string | null): Promise<void> {
    const eviction = this.#eviction.then(() => this.#evictUnpinned(keep));
    this.#eviction = eviction.catch(() => undefined);
    return eviction;
  }

  #scheduleEviction(): void {
    this.#maintenanceRequested = true;
    if (this.#maintenance !== undefined) return;
    const maintenance = (async () => {
      while (this.#maintenanceRequested) {
        await new Promise<void>((resolve) => setImmediate(resolve));
        this.#maintenanceRequested = false;
        await this.#evict(null).catch(() => undefined);
      }
    })();
    this.#maintenance = maintenance;
    void maintenance.then(() => {
      if (this.#maintenance === maintenance) this.#maintenance = undefined;
      if (this.#maintenanceRequested) this.#scheduleEviction();
    });
  }

  async #evictUnpinned(keep: string | null): Promise<void> {
    const root = await this.#resolveRoot();
    const projects = await this.#admitProjects(root);
    if (projects === undefined) {
      this.#capacity = "within_limit";
      return;
    }
    const building = new Set([...this.#unfinished].map(({ key }) => key));
    const entries: { key: string; bytes: number; mtimeMs: number }[] = [];
    for (const name of await readdir(projects)) {
      if (!KEY_PATTERN.test(name)) continue;
      const path = join(root, "projects", name);
      const status = await this.#admitEntry(projects, name);
      const manifest =
        status === undefined
          ? undefined
          : await readFile(join(path, "manifest.json"), "utf8")
              .then(parseManifest)
              .catch((cause: unknown) => {
                if (isMissingPathError(cause)) return undefined;
                throw cause;
              });
      entries.push(
        manifest === undefined || status === undefined
          ? { key: name, bytes: 0, mtimeMs: -1 }
          : {
              key: name,
              bytes: manifestBytes(manifest),
              mtimeMs: status.mtimeMs,
            },
      );
    }
    let total = entries.reduce((sum, entry) => sum + entry.bytes, 0);
    let deferredByBuild = false;
    for (const entry of entries.sort((a, b) => a.mtimeMs - b.mtimeMs)) {
      if (total <= this.#maxBytes && entry.mtimeMs >= 0) break;
      if (building.has(entry.key) || this.#inflight.has(entry.key)) {
        deferredByBuild = true;
        continue;
      }
      if (entry.key === keep || this.#pins.has(entry.key)) continue;
      await this.#discard(entry.key);
      total -= entry.bytes;
    }
    this.#capacity =
      total <= this.#maxBytes
        ? "within_limit"
        : deferredByBuild
          ? "building"
          : "pinned";
  }

  async #discard(key: string): Promise<void> {
    this.#verified.delete(key);
    const root = await this.#resolveRoot();
    const projects = await this.#admitProjects(root);
    if (projects === undefined) return;
    const trash = join(root, "trash", `${key}-${randomUUID()}`);
    try {
      await mkdir(join(root, "trash"), { recursive: true, mode: 0o700 });
      await rename(join(projects, key), trash);
    } catch (cause: unknown) {
      if (isMissingPathError(cause)) return;
      throw cause;
    }
    await this.#removeRetired(trash, key);
  }

  async #removeRetired(path: string, key?: string): Promise<void> {
    try {
      await rm(path, { recursive: true, force: true });
      const retained = this.#retainedFiles.get(path);
      this.#retainedFiles.delete(path);
      if (retained !== undefined)
        this.#confirmOwnerRelease(retained.cleanupOwner);
    } catch (cause: unknown) {
      throw this.#retainFileCleanup(path, cause, key);
    }
  }

  async #touch(key: string): Promise<boolean> {
    const now = new Date();
    try {
      await utimes(join(await this.#resolveRoot(), "projects", key), now, now);
      return true;
    } catch (cause: unknown) {
      return !isMissingPathError(cause);
    }
  }

  async #admitProjects(root: string): Promise<string | undefined> {
    const projects = join(root, "projects");
    const parent = await lstat(projects).catch((cause: unknown) => {
      if (isMissingPathError(cause)) return undefined;
      throw cause;
    });
    if (parent === undefined) return undefined;
    if (!parent.isDirectory() || parent.isSymbolicLink())
      throw new ProviderAdapterError(KUNA_PROVIDER_ID, KUNA_EXPORT_OPERATION, {
        userMessage: `Kuna cache project ownership is unknown: ${projects} is not a regular directory`,
      });
    return projects;
  }

  async #admitEntry(
    projects: string,
    key: string,
  ): Promise<
    | {
        readonly mtimeMs: number;
        readonly manifest: Stats;
      }
    | undefined
  > {
    const entry = join(projects, key);
    try {
      const status = await lstat(entry);
      if (!status.isDirectory() || status.isSymbolicLink()) return undefined;
      const project = await lstat(join(entry, "project"));
      if (!project.isDirectory() || project.isSymbolicLink()) return undefined;
      const manifest = await lstat(join(entry, "manifest.json"));
      if (
        !manifest.isFile() ||
        manifest.isSymbolicLink() ||
        manifest.size > MANIFEST_MAX_BYTES
      )
        return undefined;
      return {
        mtimeMs: status.mtimeMs,
        manifest,
      };
    } catch (cause: unknown) {
      if (isMissingPathError(cause)) return undefined;
      throw cause;
    }
  }

  #retainFileCleanup(
    path: string,
    cause: unknown,
    key?: string,
  ): ProviderCleanupError {
    const error = new ProviderCleanupError(
      KUNA_PROVIDER_ID,
      [path],
      { reason: errorMessage(cause) },
      { operation: KUNA_EXPORT_OPERATION, cause },
    );
    const retained = {
      key: key ?? this.#retainedFiles.get(path)?.key ?? null,
      error,
      cleanupOwner: this.#retainedFiles.get(path)?.cleanupOwner ?? {},
    };
    this.#retainedFiles.set(path, retained);
    this.#bindCleanupError(error, [retained.cleanupOwner]);
    return error;
  }

  #retainHashFile(
    owner: KunaSpecCloseOwner,
    key: string,
    staging: string | null,
    resource: string,
  ): AnalysisCleanupLease {
    const existing = this.#hashRecords.get(owner);
    if (existing !== undefined) return existing.lease;
    const retained: RetainedHashFile = {
      key,
      staging,
      resource,
      lease: new AnalysisCleanupLease(async () => owner.close(), [resource]),
    };
    this.#hashRecords.set(owner, retained);
    this.#retainedHashFiles.set(owner, retained);
    return retained.lease;
  }

  #replaceHashCloseError(
    key: string,
    staging: string | null,
    failure: AnalysisError,
    fileCleanupFailure: RegularFileCleanupFailure,
  ): AnalysisError {
    const owner = fileCleanupFailure.owner;
    const retained = this.#hashRecords.get(owner);
    if (retained !== undefined) {
      retained.lease.bindCleanupError(failure);
      if (retained.key === key && retained.staging === staging)
        retained.originatingFailure ??= failure;
    }
    return failure;
  }
}

const cleanupResult = (
  remaining: readonly AnalysisError[],
): Result<null, ProviderCleanupError> => {
  if (remaining.length === 0) return ok(null);
  return err(
    new ProviderCleanupError(
      KUNA_PROVIDER_ID,
      remaining.flatMap((entry) => entry.cleanupResources),
      {
        reason: remaining
          .map((entry) =>
            String(entry.diagnostics?.["reason"] ?? entry.message),
          )
          .join("; "),
      },
      {
        operation: KUNA_EXPORT_OPERATION,
        cause: new AggregateError(
          remaining,
          "Kuna cache cleanup is incomplete",
        ),
      },
    ),
  );
};
