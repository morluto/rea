import { expect, it } from "vitest";

import { OwnerCancellation } from "../domain/analysisErrorCore.js";
import { err, ok, type Result } from "../domain/result.js";
import type { AbortedWait } from "../process/AbortablePromise.js";
import {
  BridgeStartupCoordinator,
  type BridgeStartupCallbacks,
  type StartupFailureObservation,
} from "./BridgeStartupCoordinator.js";

type TestFailure =
  | { readonly kind: "cancelled"; readonly reason: unknown }
  | { readonly kind: "failed"; readonly blocked: boolean }
  | { readonly kind: "memoized" }
  | { readonly kind: "close-failed"; readonly cause?: unknown };

const cancelFailure = (
  signal: AbortSignal | undefined,
  aborted?: AbortedWait,
): TestFailure => ({
  kind: "cancelled",
  reason: aborted !== undefined ? aborted.carried : signal?.reason,
});

/**
 * `start()` consults `activeClose` on every entry, so counting it bounds a
 * retry loop that a stale startup slot would otherwise spin forever.
 */
const boundedStartEntries = (limit: number) => {
  let entries = 0;
  return (): undefined => {
    entries += 1;
    if (entries > limit)
      throw new Error(
        `start() entered ${String(entries)} times (limit ${String(limit)}): the retry loop is spinning on a stale startup slot`,
      );
    return undefined;
  };
};

const deferred = <T>() => {
  let resolve!: (value: T) => void;
  let reject!: (cause: unknown) => void;
  const promise = new Promise<T>((okResolve, failReject) => {
    resolve = okResolve;
    reject = failReject;
  });
  return { promise, resolve, reject };
};

const createCoordinator = (
  overrides: Partial<BridgeStartupCallbacks<string, TestFailure, void>> &
    Pick<BridgeStartupCallbacks<string, TestFailure, void>, "runStartup">,
): BridgeStartupCoordinator<string, TestFailure, void> =>
  new BridgeStartupCoordinator({
    cancelWait: cancelFailure,
    blocksRestart: (failure) => failure.kind === "failed" && failure.blocked,
    retainBlockedAttempt: false,
    activeClose: () => undefined,
    afterClose: () => ({ kind: "retry" }),
    ...overrides,
  });

it("rejects pre-aborted callers without consulting close, memo, or runStartup", async () => {
  let activeCloseCalls = 0;
  let beforeCalls = 0;
  let runCalls = 0;
  const coordinator = createCoordinator({
    runStartup: () => {
      runCalls += 1;
      return Promise.resolve(ok("ready"));
    },
    beforeNewStartup: () => {
      beforeCalls += 1;
      return { kind: "memoized" };
    },
    activeClose: () => {
      activeCloseCalls += 1;
      return undefined;
    },
  });

  const controller = new AbortController();
  const reason = { caller: "already-aborted" };
  controller.abort(reason);

  const result = await coordinator.start(controller.signal);

  expect(result).toEqual(err({ kind: "cancelled", reason }));
  expect(activeCloseCalls).toBe(0);
  expect(beforeCalls).toBe(0);
  expect(runCalls).toBe(0);
  expect(coordinator.hasStartupAttempt).toBe(false);
  expect(coordinator.startupPending).toBe(false);
  expect(coordinator.startupSucceeded).toBe(false);
});

it("maps a late handshake after final-waiter cancellation to cancelWait while keeping startupSucceeded", async () => {
  const lateHandshake = deferred<Result<string, TestFailure>>();
  const lateAborted = deferred<void>();
  const coordinator = createCoordinator({
    runStartup: (signal) => {
      signal.addEventListener("abort", () => lateAborted.resolve(), {
        once: true,
      });
      return lateHandshake.promise;
    },
  });

  const controller = new AbortController();
  const wait = coordinator.start(controller.signal);
  controller.abort("late-cancel");
  await lateAborted.promise;
  lateHandshake.resolve(ok("ready-late"));

  await expect(wait).resolves.toEqual(
    err({ kind: "cancelled", reason: "late-cancel" }),
  );
  expect(coordinator.startupSucceeded).toBe(true);
});

it("clears the abandoned startup slot before a retry waiter wakes up so retry launches immediately without re-entering", async () => {
  const attempts = [
    deferred<Result<string, TestFailure>>(),
    deferred<Result<string, TestFailure>>(),
  ];
  const firstAborted = deferred<void>();
  let launches = 0;
  const blocksRestartCalls: TestFailure[] = [];
  const observations: {
    readonly failure: TestFailure;
    readonly observation: StartupFailureObservation;
  }[] = [];

  const coordinator = createCoordinator({
    runStartup: (signal) => {
      const index = launches;
      const deferredAttempt = attempts[index];
      launches += 1;
      if (deferredAttempt === undefined)
        throw new Error("unexpected extra launch");
      if (index === 0)
        signal.addEventListener("abort", () => firstAborted.resolve(), {
          once: true,
        });
      return deferredAttempt.promise;
    },
    blocksRestart: (failure) => {
      blocksRestartCalls.push(failure);
      return failure.kind === "failed" && failure.blocked;
    },
    onStartupFailure: (failure, observation) => {
      observations.push({ failure, observation });
    },
    // Entries: first caller, retry waiter, and exactly one retry re-entry.
    activeClose: boundedStartEntries(3),
  });

  const firstController = new AbortController();
  const firstWait = coordinator.start(firstController.signal);
  firstController.abort("first-aborted");
  await firstAborted.promise;

  // Second caller arrives while attempt #1 is aborted and finishing cleanup.
  const retryWait = coordinator.start();
  expect(launches).toBe(1);

  const cleanFailure: TestFailure = { kind: "failed", blocked: false };
  attempts[0]?.resolve(err(cleanFailure));

  await expect(firstWait).resolves.toEqual(err(cleanFailure));

  // Bookkeeping must have cleared the slot BEFORE retryWait woke up, so
  // retryWait enters runStartup directly without re-entering retry wait.
  expect(launches).toBe(2);
  expect(blocksRestartCalls).toEqual([cleanFailure, cleanFailure]);
  expect(observations).toEqual([
    { failure: cleanFailure, observation: { isCurrent: true, cleared: true } },
  ]);

  attempts[1]?.resolve(ok("second-attempt"));
  await expect(retryWait).resolves.toEqual(ok("second-attempt"));
  expect(coordinator.startupSucceeded).toBe(true);
});

it("supports retaining or clearing restart-blocking failures according to retainBlockedAttempt", async () => {
  for (const retainBlockedAttempt of [true, false]) {
    const attempt = deferred<Result<string, TestFailure>>();
    const firstAborted = deferred<void>();
    let launches = 0;
    const observations: StartupFailureObservation[] = [];

    const coordinator = createCoordinator({
      runStartup: (signal) => {
        launches += 1;
        signal.addEventListener("abort", () => firstAborted.resolve(), {
          once: true,
        });
        return attempt.promise;
      },
      retainBlockedAttempt,
      onStartupFailure: (_failure, observation) => {
        observations.push(observation);
      },
      // Entries: first caller, retry waiter, and the final retained check.
      activeClose: boundedStartEntries(3),
    });

    const firstController = new AbortController();
    const firstWait = coordinator.start(firstController.signal);
    firstController.abort("abort-first");
    await firstAborted.promise;
    const retryWait = coordinator.start();

    const blockedFailure: TestFailure = { kind: "failed", blocked: true };
    attempt.resolve(err(blockedFailure));

    await expect(firstWait).resolves.toEqual(err(blockedFailure));
    await expect(retryWait).resolves.toEqual(err(blockedFailure));
    expect(launches).toBe(1);
    expect(observations).toEqual([
      { isCurrent: true, cleared: !retainBlockedAttempt },
    ]);
    expect(coordinator.hasStartupAttempt).toBe(retainBlockedAttempt);

    if (retainBlockedAttempt) {
      await expect(coordinator.start()).resolves.toEqual(err(blockedFailure));
      expect(launches).toBe(1);
    }
  }
});

it("evaluates beforeNewStartup only when idle and skips it while an attempt is active", async () => {
  let memoized: TestFailure | undefined = { kind: "memoized" };
  let launches = 0;
  const startup = deferred<Result<string, TestFailure>>();

  const coordinator = createCoordinator({
    runStartup: () => {
      launches += 1;
      return startup.promise;
    },
    beforeNewStartup: () => memoized,
    retainBlockedAttempt: true,
  });

  await expect(coordinator.start()).resolves.toEqual(err({ kind: "memoized" }));
  expect(launches).toBe(0);
  expect(coordinator.hasStartupAttempt).toBe(false);

  memoized = undefined;
  const active = coordinator.start();
  expect(launches).toBe(1);

  // Once an attempt is active, concurrent callers join it instead of short-circuiting.
  memoized = { kind: "memoized" };
  const joined = coordinator.start();
  startup.resolve(ok("live"));
  await expect(Promise.all([active, joined])).resolves.toEqual([
    ok("live"),
    ok("live"),
  ]);
  expect(launches).toBe(1);
});

it("maps a rejected activeClose through onCloseRejected and propagates it raw when omitted", async () => {
  const closeCause = new Error("close boom");

  const mappedReject = deferred<void>();
  let mappedClose: Promise<void> | undefined = mappedReject.promise;
  const mappedCoordinator = createCoordinator({
    runStartup: () => Promise.resolve(ok("unused")),
    retainBlockedAttempt: true,
    activeClose: () => mappedClose,
    onCloseRejected: (cause) => ({ kind: "close-failed", cause }),
  });
  const mappedWait = mappedCoordinator.start();
  mappedClose = undefined;
  mappedReject.reject(closeCause);
  await expect(mappedWait).resolves.toEqual(
    err({ kind: "close-failed", cause: closeCause }),
  );

  const rawReject = deferred<void>();
  let rawClose: Promise<void> | undefined = rawReject.promise;
  const rawCoordinator = createCoordinator({
    runStartup: () => Promise.resolve(ok("unused")),
    activeClose: () => rawClose,
  });
  const rawWait = rawCoordinator.start();
  rawClose = undefined;
  rawReject.reject(closeCause);
  await expect(rawWait).rejects.toBe(closeCause);
});

it("signals active startup on abortForClose, settles cleanly, and guards release against clobbering a newer attempt", async () => {
  const attempts = [
    deferred<Result<string, TestFailure>>(),
    deferred<Result<string, TestFailure>>(),
  ];
  const signals: AbortSignal[] = [];
  let launches = 0;

  const coordinator = createCoordinator({
    runStartup: (signal) => {
      signals.push(signal);
      const next = attempts[launches];
      launches += 1;
      if (next === undefined) throw new Error("unexpected extra launch");
      return next.promise;
    },
  });

  // Idle abortForClose settles immediately and does not clobber a later attempt.
  const idleHandoff = coordinator.abortForClose();
  await expect(idleHandoff.settle()).resolves.toBeUndefined();

  const firstStart = coordinator.start();
  const firstHandoff = coordinator.abortForClose();
  expect(signals[0]?.aborted).toBe(true);
  expect(signals[0]?.reason).toBe(OwnerCancellation.startupOwnerClosed);

  idleHandoff.release();
  expect(coordinator.hasStartupAttempt).toBe(true);

  // Attempt #1 fails cleanly so bookkeeping clears the slot.
  attempts[0]?.resolve(err({ kind: "failed", blocked: false }));
  await expect(firstHandoff.settle()).resolves.toBeUndefined();
  await expect(firstStart).resolves.toEqual(
    err({ kind: "failed", blocked: false }),
  );
  expect(coordinator.hasStartupAttempt).toBe(false);

  // Attempt #2 starts while firstHandoff.release() has not yet run.
  const secondStart = coordinator.start();
  expect(launches).toBe(2);
  expect(coordinator.hasStartupAttempt).toBe(true);
  expect(coordinator.startupPending).toBe(true);

  // Stale handoff release MUST NOT clear attempt #2's slot.
  firstHandoff.release();
  expect(coordinator.hasStartupAttempt).toBe(true);
  expect(coordinator.startupPending).toBe(true);

  // A concurrent caller must still join attempt #2 rather than launching #3.
  const joinedSecond = coordinator.start();
  expect(launches).toBe(2);

  attempts[1]?.resolve(ok("second-ready"));
  await expect(Promise.all([secondStart, joinedSecond])).resolves.toEqual([
    ok("second-ready"),
    ok("second-ready"),
  ]);

  // Matching handoff release clears attempt #2 cleanly.
  const secondHandoff = coordinator.abortForClose();
  secondHandoff.release();
  expect(coordinator.hasStartupAttempt).toBe(false);
  expect(coordinator.startupSucceeded).toBe(false);
});

it("swallows unexpected startup rejection in abortForClose.settle and protects a newer attempt from stale bookkeeping", async () => {
  const attempts = [
    deferred<Result<string, TestFailure>>(),
    deferred<Result<string, TestFailure>>(),
  ];
  let launches = 0;
  const rejections: unknown[] = [];
  const failureObservations: StartupFailureObservation[] = [];

  const coordinator = createCoordinator({
    runStartup: () => {
      const next = attempts[launches];
      launches += 1;
      if (next === undefined) throw new Error("unexpected extra launch");
      return next.promise;
    },
    onStartupFailure: (_failure, observation) => {
      failureObservations.push(observation);
    },
    onStartupRejection: (cause) => {
      rejections.push(cause);
    },
  });

  // Start attempt #1, release its slot early via close handoff, then start #2.
  const firstStart = coordinator.start();
  const firstHandoff = coordinator.abortForClose();
  firstHandoff.release();
  expect(coordinator.hasStartupAttempt).toBe(false);

  const secondStart = coordinator.start();
  expect(launches).toBe(2);
  expect(coordinator.startupPending).toBe(true);

  // Stale attempt #1 rejects unexpectedly: settle() swallows it, observer runs,
  // and attempt #2 remains the active slot untouched.
  const unexpected = new TypeError("startup exploded");
  attempts[0]?.reject(unexpected);
  await expect(firstHandoff.settle()).resolves.toBeUndefined();
  await expect(firstStart).rejects.toBe(unexpected);

  expect(rejections).toEqual([unexpected]);
  expect(coordinator.hasStartupAttempt).toBe(true);
  expect(coordinator.startupPending).toBe(true);

  const joinedSecond = coordinator.start();
  expect(launches).toBe(2);

  attempts[1]?.resolve(ok("attempt-2-ok"));
  await expect(Promise.all([secondStart, joinedSecond])).resolves.toEqual([
    ok("attempt-2-ok"),
    ok("attempt-2-ok"),
  ]);

  // Also verify stale non-current err(failure) reports isCurrent=false, cleared=false.
  const thirdDeferred = deferred<Result<string, TestFailure>>();
  const fourthDeferred = deferred<Result<string, TestFailure>>();
  const staleAttempts = [thirdDeferred, fourthDeferred];
  let staleLaunches = 0;
  const staleCoordinator = createCoordinator({
    runStartup: () => {
      const next = staleAttempts[staleLaunches];
      staleLaunches += 1;
      if (next === undefined) throw new Error("unexpected launch");
      return next.promise;
    },
    blocksRestart: () => false,
    onStartupFailure: (_failure, observation) => {
      failureObservations.push(observation);
    },
  });

  const staleFirst = staleCoordinator.start();
  const staleHandoff = staleCoordinator.abortForClose();
  staleHandoff.release();
  const staleSecond = staleCoordinator.start();

  thirdDeferred.resolve(err({ kind: "failed", blocked: false }));
  await expect(staleFirst).resolves.toEqual(
    err({ kind: "failed", blocked: false }),
  );
  expect(failureObservations).toEqual([{ isCurrent: false, cleared: false }]);
  expect(staleCoordinator.hasStartupAttempt).toBe(true);

  fourthDeferred.resolve(ok("fourth-ok"));
  await expect(staleSecond).resolves.toEqual(ok("fourth-ok"));
});
