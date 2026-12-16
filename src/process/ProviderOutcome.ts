import { launcherFailureOf, type LauncherFailure } from "./launchFailure.js";
import { OwnedCommandFailure } from "./OwnedCommand.js";
import type { ProviderProcessSnapshot } from "./ProviderProcess.js";
import type { RuntimeExhaustion } from "./RuntimeExhaustion.js";

export interface ProviderOutcomeOutput {
  readonly snapshot: ProviderProcessSnapshot;
  readonly truncated: boolean;
}

interface ProviderOutcomeFacts {
  readonly cause: unknown;
  readonly message: string;
  readonly output: ProviderOutcomeOutput | undefined;
}

export type ProviderOutcome =
  | (ProviderOutcomeFacts & {
      readonly kind: "launch-failed";
      readonly failure: LauncherFailure;
    })
  | (ProviderOutcomeFacts & {
      readonly kind: "cancelled";
      readonly reason: unknown;
    })
  | (ProviderOutcomeFacts & { readonly kind: "timeout" })
  | (ProviderOutcomeFacts & { readonly kind: "output-limit" })
  | (ProviderOutcomeFacts & { readonly kind: "memory-limit" })
  | (ProviderOutcomeFacts & {
      readonly kind: "runtime-exhausted";
      readonly exhaustion: RuntimeExhaustion;
      readonly exitCode: number | null;
      readonly signal: NodeJS.Signals | null;
    })
  | (ProviderOutcomeFacts & {
      readonly kind: "resource-signal";
      readonly signal: "SIGXCPU" | "SIGXFSZ";
    })
  | (ProviderOutcomeFacts & {
      readonly kind: "exited";
      readonly exitCode: number | null;
      readonly signal: NodeJS.Signals | null;
      readonly stopRequested: boolean;
    })
  | (ProviderOutcomeFacts & { readonly kind: "protocol" });

const outputOf = (
  snapshot: ProviderProcessSnapshot | null,
): ProviderOutcomeOutput | undefined =>
  snapshot === null
    ? undefined
    : {
        snapshot,
        truncated:
          snapshot.diagnosticTruncated === true ||
          snapshot.outputIncomplete === true,
      };

const ownedCommandOutcome = (failure: OwnedCommandFailure): ProviderOutcome => {
  const facts = {
    cause: failure,
    message: failure.message,
    output: outputOf(failure.snapshot),
  };
  if (failure.reason === "cancelled")
    return {
      ...facts,
      kind: "cancelled",
      reason:
        failure.cancellation === undefined
          ? failure
          : failure.cancellation.reason,
    };
  if (failure.snapshot?.memoryLimitReached === true)
    return { ...facts, kind: "memory-limit" };
  const snapshot = failure.snapshot;
  if (
    snapshot?.runtimeExhaustion !== undefined &&
    !failure.collectionFailure &&
    (failure.reason === "process" || failure.reason === "output-limit")
  )
    return {
      ...facts,
      kind: "runtime-exhausted",
      exhaustion: snapshot.runtimeExhaustion,
      exitCode: snapshot.exitCode ?? null,
      signal: snapshot.signal ?? null,
    };
  if (failure.reason !== "process") return { ...facts, kind: failure.reason };
  if (failure.collectionFailure || snapshot === null)
    return { ...facts, kind: "protocol" };
  if (snapshot.signal === "SIGXCPU" || snapshot.signal === "SIGXFSZ")
    return { ...facts, kind: "resource-signal", signal: snapshot.signal };
  return {
    ...facts,
    kind: "exited",
    exitCode: snapshot.exitCode ?? null,
    signal: snapshot.signal ?? null,
    stopRequested: snapshot.stopRequested === true,
  };
};

export function providerOutcomeOf(cause: OwnedCommandFailure): ProviderOutcome;
export function providerOutcomeOf(cause: unknown): ProviderOutcome | undefined;
export function providerOutcomeOf(cause: unknown): ProviderOutcome | undefined {
  if (cause instanceof OwnedCommandFailure) return ownedCommandOutcome(cause);
  const failure = launcherFailureOf(cause);
  if (failure === undefined || !(cause instanceof Error)) return undefined;
  return {
    kind: "launch-failed",
    failure,
    cause,
    message: cause.message,
    output: undefined,
  };
}
