import { OwnerCancellation } from "../domain/analysisErrorCore.js";
import type { ProcessInspectionFailure } from "./ProcessInspectionCleanup.js";
import { RegularFileCleanupFailure } from "../filesystem/OwnedRegularFile.js";
import {
  assertProcessOwnershipInspectionActive,
  ProcessOwnershipInspectionCancelled,
  ProcessOwnershipIdentityBatchFailure,
} from "./ProcessInspectionCancellation.js";
import {
  prepareProcessOwnershipInspection,
  systemProcessOwnershipHost,
} from "./ProcessOwnershipObservation.js";
import { DarwinProcessOwnershipInspectionError } from "./DarwinProcessRunTokenReader.js";
import { finished, Transform, Writable } from "node:stream";
import type { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";

import type {
  OwnedProviderProcessSpawnOptions,
  ProviderProcessSnapshot,
  ProcessDiagnosticBudget,
  ProviderProcessStopResult,
  ProviderProcessInspectionCleanup,
  ProcessTerminationPolicy,
  SpawnedOwnedProviderProcess,
} from "./ProviderProcess.js";
import {
  ProviderProcessSupervisor,
  spawnOwnedProviderProcess,
} from "./ProviderProcess.js";
import {
  cleanupOwnedProcessGroup,
  type OwnedProcessGroup,
  type ProcessCleanupFailure,
} from "./ProcessOwnership.js";
import { AbortedWait, waitForAbortable } from "./AbortablePromise.js";
import type { ManagedRuntime } from "./RuntimeExhaustion.js";
import { ProviderStartupDeadline } from "./ProviderDeadline.js";
import { errorMessage } from "../kernel/errorMessage.js";
import { launcherFailureOf, type LauncherFailure } from "./launchFailure.js";

export class OwnedCommandFailure extends Error {
  readonly #cancellation: { readonly reason: unknown } | undefined;

  get cancellation(): { readonly reason: unknown } | undefined {
    return this.#cancellation;
  }
  readonly processError: Error | undefined;
  readonly cleanupResult: ProcessCleanupFailure | undefined;
  readonly collectionFailure: boolean;
  readonly #preparationFailure: ProcessInspectionFailure | undefined;
  get preparationFailure(): ProcessInspectionFailure | undefined {
    return this.#preparationFailure;
  }
  readonly #inspectionCleanup: ProviderProcessInspectionCleanup | undefined;
  get inspectionCleanup(): ProviderProcessInspectionCleanup | undefined {
    return this.#inspectionCleanup;
  }

  constructor(
    readonly reason: "cancelled" | "timeout" | "output-limit" | "process",
    message: string,
    readonly snapshot: ProviderProcessSnapshot | null = null,
    readonly cleanupFailure: string | null = null,
    options?: ErrorOptions & {
      readonly cancellation?: { readonly reason: unknown } | undefined;
      readonly processError?: Error | undefined;
      readonly cleanupResult?: ProcessCleanupFailure;
      readonly collectionFailure?: boolean;
      readonly preparationFailure?: ProcessInspectionFailure;
      readonly inspectionCleanup?: ProviderProcessInspectionCleanup;
    },
    readonly resources: readonly string[] = [],
    readonly cleanupOwner?: ProviderProcessSupervisor,
  ) {
    super(message, options);
    this.#cancellation =
      options?.cancellation === undefined
        ? undefined
        : { reason: options.cancellation.reason };
    this.processError = options?.processError;
    this.cleanupResult = options?.cleanupResult;
    this.collectionFailure = options?.collectionFailure ?? false;
    this.#preparationFailure = options?.preparationFailure;
    this.#inspectionCleanup = options?.inspectionCleanup;
  }
}

export const ownedCommandResources = (
  ownership: OwnedProcessGroup,
  directory?: string,
): readonly string[] => [
  ownership.runId,
  ...(directory === undefined ? [] : [directory]),
  `pid:${ownership.leaderPid}`,
  `process-group:${ownership.processGroupId}`,
];

interface OwnedCommandLimits {
  readonly diagnosticBytes: ProcessDiagnosticBudget;
  readonly runtime?: ManagedRuntime;
  readonly stdin?: "pipe" | "closed-pipe";
  readonly acceptNonZeroExit?: boolean;
  readonly observeCompleted?: (snapshot: ProviderProcessSnapshot) => void;
  readonly stdout?: Writable;
  readonly maxStdoutBytes?: number;
  readonly termination?: ProcessTerminationPolicy;
}

export const prepareOwnedCommand = async (
  signal?: AbortSignal,
): Promise<void> => {
  if (systemProcessOwnershipHost.platform !== "darwin") return;
  try {
    assertProcessOwnershipInspectionActive(signal);
    await prepareProcessOwnershipInspection(signal);
  } catch (cause: unknown) {
    throwCommandPreparationFailure(
      cause,
      signal?.aborted === true ? "cancelled" : undefined,
    );
  }
};

export function throwCommandPreparationFailure(
  cause: unknown,
  interruption: "cancelled" | "timeout" | undefined,
): never {
  const cancellation = ProcessOwnershipInspectionCancelled.from(cause);
  const preparationFailure =
    cause instanceof DarwinProcessOwnershipInspectionError ||
    cause instanceof RegularFileCleanupFailure ||
    cause instanceof ProcessOwnershipIdentityBatchFailure
      ? cause
      : cancellation;
  if (
    preparationFailure instanceof RegularFileCleanupFailure ||
    (preparationFailure instanceof ProcessOwnershipIdentityBatchFailure &&
      preparationFailure.origin === "physical") ||
    (preparationFailure instanceof DarwinProcessOwnershipInspectionError &&
      preparationFailure.cancellation === undefined)
  )
    throw preparationFailure;
  const preparationCancellation =
    preparationFailure instanceof DarwinProcessOwnershipInspectionError
      ? preparationFailure.cancellation
      : undefined;
  if (cancellation !== undefined || preparationCancellation !== undefined)
    throw new OwnedCommandFailure(
      interruption ?? "cancelled",
      interruption !== "timeout"
        ? "Command cancelled during ownership preparation."
        : "Command deadline elapsed during ownership preparation.",
      null,
      null,
      {
        cause,
        ...(interruption === "timeout"
          ? {}
          : {
              cancellation: {
                reason:
                  cancellation === undefined
                    ? preparationCancellation?.reason
                    : cancellation.reason,
              },
            }),
        ...(preparationFailure === undefined ? {} : { preparationFailure }),
      },
    );
  throw cause;
}

export const preparationHostCapacityFailure = (
  cause: unknown,
): LauncherFailure | undefined => {
  if (cause instanceof OwnedCommandFailure && cause.cancellation !== undefined)
    return undefined;
  const preparation =
    cause instanceof OwnedCommandFailure ? cause.preparationFailure : cause;
  if (
    !(preparation instanceof DarwinProcessOwnershipInspectionError) ||
    preparation.cancellation !== undefined
  )
    return undefined;
  const launch = launcherFailureOf(preparation.cause);
  return launch?.kind === "host-exhausted" ? launch : undefined;
};

export const runOwnedCommand = async (
  spawn: OwnedProviderProcessSpawnOptions,
  limits: OwnedCommandLimits & {
    readonly timeoutMs: number | null;
  },
  options: {
    readonly signal?: AbortSignal | undefined;
    /** Bounded caller-owned bytes/text delivered through piped stdin, never argv or diagnostics. */
    readonly input?: string | Uint8Array;
    /** Synchronously record the admitted body's handoff to child stdin. */
    readonly onInputSubmission?: () => void;
    /** Synchronously accept unresolved cleanup ownership; execution still returns its original outcome. Must not throw. */
    readonly retainCleanup?: (
      owner: ProviderProcessSupervisor,
      result: Extract<ProviderProcessStopResult, { status: "incomplete" }>,
    ) => void;
    readonly launcher?: (
      input: OwnedProviderProcessSpawnOptions,
    ) => Promise<SpawnedOwnedProviderProcess>;
  } = {},
): Promise<ProviderProcessSnapshot> => {
  const callerSignal = options.signal ?? spawn.signal;
  if (
    options.input !== undefined &&
    spawn.stdin !== "pipe" &&
    limits.stdin === undefined
  )
    throw new TypeError("Owned command input requires piped stdin");
  if (callerSignal?.aborted)
    throw new OwnedCommandFailure(
      "cancelled",
      "Command cancelled before launch.",
      null,
      null,
      { cancellation: { reason: callerSignal.reason } },
    );
  const deadline =
    limits.timeoutMs === null
      ? undefined
      : new ProviderStartupDeadline(limits.timeoutMs, callerSignal);
  const control = deadline ?? {
    signal: callerSignal ?? new AbortController().signal,
    get interruption(): "cancelled" | undefined {
      return callerSignal?.aborted === true ? "cancelled" : undefined;
    },
  };
  try {
    return await collectOwnedCommand(
      spawn,
      limits,
      options.launcher ?? spawnOwnedProviderProcess,
      control,
      callerSignal,
      options.retainCleanup,
      options.input,
      options.onInputSubmission,
    );
  } finally {
    deadline?.dispose();
  }
};

interface CommandProcessFailure {
  readonly message: string;
  readonly cause?: unknown;
  readonly processError?: Error | undefined;
}

const exitFailure = {
  message: "Command failed; inspect its exit status and diagnostics.",
};

const observedProcessFailure = (
  failure: CommandProcessFailure,
  snapshot: ProviderProcessSnapshot | null,
  collectionFailure: boolean,
): OwnedCommandFailure =>
  new OwnedCommandFailure("process", failure.message, snapshot, null, {
    ...("cause" in failure ? { cause: failure.cause } : {}),
    processError: failure.processError,
    collectionFailure,
  });

const collectOwnedCommand = async (
  spawn: OwnedProviderProcessSpawnOptions,
  limits: OwnedCommandLimits,
  launcher: (
    input: OwnedProviderProcessSpawnOptions,
  ) => Promise<SpawnedOwnedProviderProcess>,
  deadline: Pick<ProviderStartupDeadline, "signal" | "interruption">,
  callerSignal?: AbortSignal,
  retainCleanup?: (
    owner: ProviderProcessSupervisor,
    result: Extract<ProviderProcessStopResult, { status: "incomplete" }>,
  ) => void,
  input?: string | Uint8Array,
  onInputSubmission?: () => void,
): Promise<ProviderProcessSnapshot> => {
  const signal = deadline.signal;
  let launched: SpawnedOwnedProviderProcess;
  try {
    launched = await launcher({
      ...spawn,
      ...(limits.stdin === undefined ? {} : { stdin: "pipe" }),
      signal,
    });
  } catch (cause: unknown) {
    throwCommandPreparationFailure(cause, deadline.interruption);
  }
  let exceeded = false;
  let outputLimitObservedBeforeInterruption = false;
  let processFailure: CommandProcessFailure | undefined;
  let processFailureBeforeInterruption:
    | (CommandProcessFailure & { readonly collectionFailure: boolean })
    | undefined;
  const waitWake = new AbortController();
  const wakeSignal = AbortSignal.any([signal, waitWake.signal]);
  const wakeMonitor = (): void => {
    if (!waitWake.signal.aborted)
      waitWake.abort(OwnerCancellation.noLongerNeeded);
  };
  const recordCollectionFailure = (failure: CommandProcessFailure): void => {
    processFailure ??= failure;
    if (deadline.interruption === undefined)
      processFailureBeforeInterruption ??= {
        ...processFailure,
        collectionFailure: true,
      };
    wakeMonitor();
  };
  const supervisor = new ProviderProcessSupervisor(
    {
      ...launched,
      ownsProcessLifetime: true,
      cleanup:
        launched.cleanup ??
        (() => cleanupOwnedProcessGroup(launched.ownership)),
    },
    {
      captureStdout: limits.stdout === undefined,
      maxDiagnosticBytes: limits.diagnosticBytes,
      ...(limits.runtime === undefined ? {} : { runtime: limits.runtime }),
      onDiagnostic: (event) => {
        if (event.type === "output" && event.truncated === true) {
          exceeded = true;
          if (deadline.interruption === undefined)
            outputLimitObservedBeforeInterruption = true;
          wakeMonitor();
        }
        if (event.type === "error") {
          recordCollectionFailure({
            message: event.message,
            ...(event.cause === undefined
              ? {}
              : { cause: event.cause, processError: event.cause }),
          });
        }
        if (event.type === "exit" && deadline.interruption === undefined) {
          const acceptedNonzeroExit =
            limits.acceptNonZeroExit === true &&
            event.code !== null &&
            event.code !== 0 &&
            event.signal === null;
          if (
            event.signal !== null ||
            (event.code !== null && event.code !== 0 && !acceptedNonzeroExit)
          )
            processFailureBeforeInterruption ??= {
              ...exitFailure,
              collectionFailure: false,
            };
        }
      },
    },
  );
  const abandoned = new AbortController();
  const collectionSignal = AbortSignal.any([signal, abandoned.signal]);
  const consumed = consumeStdout(
    launched.process.stdout,
    limits.stdout,
    collectionSignal,
    limits.maxStdoutBytes === undefined
      ? undefined
      : {
          maxBytes: limits.maxStdoutBytes,
          exceeded: () => {
            exceeded = true;
            if (deadline.interruption === undefined)
              outputLimitObservedBeforeInterruption = true;
            wakeMonitor();
          },
        },
  );
  void consumed.then((failure) => {
    if (failure !== undefined) recordCollectionFailure(failure);
  });
  let inputFailure: CommandProcessFailure | undefined;
  let inputCompleted = Promise.resolve();
  let failure: OwnedCommandFailure | undefined;
  const interruptionOrObservedFailure = (
    interruption: "cancelled" | "timeout" | undefined,
    snapshot: ProviderProcessSnapshot | null = null,
  ): OwnedCommandFailure | undefined => {
    if (interruption === undefined) return;
    if (outputLimitObservedBeforeInterruption)
      return new OwnedCommandFailure(
        "output-limit",
        "Command diagnostic output exceeded its complete-output budget.",
        snapshot,
      );
    if (processFailureBeforeInterruption !== undefined)
      return observedProcessFailure(
        processFailureBeforeInterruption,
        snapshot,
        processFailureBeforeInterruption.collectionFailure,
      );
    return new OwnedCommandFailure(
      interruption,
      interruption === "cancelled"
        ? "Command cancelled."
        : "Command deadline elapsed.",
      snapshot,
      null,
      interruption === "cancelled"
        ? { cancellation: { reason: signal.reason } }
        : undefined,
    );
  };
  try {
    if (input !== undefined || limits.stdin === "closed-pipe") {
      // Ownership preparation and launch must not consume the deadline and
      // still deliver a body after the caller has stopped waiting.
      const interrupted = interruptionOrObservedFailure(deadline.interruption);
      if (interrupted !== undefined) throw interrupted;
      inputCompleted = finishCommandInput(
        launched.process.stdin,
        (cause) => {
          inputFailure ??= {
            cause,
            message: `stdin stream failed: ${errorMessage(cause)}`,
            processError: cause instanceof Error ? cause : undefined,
          };
          recordCollectionFailure(inputFailure);
          abandoned.abort(OwnerCancellation.noLongerNeeded);
        },
        input,
        onInputSubmission,
      );
    }
    while (!(await supervisor.waitForOutputClose(undefined, wakeSignal))) {
      const interrupted = interruptionOrObservedFailure(deadline.interruption);
      if (interrupted !== undefined) throw interrupted;
      if (exceeded)
        throw new OwnedCommandFailure(
          "output-limit",
          "Command diagnostic output exceeded its complete-output budget.",
        );
      if (processFailure !== undefined)
        throw observedProcessFailure(processFailure, null, true);
      if (waitWake.signal.aborted) break;
    }
    const sinkFailure = await waitForAbortable(consumed, collectionSignal);
    if (!(sinkFailure instanceof AbortedWait)) processFailure ??= sinkFailure;
    await waitForAbortable(inputCompleted, collectionSignal);
    const snapshot = supervisor.snapshot();
    const interrupted = interruptionOrObservedFailure(
      deadline.interruption,
      snapshot,
    );
    if (interrupted !== undefined) throw interrupted;
    if (exceeded)
      throw new OwnedCommandFailure(
        "output-limit",
        "Command diagnostic output exceeded its complete-output budget.",
        snapshot,
      );
    const acceptedNonzeroExit =
      limits.acceptNonZeroExit === true &&
      snapshot.exitCode !== null &&
      snapshot.exitCode !== undefined &&
      snapshot.exitCode !== 0 &&
      snapshot.signal === null;
    if (processFailure !== undefined)
      throw observedProcessFailure(processFailure, snapshot, true);
    if (
      (snapshot.exitCode !== 0 || snapshot.signal !== null) &&
      !acceptedNonzeroExit
    )
      throw observedProcessFailure(exitFailure, snapshot, false);
    limits.observeCompleted?.(snapshot);
  } catch (cause: unknown) {
    failure =
      cause instanceof OwnedCommandFailure
        ? cause
        : new OwnedCommandFailure(
            "process",
            "Command collection failed.",
            null,
            null,
            { cause },
          );
  }
  wakeMonitor();
  abandoned.abort(OwnerCancellation.noLongerNeeded);
  const stopped = await supervisor.stop(
    limits.termination === undefined ? {} : { termination: limits.termination },
  );
  const snapshot = supervisor.snapshot();
  if (failure === undefined && inputFailure !== undefined)
    failure =
      interruptionOrObservedFailure(deadline.interruption, snapshot) ??
      observedProcessFailure(inputFailure, snapshot, true);
  const cancellation =
    failure?.cancellation ??
    (callerSignal?.aborted ? { reason: callerSignal.reason } : undefined);
  if (stopped.status === "incomplete" && retainCleanup !== undefined)
    retainCleanup(supervisor, stopped);
  else if (stopped.status === "incomplete") {
    const interruption =
      failure !== undefined
        ? undefined
        : callerSignal?.aborted
          ? ("cancelled" as const)
          : deadline.interruption === "timeout"
            ? ("timeout" as const)
            : undefined;
    throw new OwnedCommandFailure(
      failure?.reason ?? interruption ?? "process",
      failure?.message ??
        (interruption === "cancelled"
          ? "Command cancelled during final cleanup."
          : interruption === "timeout"
            ? "Command deadline elapsed during final cleanup."
            : "Command cleanup failed."),
      snapshot,
      stopped.reason,
      {
        cancellation,
        ...(failure === undefined
          ? {}
          : { cause: failure, processError: failure.processError }),
        ...(stopped.cleanupResult === undefined
          ? {}
          : { cleanupResult: stopped.cleanupResult }),
        ...(stopped.inspectionCleanup === undefined
          ? {}
          : { inspectionCleanup: stopped.inspectionCleanup }),
        ...(failure?.collectionFailure === true
          ? { collectionFailure: true }
          : {}),
      },
      ownedCommandResources(launched.ownership, spawn.cwd),
      supervisor,
    );
  }
  if (failure !== undefined)
    throw new OwnedCommandFailure(
      failure.reason,
      failure.message,
      snapshot,
      failure.cleanupFailure,
      {
        cause: failure,
        cancellation,
        processError: failure.processError,
        ...(failure.cleanupResult === undefined
          ? {}
          : { cleanupResult: failure.cleanupResult }),
        ...(failure.inspectionCleanup === undefined
          ? {}
          : { inspectionCleanup: failure.inspectionCleanup }),
        ...(failure.collectionFailure ? { collectionFailure: true } : {}),
      },
      failure.resources,
    );
  if (callerSignal?.aborted)
    throw new OwnedCommandFailure(
      "cancelled",
      "Command cancelled.",
      snapshot,
      null,
      {
        cancellation: { reason: callerSignal.reason },
      },
    );
  if (deadline.interruption === "timeout")
    throw new OwnedCommandFailure(
      "timeout",
      "Command deadline elapsed during final cleanup.",
      snapshot,
    );
  return snapshot;
};

const finishCommandInput = (
  input: Writable | null | undefined,
  failed: (cause: unknown) => void,
  payload?: string | Uint8Array,
  onInputSubmission?: () => void,
): Promise<void> => {
  if (input === null || input === undefined) {
    failed(new Error("stdin stream is unavailable"));
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    const failure = (cause: unknown): void => {
      failed(cause);
      resolve();
    };
    input.on("error", failure);
    finished(input, { readable: false }, (cause) => {
      if (cause !== undefined && cause !== null) failure(cause);
      else if (!input.writableFinished)
        failure(new Error("closed before writable finalization completed"));
      else resolve();
    });
    try {
      if (payload !== undefined) onInputSubmission?.();
      input.end(payload);
    } catch (cause: unknown) {
      failure(cause);
    }
  });
};

export class OwnedCommandStdoutBytes extends Writable {
  readonly #chunks: Buffer[] = [];
  #length = 0;
  #free = 0;

  get bytes(): Buffer {
    return Buffer.concat(this.#chunks, this.#length);
  }

  override _write(
    chunk: Buffer,
    _encoding: BufferEncoding,
    callback: (error?: Error | null) => void,
  ): void {
    const copied = Math.min(this.#free, chunk.byteLength);
    if (copied > 0) {
      const last = this.#chunks[this.#chunks.length - 1]!;
      chunk.copy(last, last.length - this.#free, 0, copied);
      this.#free -= copied;
    }
    if (copied < chunk.byteLength) {
      const remaining = chunk.byteLength - copied;
      const capacity = Math.max(
        remaining,
        Math.min(this.#length, Buffer.poolSize),
      );
      const block = Buffer.allocUnsafe(capacity);
      chunk.copy(block, 0, copied);
      this.#chunks.push(block);
      this.#free = capacity - remaining;
    }
    this.#length += chunk.byteLength;
    callback();
  }
}

const stdoutLimit = (limit: {
  readonly maxBytes: number;
  readonly exceeded: () => void;
}): Transform => {
  let passed = 0;
  let reported = false;
  return new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      const remaining = limit.maxBytes - passed;
      if (chunk.byteLength <= remaining) {
        passed += chunk.byteLength;
        callback(null, chunk);
        return;
      }
      if (remaining > 0) this.push(chunk.subarray(0, remaining));
      passed = limit.maxBytes;
      if (!reported) {
        reported = true;
        limit.exceeded();
      }
      callback();
    },
  });
};

const consumeStdout = (
  stdout: Readable | null,
  sink: Writable | undefined,
  signal: AbortSignal,
  limit?: Parameters<typeof stdoutLimit>[0],
): Promise<CommandProcessFailure | undefined> => {
  if (sink === undefined) return Promise.resolve(undefined);
  if (stdout === null) {
    sink.destroy();
    return Promise.resolve({ message: "stdout stream is unavailable" });
  }
  return (
    limit === undefined
      ? pipeline(stdout, sink, { signal })
      : pipeline(stdout, stdoutLimit(limit), sink, { signal })
  ).then(
    () => undefined,
    (cause: unknown) => ({
      message: `stdout stream failed: ${errorMessage(cause)}`,
      cause,
    }),
  );
};
