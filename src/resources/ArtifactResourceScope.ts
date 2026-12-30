import { addAbortListener } from "node:events";
import {
  appendCleanupObservation,
  type AnalysisPartialObservation,
} from "../domain/analysisErrorBase.js";
import { err, ok, type Result } from "../domain/result.js";
import type { JavaScriptSourceAnalysisPort } from "../domain/javascript/javascriptSourceAnalysis.js";
import type { OwnedFileHandle } from "../filesystem/OwnedFileHandle.js";
import type { OwnedDirectoryHandle } from "../filesystem/OwnedDirectoryHandle.js";
import type { OwnedStagedOutput } from "../filesystem/OwnedStagedOutput.js";

import type {
  ArtifactReader,
  ArtifactReaderFailureOptions,
} from "./ArtifactReader.js";
import {
  ArtifactReaderFailure,
  artifactPrimaryCleanupLeases,
} from "./ArtifactReader.js";
import { AnalysisCleanupLease } from "./AnalysisCleanupLease.js";
import { assertArtifactReadActive } from "./ArtifactFileOperation.js";

export interface ArtifactOutputTreeOwner {
  rollback(): Promise<unknown>;
}
export interface ArtifactPrivateRootOwner {
  readonly path: string;
  close(): Promise<void>;
}

export type ArtifactResourceOwner =
  | {
      readonly kind: "lease";
      readonly resource: string;
      readonly lease: { release(): Promise<void> };
    }
  | {
      readonly kind: "javascript-source-analysis";
      readonly resource: string;
      readonly analysis: JavaScriptSourceAnalysisPort;
    }
  | {
      readonly kind: "directory-handle";
      readonly resource: string;
      readonly handle: OwnedDirectoryHandle;
    }
  | {
      readonly kind: "reader";
      readonly resource: string;
      readonly reader: ArtifactReader;
    }
  | {
      readonly kind: "file-handle";
      readonly resource: string;
      readonly handle: OwnedFileHandle;
    }
  | {
      readonly kind: "output-tree";
      readonly resource: string;
      readonly tree: ArtifactOutputTreeOwner;
    }
  | {
      readonly kind: "staged-output";
      readonly resource: string;
      readonly output: OwnedStagedOutput;
    }
  | {
      readonly kind: "private-runtime-root";
      readonly resource: string;
      readonly root: ArtifactPrivateRootOwner;
    };

export type ArtifactCleanupAttempt =
  | { readonly kind: "released" }
  | {
      readonly kind: "failed";
      readonly cause: unknown;
      readonly owner: ArtifactResourceOwner;
      readonly lease: AnalysisCleanupLease;
    };

export class ArtifactResourceRetryFailure extends ArtifactReaderFailure {
  readonly failedOwners: readonly ArtifactResourceOwner[];
  override readonly cleanupLeases: readonly AnalysisCleanupLease[];
  constructor(
    failures: readonly {
      readonly owner: ArtifactResourceOwner;
      readonly lease: AnalysisCleanupLease;
    }[],
    message: string,
    options?: ArtifactReaderFailureOptions,
  ) {
    super("unavailable", message, options);
    this.failedOwners = failures.map(({ owner }) => owner);
    this.cleanupLeases = [...new Set(failures.map(({ lease }) => lease))];
  }
}

export interface RetainedResourceScope {
  retain(
    owner: {
      close(): Promise<void>;
      readonly cleanupResources?: readonly string[] | undefined;
    },
    resource: string,
  ): void;
  run<T>(
    operation: () => Promise<T>,
    signal?: AbortSignal,
    cancel?: (reason: unknown) => never,
  ): Promise<T>;
}

const waitForCleanupAdmission = async (
  cleanup: Promise<void>,
  signal?: AbortSignal,
): Promise<void> => {
  if (signal === undefined) return cleanup;
  let listener: ReturnType<typeof addAbortListener> | undefined;
  try {
    await Promise.race([
      cleanup,
      new Promise<void>((resolve) => {
        listener = addAbortListener(signal, () => resolve());
      }),
    ]);
  } finally {
    listener?.[Symbol.dispose]();
  }
};

export class ArtifactResourceScope {
  readonly #pending = new Set<ArtifactResourceOwner>();
  readonly #leases = new WeakMap<
    ArtifactResourceOwner,
    {
      readonly lease: AnalysisCleanupLease;
      resources: readonly string[];
    }
  >();
  readonly #active = new Set<Promise<unknown>>();
  #draining: Promise<void> | undefined;
  #closeInFlight: Promise<void> | undefined;
  readonly #closeHooks: Array<() => Promise<void>> = [];
  #closed = false;

  get hasPending(): boolean {
    return this.#pending.size > 0;
  }

  get cleanupResources(): readonly string[] {
    return [
      ...new Set(
        [...this.#pending].flatMap((owner) => {
          const lease = this.#lease(owner);
          return lease.released
            ? []
            : (lease.cleanupResources ?? [owner.resource]);
        }),
      ),
    ];
  }

  forCloseOwners(): RetainedResourceScope {
    return {
      run: (operation, signal, cancel) => this.run(operation, signal, cancel),
      retain: (owner, resource) =>
        this.retain({
          kind: "lease",
          resource,
          lease: AnalysisCleanupLease.forCloseOwner(owner, resource),
        }),
    };
  }

  async run<T>(
    operation: () => Promise<T>,
    signal?: AbortSignal,
    cancel?: (reason: unknown) => never,
  ): Promise<T> {
    while (true) {
      if (this.#closed)
        throw new ArtifactReaderFailure(
          "unavailable",
          "Artifact resource scope is closed",
        );
      assertArtifactReadActive(signal, cancel);
      const cleanup =
        this.#draining ??
        (this.#pending.size > 0 ? this.retryCleanup() : undefined);
      if (cleanup === undefined) return this.#track(operation);
      await waitForCleanupAdmission(cleanup, signal);
    }
  }

  /**
   * Run optional work, such as diagnostic sampling, that may retain owners but
   * must not wait for or fail on earlier pending cleanup. Cleanup drains still
   * join it, so an owner it retains is not left behind by a finished drain.
   */
  track<T>(operation: () => Promise<T>): Promise<T> {
    if (this.#closed)
      return Promise.reject(
        new ArtifactReaderFailure(
          "unavailable",
          "Artifact resource scope is closed",
        ),
      );
    return this.#track(operation);
  }

  async #track<T>(operation: () => Promise<T>): Promise<T> {
    const running = Promise.resolve().then(operation);
    this.#active.add(running);
    try {
      return await running;
    } finally {
      this.#active.delete(running);
    }
  }

  async release(owner: ArtifactResourceOwner): Promise<ArtifactCleanupAttempt> {
    try {
      await this.#lease(owner).release();
      this.#pending.delete(owner);
      return { kind: "released" };
    } catch (cause: unknown) {
      this.#pending.add(owner);
      this.#observeCleanupFailure(owner, cause);
      return { kind: "failed", cause, owner, lease: this.#lease(owner) };
    }
  }

  cleanupFailure(
    outcome:
      | { readonly kind: "completed" }
      | { readonly kind: "failed"; readonly cause: unknown },
    failures: readonly [
      Extract<ArtifactCleanupAttempt, { readonly kind: "failed" }>,
      ...Extract<ArtifactCleanupAttempt, { readonly kind: "failed" }>[],
    ],
    partialObservation?: AnalysisPartialObservation,
  ): ArtifactReaderFailure {
    const observations = failures.map(({ cause, owner }) =>
      ArtifactReaderFailure.cleanupObservation(cause, owner.resource),
    );
    const primary =
      outcome.kind === "failed" ? outcome.cause : failures[0].cause;
    const inherited =
      outcome.kind === "failed" ? artifactPrimaryCleanupLeases(primary) : [];
    return ArtifactReaderFailure.withCleanup(
      primary,
      {
        reason: observations.map(({ reason }) => reason).join("; "),
        resources: [
          ...new Set(observations.flatMap(({ resources }) => resources)),
        ],
      },
      partialObservation,
      inherited === undefined
        ? undefined
        : [...new Set([...inherited, ...failures.map(({ lease }) => lease)])],
      failures.map(({ cause, lease }, index) => ({
        cause,
        cleanup: observations[index]!,
        cleanupLeases: [lease],
      })),
    );
  }

  retain(owner: ArtifactResourceOwner): void {
    this.#pending.add(owner);
  }

  retryCleanup(): Promise<void> {
    if (this.#draining !== undefined) return this.#draining;
    this.#draining = this.#drainAndRetry().finally(() => {
      this.#draining = undefined;
    });
    return this.#draining;
  }

  addCloseHook(hook: () => Promise<void>): void {
    this.#closeHooks.push(hook);
  }

  close(): Promise<void> {
    this.#closed = true;
    if (this.#closeInFlight !== undefined) return this.#closeInFlight;
    const attempt = this.#finishClose();
    let published: Promise<void>;
    published = attempt.finally(() => {
      if (this.#closeInFlight === published) this.#closeInFlight = undefined;
    });
    this.#closeInFlight = published;
    return published;
  }

  async #runCloseHooks(): Promise<Result<void, unknown>> {
    const failures: unknown[] = [];
    for (const hook of this.#closeHooks) {
      try {
        await hook();
      } catch (cause: unknown) {
        failures.push(cause);
      }
    }
    if (failures.length === 0) return ok(undefined);
    if (failures.length === 1) return err(failures[0]);
    return err(
      new ArtifactReaderFailure(
        "unavailable",
        "Close hooks remain incomplete",
        {
          cause: new AggregateError(failures),
          cleanupRejections: failures.map((cause) => ({
            cause,
            cleanup: ArtifactReaderFailure.cleanupObservation(
              cause,
              "close hook",
            ),
          })),
          cleanup: failures
            .map((cause) =>
              ArtifactReaderFailure.cleanupObservation(cause, "close hook"),
            )
            .reduce(appendCleanupObservation),
        },
      ),
    );
  }

  async #finishClose(): Promise<void> {
    const cleanup = await this.retryCleanup().then(
      () => ok(undefined),
      (cause: unknown) => err(cause),
    );
    const hooks = await this.#runCloseHooks();
    if (!cleanup.ok && !hooks.ok)
      throw this.#composeCloseFailures(cleanup.error, hooks.error);
    if (!hooks.ok) throw hooks.error;
    if (!cleanup.ok) throw cleanup.error;
  }

  #composeCloseFailures(
    cleanup: unknown,
    hookFailure: unknown,
  ): ArtifactReaderFailure {
    const retained = ArtifactReaderFailure.cleanupObservation(
      cleanup,
      "retained artifact cleanup",
    );
    const hook = ArtifactReaderFailure.cleanupObservation(
      hookFailure,
      "close hook",
    );
    const observation = appendCleanupObservation(retained, hook);
    const options = {
      cause: new AggregateError(
        [cleanup, hookFailure],
        "Retained cleanup and a close hook both failed",
      ),
      cleanup: observation,
      cleanupRejections: [
        { cause: cleanup, cleanup: retained },
        { cause: hookFailure, cleanup: hook },
      ],
    };
    const message = `Artifact cleanup remains incomplete: ${observation.resources.join(", ")}`;
    return new ArtifactReaderFailure("unavailable", message, options);
  }

  async #drainAndRetry(): Promise<void> {
    const failed = new Map<ArtifactResourceOwner, unknown>();
    while (true) {
      while (this.#active.size > 0) await Promise.allSettled(this.#active);
      for (const owner of this.#pending) {
        if (failed.has(owner)) continue;
        try {
          await this.#lease(owner).release();
          this.#pending.delete(owner);
        } catch (cause: unknown) {
          this.#observeCleanupFailure(owner, cause);
          failed.set(owner, cause);
        }
      }
      if (
        this.#active.size === 0 &&
        [...this.#pending].every((owner) => failed.has(owner))
      )
        break;
    }
    const failures = [...failed]
      .filter(([owner]) => this.#pending.has(owner))
      .map(([owner, cause]) => ({ owner, cause }));
    if (failures.length === 0) return;
    const observations = failures.map(({ owner, cause }) =>
      ArtifactReaderFailure.cleanupObservation(
        cause,
        owner.kind === "lease" && owner.lease instanceof AnalysisCleanupLease
          ? (owner.lease.cleanupResources ?? owner.resource)
          : owner.resource,
      ),
    );
    const resources = [
      ...new Set(observations.flatMap(({ resources }) => resources)),
    ];
    throw new ArtifactResourceRetryFailure(
      failures.map(({ owner }) => ({ owner, lease: this.#lease(owner) })),
      `Artifact cleanup remains incomplete: ${resources.join(", ")}`,
      {
        cause: new AggregateError(
          failures.map(({ cause }) => cause),
          "One or more artifact resources remain owned",
        ),
        cleanup: {
          reason: observations.map(({ reason }) => reason).join("; "),
          resources,
        },
      },
    );
  }

  #observeCleanupFailure(owner: ArtifactResourceOwner, cause: unknown): void {
    const retained = this.#leases.get(owner);
    if (retained !== undefined)
      retained.resources = [
        ...ArtifactReaderFailure.cleanupObservation(cause, owner.resource)
          .resources,
      ];
  }

  #lease(owner: ArtifactResourceOwner): AnalysisCleanupLease {
    if (owner.kind === "lease" && owner.lease instanceof AnalysisCleanupLease)
      return owner.lease;
    const previous = this.#leases.get(owner);
    if (previous !== undefined) return previous.lease;
    const retained: {
      readonly lease: AnalysisCleanupLease;
      resources: readonly string[];
    } = {
      resources: [owner.resource],
      lease: new AnalysisCleanupLease(() => cleanup(owner), {
        get cleanupResources() {
          return retained.resources;
        },
      }),
    };
    this.#leases.set(owner, retained);
    return retained.lease;
  }
}

const cleanup = async (owner: ArtifactResourceOwner): Promise<void> => {
  switch (owner.kind) {
    case "lease":
      await owner.lease.release();
      return;
    case "javascript-source-analysis":
      await owner.analysis.close();
      return;
    case "reader":
      await owner.reader.close();
      return;
    case "file-handle":
    case "directory-handle":
      await owner.handle.close();
      return;
    case "output-tree":
      await owner.tree.rollback();
      return;
    case "staged-output":
      await owner.output.close();
      return;
    case "private-runtime-root":
      await owner.root.close();
  }
};
