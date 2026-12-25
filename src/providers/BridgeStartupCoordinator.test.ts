import { expect, it, vi } from "vitest";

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
    afterClose: () => ({ kind: "retry" }),
    ...overrides,
  });

it("rejects pre-aborted callers without consulting close, memo, or runStartup", async () => {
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
  });
  const activeClose = vi.spyOn(coordinator, "activeClose", "get");

  const controller = new AbortController();
  const reason = { caller: "already-aborted" };
  controller.abort(reason);

  const result = await coordinator.start(controller.signal);

  expect(result).toEqual(err({ kind: "cancelled", reason }));
  expect(activeClose).not.toHaveBeenCalled();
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
  });
  vi.spyOn(coordinator, "activeClose", "get").mockImplementation(
    boundedStartEntries(3),
  );

  const firstController = new AbortController();
  const firstWait = coordinator.start(firstController.signal);
  firstController.abort("first-aborted");
  await firstAborted.promise;

  const retryWait = coordinator.start();
  expect(launches).toBe(1);

  const cleanFailure: TestFailure = { kind: "failed", blocked: false };
  attempts[0]?.resolve(err(cleanFailure));

  await expect(firstWait).resolves.toEqual(err(cleanFailure));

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
    });
    vi.spyOn(coordinator, "activeClose", "get").mockImplementation(
      boundedStartEntries(3),
    );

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

  memoized = { kind: "memoized" };
  const joined = coordinator.start();
  startup.resolve(ok("live"));
  await expect(Promise.all([active, joined])).resolves.toEqual([
    ok("live"),
    ok("live"),
  ]);
  expect(launches).toBe(1);
});

it("maps a rejected close through onCloseRejected and propagates it raw when omitted", async () => {
  const cause = new Error("close failed");
  const mapped = createCoordinator({
    runStartup: () => Promise.resolve(ok("unused")),
    onCloseRejected: (error) => ({ kind: "close-failed", cause: error }),
  });
  const raw = createCoordinator({
    runStartup: () => Promise.resolve(ok("unused")),
  });
  const reject = () => Promise.reject(cause);
  const mappedClose = mapped.close(reject);
  const rawClose = raw.close(reject);
  await Promise.all([
    expect(mapped.start()).resolves.toEqual(
      err({ kind: "close-failed", cause }),
    ),
    expect(raw.start()).rejects.toBe(cause),
    expect(mappedClose).rejects.toBe(cause),
    expect(rawClose).rejects.toBe(cause),
  ]);
  expect(mapped.activeClose).toBeUndefined();
  expect(raw.activeClose).toBeUndefined();
});

it("shares one close through startup settlement and cleanup while a waiting caller cancels", async () => {
  const startup = deferred<Result<string, TestFailure>>();
  const cleaning = deferred<void>();
  const stopped = deferred<void>();
  const signals: AbortSignal[] = [];
  const coordinator = createCoordinator({
    runStartup: (signal) => {
      signals.push(signal);
      return signals.length === 1
        ? startup.promise
        : Promise.resolve(ok("new"));
    },
  });
  const first = coordinator.start();
  const run = vi.fn(() => {
    cleaning.resolve();
    return stopped.promise;
  });
  const close = coordinator.close(run);
  expect(coordinator.close(run)).toBe(close);
  expect(signals[0]?.reason).toBe(OwnerCancellation.startupOwnerClosed);
  expect(coordinator.startupPending).toBe(true);
  expect(run).not.toHaveBeenCalled();
  const failure: TestFailure = { kind: "failed", blocked: false };
  startup.resolve(err(failure));
  await cleaning.promise;
  await expect(first).resolves.toEqual(err(failure));
  const caller = new AbortController();
  const cancelled = coordinator.start(caller.signal);
  const retry = coordinator.start();
  const joined = coordinator.start();
  caller.abort("caller stopped");
  await expect(cancelled).resolves.toEqual(
    err({ kind: "cancelled", reason: "caller stopped" }),
  );
  expect(coordinator.activeClose).toBe(close);
  expect(signals).toHaveLength(1);
  stopped.resolve();
  await close;
  expect(run).toHaveBeenCalledTimes(1);
  await expect(Promise.all([retry, joined])).resolves.toEqual([
    ok("new"),
    ok("new"),
  ]);
  expect(signals).toHaveLength(2);
  expect(coordinator.startupSucceeded).toBe(true);
  await coordinator.close(() => Promise.resolve());
  expect(coordinator.hasStartupAttempt).toBe(false);
});

it("runs cleanup after startup rejects and waits for it before relaunching", async () => {
  const startup = deferred<Result<string, TestFailure>>();
  const failure = new TypeError("startup exploded");
  const rejections: unknown[] = [];
  const cleanup = vi.fn(() => Promise.resolve());
  let launches = 0;
  const coordinator = createCoordinator({
    runStartup: () =>
      ++launches === 1 ? startup.promise : Promise.resolve(ok("new")),
    onStartupRejection: (cause) => rejections.push(cause),
  });
  const first = coordinator.start();
  const close = coordinator.close(cleanup);
  const next = coordinator.start();
  expect(launches).toBe(1);
  expect(cleanup).not.toHaveBeenCalled();
  startup.reject(failure);
  await expect(first).rejects.toBe(failure);
  await expect(close).resolves.toBeUndefined();
  await expect(next).resolves.toEqual(ok("new"));
  expect(rejections).toEqual([failure]);
  expect(cleanup).toHaveBeenCalledTimes(1);
  expect(coordinator.startupSucceeded).toBe(true);
  expect(launches).toBe(2);
});

it.each(["fulfilled", "rejected"] as const)(
  "keeps a forced close current after the interrupted close %s",
  async (outcome) => {
    const entered = deferred<void>();
    const normal = deferred<void>();
    const forced = deferred<void>();
    const interrupted = new Error("interrupted");
    const escalate = vi.fn(() => {
      if (outcome === "rejected") normal.reject(interrupted);
      else normal.resolve();
    });
    const force = vi.fn(() => forced.promise);
    const coordinator = createCoordinator({
      runStartup: () => Promise.resolve(ok("ready")),
    });
    await coordinator.start();
    const close = coordinator.close(
      () => {
        entered.resolve();
        return normal.promise;
      },
      { escalate, releaseStartup: () => false },
    );
    await entered.promise;
    const stop = coordinator.close(force, "force");
    expect(coordinator.close(force, "force")).toBe(stop);
    expect(coordinator.close(force)).toBe(stop);
    expect(escalate).toHaveBeenCalledTimes(1);
    expect(force).not.toHaveBeenCalled();
    if (outcome === "rejected") await expect(close).rejects.toBe(interrupted);
    else await expect(close).resolves.toBeUndefined();
    expect(coordinator.activeClose).toBe(stop);
    expect(coordinator.startupSucceeded).toBe(true);
    forced.resolve();
    await stop;
    expect(force).toHaveBeenCalledTimes(1);
    expect(coordinator.activeClose).toBeUndefined();
    expect(coordinator.hasStartupAttempt).toBe(false);
  },
);
