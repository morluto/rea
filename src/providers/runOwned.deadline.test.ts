import { createDeferred } from "../../tests/fixtures/deferred.js";
import { setImmediate } from "node:timers/promises";
import { expect, it, onTestFinished, vi } from "vitest";
import { phaseGate } from "../../tests/support/lifecycleHarness.js";

import { AnalysisCleanupLease } from "../resources/AnalysisCleanupLease.js";
import {
  primaryAnalysisError,
  type AnalysisError,
  type AnalysisPartialObservation,
} from "../domain/analysisErrorBase.js";
import {
  AnalysisCancelledError,
  AnalysisTimeoutError,
  cancelledBy,
  OwnerCancellation,
} from "../domain/analysisErrorCore.js";
import { analysisSettingLimit } from "../domain/analysisSettingDefinitions.js";
import { Deadline } from "../domain/deadline.js";
import { analysisErrorWithCleanupFailure } from "../domain/analysisErrorCleanup.js";
import { ProviderCleanupError } from "../domain/providerCleanupError.js";
import type { JsonValue } from "../domain/jsonValue.js";
import { ok, err, type Result } from "../domain/result.js";
import { releaseOwnedCleanup } from "../../tests/support/cleanupRelease.js";
import { finalizedResult, runOwned, type Finalized } from "./runOwned.js";

const operation = "fixture_operation";
const project = (value: { readonly count: number }) =>
  ({
    kind: "retained-evidence",
    evidence_id: `counted-${String(value.count)}`,
  }) satisfies AnalysisPartialObservation;

const failure = <Value>(finalized: Finalized<Value>): AnalysisError => {
  const result = finalizedResult(finalized);
  if (result.ok) throw new Error(`expected an error, got ${finalized.kind}`);
  return result.error;
};

const untilAborted = (
  signal: AbortSignal | undefined,
  diagnostics?: Readonly<Record<string, JsonValue>>,
): Promise<Result<{ readonly count: number }, AnalysisError>> =>
  new Promise((resolve) => {
    if (signal === undefined) throw new Error("expected a work signal");
    const cancelled = () =>
      resolve(
        err(
          cancelledBy(operation, signal as AbortSignal & { aborted: true }, {
            partialObservation: project({ count: 1 }),
            ...(diagnostics === undefined ? {} : { diagnostics }),
          }),
        ),
      );
    if (signal.aborted) cancelled();
    else signal.addEventListener("abort", cancelled, { once: true });
  });

it("reports an elapsed work budget as a timeout, not a cancellation", async () => {
  let closes = 0;
  let observedReason: unknown;
  const finalized = await runOwned(
    async (signal) => {
      const result = await untilAborted(signal);
      observedReason = signal?.reason;
      return result;
    },
    {
      providerId: "fixture",
      operation,
      deadline: Deadline.after(20, { finalizeMs: 1000 }),
      close: async () => {
        closes += 1;
      },
      partial: project,
    },
  );
  expect(observedReason).toBe(OwnerCancellation.deadlineElapsed);
  expect(finalized.kind).toBe("failed");
  const error = failure(finalized);
  expect(error).toBeInstanceOf(AnalysisTimeoutError);
  expect(error).toMatchObject({ operation, timeoutMs: 20 });
  expect(error.cause).toBeInstanceOf(AnalysisCancelledError);
  expect(error.partialObservation).toEqual(project({ count: 1 }));
  expect(error.cleanupIncomplete).toBe(false);
  expect(closes).toBe(1);
});

const controlTime = () => {
  vi.useFakeTimers({ toFake: ["performance", "setTimeout", "clearTimeout"] });
  onTestFinished(() => {
    vi.useRealTimers();
  });
};

const timeoutRecovery = {
  userMessage: "fixture did not finish within fixture.timeout_ms (5 ms).",
  remediationAction: "Raise fixture.timeout_ms with update_analysis_settings.",
  limit: analysisSettingLimit("kuna.function_timeout_ms", 5, "runtime"),
  diagnostics: { accepted_deadline_ms: 5 },
};

it.each(["aborted", "late value"] as const)(
  "keeps timeout recovery and partial evidence without publishing work (%s)",
  async (outcome) => {
    if (outcome === "late value") controlTime();
    const commits: unknown[] = [];
    const finalized = await runOwned(
      async (signal) => {
        if (outcome === "aborted") return untilAborted(signal);
        vi.advanceTimersByTime(5);
        return ok({ count: 3 });
      },
      {
        providerId: "fixture",
        operation,
        deadline: Deadline.after(5),
        timeoutRecovery,
        close: async () => undefined,
        commit: async (value) => {
          commits.push(value);
        },
        partial: project,
      },
    );
    expect(commits).toEqual([]);
    const error = failure(finalized);
    expect(error).toBeInstanceOf(AnalysisTimeoutError);
    expect(error).toMatchObject({
      operation,
      timeoutMs: 5,
      ...timeoutRecovery,
      partialObservation: project({ count: outcome === "aborted" ? 1 : 3 }),
    });
  },
);

it("adds the recovery's diagnostics to the replaced outcome's own", async () => {
  const finalized = await runOwned(
    (signal) => untilAborted(signal, { observed_frames: 2 }),
    {
      providerId: "fixture",
      operation,
      deadline: Deadline.after(5),
      timeoutRecovery,
      close: async () => undefined,
      partial: project,
    },
  );
  expect(failure(finalized).diagnostics).toEqual({
    observed_frames: 2,
    accepted_deadline_ms: 5,
  });
});

it("keeps the timeout recovery on the primary when close also outlasts the finalize budget, and not on a completed value's retained cleanup", async () => {
  const timedOut = failure(
    await runOwned(untilAborted, {
      providerId: "fixture",
      operation,
      deadline: Deadline.after(5, { finalizeMs: 5 }),
      timeoutRecovery,
      close: () => new Promise<void>(() => undefined),
      partial: project,
    }),
  );
  expect(timedOut.cleanupIncomplete).toBe(true);
  expect(primaryAnalysisError(timedOut)).toMatchObject({
    userMessage: timeoutRecovery.userMessage,
    remediationAction: timeoutRecovery.remediationAction,
  });

  const completed = await runOwned(async () => ok({ count: 3 }), {
    providerId: "fixture",
    operation,
    deadline: Deadline.after(1000, { finalizeMs: 5 }),
    timeoutRecovery,
    fallbackResource: "fixture runtime",
    close: () => new Promise<void>(() => undefined),
    partial: project,
  });
  if (completed.kind !== "completed-cleanup-retained")
    throw new Error(`expected retained cleanup, got ${completed.kind}`);
  expect(completed.error).not.toBeInstanceOf(AnalysisTimeoutError);
  expect(completed.error.userMessage).not.toBe(timeoutRecovery.userMessage);
});

it("keeps a caller abort a cancellation even when the work budget also elapsed", async () => {
  controlTime();
  const caller = new AbortController();
  const callerReason = { caller: "stop" };
  const finalized = await runOwned(
    async (signal) => {
      caller.abort(callerReason);
      const result = await untilAborted(signal);
      vi.advanceTimersByTime(5);
      return result;
    },
    {
      providerId: "fixture",
      operation,
      signal: caller.signal,
      deadline: Deadline.after(5),
      close: async () => undefined,
      partial: project,
    },
  );
  expect(finalized.kind).toBe("cancelled");
  const error = failure(finalized);
  expect(error).toBeInstanceOf(AnalysisCancelledError);
  expect(error.cause).toBe(callerReason);
});

it("completes work that finishes within its budget and stops the budget timer", async () => {
  controlTime();
  let workSignal: AbortSignal | undefined;
  const finalized = await runOwned(
    async (signal) => {
      workSignal = signal;
      return ok({ count: 3 });
    },
    {
      providerId: "fixture",
      operation,
      deadline: Deadline.after(20),
      close: async () => undefined,
      partial: project,
    },
  );
  expect(finalized).toEqual({ kind: "completed", value: { count: 3 } });
  vi.advanceTimersByTime(20);
  expect(workSignal?.aborted).toBe(false);
});

it("leaves cleanup incomplete with its leases retained when close outlasts the finalize budget", async () => {
  const closing = createDeferred<void>();
  let released = false;
  const lease = new AnalysisCleanupLease(async () => {
    await closing.promise;
    released = true;
  }, ["/owned/root"]);
  const finalized = await runOwned(async () => ok({ count: 3 }), {
    providerId: "fixture",
    operation,
    deadline: Deadline.after(1000, { finalizeMs: 10 }),
    cleanupLeases: [lease],
    close: () => lease.release(),
    partial: project,
  });
  expect(finalized.kind).toBe("completed-cleanup-retained");
  if (finalized.kind !== "completed-cleanup-retained")
    throw new Error("expected retained cleanup");
  expect(finalized.value).toEqual({ count: 3 });
  expect(finalized.error.cleanupIncomplete).toBe(true);
  expect(finalized.error.cleanupResources).toEqual(["/owned/root"]);
  expect(released).toBe(false);
  closing.resolve();
  await lease.release();
  expect(released).toBe(true);
  expect(finalized.error.cleanupIncomplete).toBe(false);
});

const pendingClose = async (
  options: {
    cleanupLeases?: readonly AnalysisCleanupLease[];
    fallbackResource?: string;
  } = {},
) => {
  const close = phaseGate();
  const finalized = await runOwned(async () => ok({ count: 3 }), {
    providerId: "fixture",
    operation,
    deadline: Deadline.after(1000, { finalizeMs: 10 }),
    close: () => close.hold(),
    partial: project,
    ...options,
  });
  if (finalized.kind !== "completed-cleanup-retained")
    throw new Error(`expected retained cleanup, got ${finalized.kind}`);
  expect(finalized.error.cleanupIncomplete).toBe(true);
  return { close, error: finalized.error };
};

it.each(["omitted", "empty"])(
  "retains late close until release with %s leases",
  async (leases) => {
    const { close, error } = await pendingClose(
      leases === "empty"
        ? { cleanupLeases: [] }
        : { fallbackResource: "fixture runtime" },
    );
    expect(error.cleanupResources).toEqual([
      leases === "empty" ? `${operation} resources` : "fixture runtime",
    ]);
    close.release();
    await setImmediate();
    expect(error.cleanupIncomplete).toBe(false);
  },
);

it("keeps a work timeout primary when close also outlasts the finalize budget", async () => {
  const finalized = await runOwned(untilAborted, {
    providerId: "fixture",
    operation,
    deadline: Deadline.after(5, { finalizeMs: 5 }),
    close: () => new Promise<void>(() => undefined),
    partial: project,
  });
  expect(finalized.kind).toBe("failed");
  const error = failure(finalized);
  expect(error.cleanupIncomplete).toBe(true);
  expect(primaryAnalysisError(error)).toBeInstanceOf(AnalysisTimeoutError);
});

it("treats a budget that elapsed before work started as a timeout, even for work that never yields", async () => {
  let startedAborted: boolean | undefined;
  const commits: unknown[] = [];
  const finalized = await runOwned(
    async (signal) => {
      startedAborted = signal?.aborted;
      return ok({ count: 3 });
    },
    {
      providerId: "fixture",
      operation,
      deadline: Deadline.after(0),
      close: async () => undefined,
      commit: async (value) => {
        commits.push(value);
      },
      partial: project,
    },
  );
  expect(startedAborted).toBe(true);
  expect(commits).toEqual([]);
  expect(failure(finalized)).toBeInstanceOf(AnalysisTimeoutError);
});

it("keeps a caller abort during cleanup a cancellation with the caller's reason after the budget elapsed", async () => {
  const caller = new AbortController();
  const callerReason = { caller: "stop" };
  const finalized = await runOwned(untilAborted, {
    providerId: "fixture",
    operation,
    signal: caller.signal,
    deadline: Deadline.after(5, { finalizeMs: 1000 }),
    close: async () => {
      caller.abort(callerReason);
    },
    partial: project,
  });
  expect(finalized.kind).toBe("cancelled");
  const error = failure(finalized);
  expect(error).toBeInstanceOf(AnalysisCancelledError);
  expect(error.cause).toBe(callerReason);
  expect(error.partialObservation).toEqual(project({ count: 1 }));
});

it("follows a late close rejection's own retry owner when no leases were supplied", async () => {
  const producerCleanup = new ProviderCleanupError("fixture", ["/owned/root"], {
    reason: "still owned",
  });
  const { close, error } = await pendingClose();
  expect(error.cleanupResources).toEqual([`${operation} resources`]);
  close.reject(producerCleanup);
  await setImmediate();
  expect(error.cleanupIncomplete).toBe(true);
  expect(error.cleanupResources).toEqual(["/owned/root"]);
  releaseOwnedCleanup(producerCleanup);
  expect(error.cleanupIncomplete).toBe(false);
});

it("keeps captured output when a budget cancellation becomes a timeout", async () => {
  const capturedOutput = {
    stdout: "partial stdout",
    stderr: "",
    truncated: false,
  };
  const finalized = await runOwned(
    async (signal) => {
      const result = await untilAborted(signal);
      if (result.ok) return result;
      return err(
        cancelledBy(operation, signal as AbortSignal & { aborted: true }, {
          capturedOutput,
        }),
      );
    },
    {
      providerId: "fixture",
      operation,
      deadline: Deadline.after(5),
      close: async () => undefined,
      partial: project,
    },
  );
  const error = failure(finalized);
  expect(error).toBeInstanceOf(AnalysisTimeoutError);
  expect(error.capturedOutput).toEqual(capturedOutput);
});

it("keeps the caller's reason when the caller aborts after the budget but before work settles", async () => {
  const caller = new AbortController();
  const callerReason = { caller: "stop" };
  const finalized = await runOwned(
    async (signal) => {
      const result = await untilAborted(signal);
      caller.abort(callerReason);
      return result;
    },
    {
      providerId: "fixture",
      operation,
      signal: caller.signal,
      deadline: Deadline.after(5),
      close: async () => undefined,
      partial: project,
    },
  );
  expect(finalized.kind).toBe("cancelled");
  const error = failure(finalized);
  expect(error.cause).toBe(callerReason);
});

it("keeps the work's retained cleanup when a budget cancellation becomes a timeout and close also fails", async () => {
  const childRelease = new AnalysisCleanupLease(
    async () => undefined,
    ["/owned/child"],
  );
  const finalized = await runOwned(
    async (signal) => {
      const result = await untilAborted(signal);
      if (result.ok) return result;
      const child = new ProviderCleanupError("fixture", ["/owned/child"], {
        reason: "child still owned",
      });
      childRelease.bindCleanupError(child);
      return err(
        analysisErrorWithCleanupFailure(
          result.error,
          child,
          operation,
        ).bindCleanupDependencies([child]),
      );
    },
    {
      providerId: "fixture",
      operation,
      deadline: Deadline.after(5),
      close: async () => {
        throw new ProviderCleanupError("fixture", ["/owned/root"], {
          reason: "root still owned",
        }).bindCleanupReleaseClaim({ cleanupReleased: true });
      },
      partial: project,
    },
  );
  const error = failure(finalized);
  expect(primaryAnalysisError(error)).toBeInstanceOf(AnalysisTimeoutError);
  expect(error.cleanupIncomplete).toBe(true);
  expect(error.cleanupResources).toContain("/owned/child");
  await childRelease.release();
  expect(error.cleanupIncomplete).toBe(false);
});

it("reports a work timeout when work throws the budget's abort reason", async () => {
  const finalized = await runOwned(
    async (signal) => {
      signal?.throwIfAborted();
      return ok({ count: 1 });
    },
    {
      providerId: "fixture",
      operation,
      deadline: Deadline.after(0),
      close: async () => undefined,
      partial: project,
    },
  );
  expect(finalized.kind).toBe("failed");
  const error = failure(finalized);
  expect(error).toBeInstanceOf(AnalysisTimeoutError);
  expect(error.cause).toBeInstanceOf(AnalysisCancelledError);
  expect((error.cause as AnalysisError).cause).toBe(
    OwnerCancellation.deadlineElapsed,
  );
});

it("keeps a thrown caller abort reason an adapter failure, with the caller's cancellation retained", async () => {
  const caller = new AbortController();
  const callerReason = { caller: "stop" };
  caller.abort(callerReason);
  const finalized = await runOwned(
    async (signal) => {
      signal?.throwIfAborted();
      return ok({ count: 1 });
    },
    {
      providerId: "fixture",
      operation,
      signal: caller.signal,
      close: async () => undefined,
      partial: project,
    },
  );
  expect(finalized.kind).toBe("failed");
  const error = failure(finalized);
  expect(error._tag).toBe("ProviderAdapterError");
  expect(error.cause).toBe(callerReason);
  expect(
    error.secondaryFailures.some(
      (secondary) =>
        secondary instanceof AnalysisCancelledError &&
        secondary.cause === callerReason,
    ),
  ).toBe(true);
});

it("keeps a late close rejection without cleanup of its own from confirming release", async () => {
  const { close, error } = await pendingClose();
  close.reject(cancelledBy(operation, OwnerCancellation.ownerClosed));
  await setImmediate();
  expect(error.cleanupIncomplete).toBe(true);
  expect(error.cleanupResources).toEqual([`${operation} resources`]);
});

it("follows a late close rejection whose owner already released before it arrived", async () => {
  const producerCleanup = new ProviderCleanupError("fixture", ["/owned/root"], {
    reason: "released by a retry",
  });
  const { close, error } = await pendingClose();
  releaseOwnedCleanup(producerCleanup);
  close.reject(producerCleanup);
  await setImmediate();
  expect(error.cleanupIncomplete).toBe(false);
  expect(error.cleanupResources).toEqual(["/owned/root"]);
});

it("keeps failures the work recorded when a budget cancellation is replaced", async () => {
  const recorded = new ProviderCleanupError("fixture", [], {
    reason: "recorded during work",
  });
  const timedOut = await runOwned(
    async (signal) => {
      const result = await untilAborted(signal);
      if (!result.ok) result.error.retainSecondaryFailure(recorded);
      return result;
    },
    {
      providerId: "fixture",
      operation,
      deadline: Deadline.after(5),
      close: async () => undefined,
      partial: project,
    },
  );
  expect(failure(timedOut)).toBeInstanceOf(AnalysisTimeoutError);
  expect(failure(timedOut).secondaryFailures).toContain(recorded);

  const caller = new AbortController();
  const cancelled = await runOwned(
    async (signal) => {
      const result = await untilAborted(signal);
      if (!result.ok) result.error.retainSecondaryFailure(recorded);
      caller.abort({ caller: "stop" });
      return result;
    },
    {
      providerId: "fixture",
      operation,
      signal: caller.signal,
      deadline: Deadline.after(5),
      close: async () => undefined,
      partial: project,
    },
  );
  expect(cancelled.kind).toBe("cancelled");
  expect(failure(cancelled).secondaryFailures).toContain(recorded);
});
