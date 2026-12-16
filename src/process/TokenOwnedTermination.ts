import { err, ok, type Result } from "../domain/result.js";
import { performance } from "node:perf_hooks";
import { setTimeout as delay } from "node:timers/promises";

import { processIdentityHasExited } from "./ProcessLifecycle.js";
import type {
  OwnedProcessGroup,
  ProcessOwnershipFact,
  ProcessOwnershipHost,
} from "./ProcessOwnership.js";
import {
  readNativeProcessIdentityMap,
  readProcessOwnershipFacts,
  systemProcessOwnershipHost,
} from "./ProcessOwnershipObservation.js";
import { readRunTokenCarriers } from "./ProcessRunTokenObservations.js";

const EXIT_POLL_INTERVAL_MS = 100;

export interface TokenOwnedTerminationHost {
  readonly ownership: ProcessOwnershipHost;
  readonly signalProcess: (pid: number, signal: NodeJS.Signals) => void;
}

const systemTerminationHost: TokenOwnedTerminationHost = {
  ownership: systemProcessOwnershipHost,
  signalProcess: (pid, signal) => {
    process.kill(pid, signal);
  },
};

const tokenOwnedFacts = async (
  runId: string,
  host: ProcessOwnershipHost,
): Promise<readonly ProcessOwnershipFact[]> =>
  (
    await readProcessOwnershipFacts(
      await readRunTokenCarriers(host, runId),
      host,
    )
  ).filter(
    (fact) =>
      fact.state === "same-generation" &&
      fact.token.state === "readable" &&
      fact.token.runId === runId &&
      !processIdentityHasExited(fact.identityAfter),
  );

const processGroupOf = ({ identityAfter }: ProcessOwnershipFact) =>
  identityAfter.state === "readable" &&
  identityAfter.relation?.state === "observed"
    ? identityAfter.relation.processGroupId
    : undefined;

const identityOf = ({ identityAfter }: ProcessOwnershipFact) =>
  identityAfter.state === "readable" ? identityAfter.identity : undefined;

const awaitExit = async (
  signalled: readonly ProcessOwnershipFact[],
  deadline: number,
  host: ProcessOwnershipHost,
): Promise<void> => {
  let pending = signalled;
  while (pending.length > 0) {
    const remaining = deadline - performance.now();
    if (remaining <= 0) return;
    await delay(Math.min(EXIT_POLL_INTERVAL_MS, remaining));
    const current = await readNativeProcessIdentityMap(
      pending.map(({ process }) => process),
      host,
    );
    pending = pending.filter((fact) => {
      const now = current.get(fact.process.pid);
      return (
        !processIdentityHasExited(now) &&
        !(now?.state === "readable" && now.identity !== identityOf(fact))
      );
    });
  }
};

const send = (deliver: () => void): boolean => {
  try {
    deliver();
    return true;
  } catch {
    return false;
  }
};

export class TokenOwnedTerminationFailure extends Error {
  readonly _tag = "TokenOwnedTerminationFailure";
  constructor(
    cause: unknown,
    readonly launchGroupSignalled: boolean,
  ) {
    super("Token-owned process termination inspection failed", { cause });
    this.name = this._tag;
  }
}

export const terminateTokenOwnedProcesses = async (
  ownership: Pick<OwnedProcessGroup, "runId" | "processGroupId">,
  graceMs: number,
  host: TokenOwnedTerminationHost = systemTerminationHost,
): Promise<
  Result<
    { readonly launchGroupSignalled: boolean },
    TokenOwnedTerminationFailure
  >
> => {
  const deadline = performance.now() + graceMs;
  let launchGroupSignalled = false;
  try {
    const owned = await tokenOwnedFacts(ownership.runId, host.ownership);
    const inGroup = (fact: ProcessOwnershipFact) =>
      processGroupOf(fact) === ownership.processGroupId;
    launchGroupSignalled =
      owned.some(inGroup) &&
      send(() => {
        host.ownership.signalGroup(ownership.processGroupId, "SIGTERM");
      });
    const signalled = launchGroupSignalled ? owned.filter(inGroup) : [];
    for (const fact of owned)
      if (
        !inGroup(fact) &&
        send(() => {
          host.signalProcess(fact.process.pid, "SIGTERM");
        })
      )
        signalled.push(fact);
    await awaitExit(signalled, deadline, host.ownership);
    return ok({ launchGroupSignalled });
  } catch (cause: unknown) {
    return err(new TokenOwnedTerminationFailure(cause, launchGroupSignalled));
  }
};
