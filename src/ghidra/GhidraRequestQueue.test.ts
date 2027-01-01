import { createDeferred } from "../../tests/fixtures/deferred.js";
import { ghidraCancelGraceFacts } from "../config/ghidraCancelGrace.js";
import { describe, expect, it, vi } from "vitest";

import type { JsonValue } from "../domain/jsonValue.js";
import { err, ok, type Result } from "../domain/result.js";
import type { GhidraRequestOptions } from "./GhidraClientTypes.js";
import { ProviderCleanupError } from "../domain/providerCleanupError.js";
import { GhidraRequestQueue } from "./GhidraRequestQueue.js";
import { releaseOwnedCleanup } from "../../tests/support/cleanupRelease.js";
import { phaseGate } from "../../tests/support/lifecycleHarness.js";
import {
  bindGhidraSessionFailure,
  GhidraSessionError,
} from "./GhidraSessionError.js";

const failure = bindGhidraSessionFailure(() => ({
  target_path: "/tmp/queue-fixture",
}));

describe("Ghidra request queue failure settlement", () => {
  it.each([new TypeError("Decoder rejected"), "decoder rejected", null])(
    "preserves a rejected executor cause (%j) and drains the next request",
    async (cause) => {
      const executed: string[] = [];
      const queue = new GhidraRequestQueue(
        async (method) => {
          executed.push(method);
          if (method === "first") throw cause;
          return ok({ method });
        },
        failure,
        () => Promise.resolve(ok(null)),
      );
      const first = queue.run("first", {}, {});
      const second = queue.run("second", {}, {});
      const result = await first;
      expect(result).toMatchObject({
        ok: false,
        error: {
          kind: "protocol",
          message: "Ghidra serial request execution rejected unexpectedly",
          diagnostics: { target_path: "/tmp/queue-fixture" },
        },
      });
      if (result.ok) throw new Error("Expected queue failure");
      expect(result.error.cause).toBe(cause);
      expect(result.error.diagnostics).toHaveProperty("failure_cause");
      await expect(second).resolves.toEqual(ok({ method: "second" }));
      expect(executed).toEqual(["first", "second"]);
    },
  );

  it("does not replace an executor's typed failure", async () => {
    const original = failure("timeout", "Request deadline elapsed");
    const queue = new GhidraRequestQueue(
      () => Promise.resolve(err(original)),
      failure,
      () => Promise.resolve(ok(null)),
    );
    const result = await queue.run("first", {}, {});
    expect(result).toEqual(err(original));
    if (!result.ok) expect(result.error).toBe(original);
  });
});

describe("Ghidra request queue cancellation", () => {
  it("preserves cancellation cleanup failures and rejects queued work", async () => {
    const controller = new AbortController();
    const cause = new Error("Runtime removal failed");
    const cleanupFailure = new ProviderCleanupError(
      "ghidra",
      ["/tmp/runtime"],
      { reason: cause.message },
      { cause },
    );
    const completed = createDeferred<void>();
    const queue = new GhidraRequestQueue(
      async () => {
        await completed.promise;
        return err(
          failure("cancelled", "Request cancelled", undefined, {
            cancellation: { reason: null },
          }),
        );
      },
      failure,
      () => Promise.resolve(err(cleanupFailure)),
    );
    const active = queue.run("active", {}, { signal: controller.signal });
    const queued = queue.run("queued", {}, {});
    controller.abort();
    completed.resolve();
    const result = await active;
    expect(result).toMatchObject({
      ok: false,
      error: {
        kind: "cancelled",
        message: "Request cancelled",
      },
    });
    if (result.ok) throw new Error("Expected cancellation");
    expect(result.error.cleanupFailure).toBe(cleanupFailure);
    expect(result.error.cancellation).toEqual({ reason: null });
    await expect(queued).resolves.toMatchObject({
      ok: false,
      error: { kind: "process" },
    });
  });

  it.each([
    {
      cause: new Error("Unexpected cleanup rejection"),
      diagnostic: { message: "Unexpected cleanup rejection" },
    },
    { cause: undefined, diagnostic: { type: "undefined" } },
  ])(
    "keeps cancellation primary when cleanup rejects with $diagnostic",
    async ({ cause, diagnostic }) => {
      const controller = new AbortController();
      const cancellationCause = new Error("Caller cancelled");
      const original = failure(
        "cancelled",
        "Request cancelled",
        cancellationCause,
        { cancellation: { reason: cancellationCause } },
      );
      const completed = createDeferred<void>();
      const queue = new GhidraRequestQueue(
        async () => {
          await completed.promise;
          return err(original);
        },
        failure,
        async () => {
          throw cause;
        },
      );
      const active = queue.run("active", {}, { signal: controller.signal });
      controller.abort();
      completed.resolve();

      const result = await active;
      expect(result).toMatchObject({
        ok: false,
        error: {
          kind: "cancelled",
          message: "Request cancelled",
          diagnostics: {
            unexpected_cleanup_rejection: diagnostic,
          },
        },
      });
      if (result.ok) throw new Error("Expected cancellation");
      expect(result.error.cause).toBe(cancellationCause);
      expect(result.error.cancellation?.reason).toBe(cancellationCause);
      expect(result.error.cleanupFailure).toMatchObject({
        cleanupIncomplete: true,
        cause,
      });
    },
  );
});

type ExecutionResult = Result<null, GhidraSessionError>;
type CleanupResult = Result<null, ProviderCleanupError>;
const nextTurn = () => new Promise<void>((resolve) => setImmediate(resolve));

it.each(["success", "cancellation"] as const)(
  "joins a completed %s response with active cancellation cleanup",
  async (response) => {
    const execution = phaseGate<void, ExecutionResult>();
    const cleanup = phaseGate<void, CleanupResult>();
    const stop = vi.fn(() => cleanup.hold());
    const controller = new AbortController();
    const original = failure("cancelled", "Request cancelled");
    const queue = new GhidraRequestQueue(() => execution.hold(), failure, stop);
    let settled = false;
    const pending = queue
      .run("active", {}, { signal: controller.signal })
      .then((result) => {
        settled = true;
        return result;
      });
    const completed = response === "success" ? ok(null) : err(original);
    try {
      execution.release(completed);
      controller.abort(null);
      await cleanup.reached(pending, "active cancellation cleanup");
      await nextTurn();
      expect(settled).toBe(false);
      cleanup.release(ok(null));
      const result = await pending;
      if (result.ok) throw new Error("Expected active cancellation");
      if (response === "cancellation") expect(result.error).toBe(original);
      else
        expect(result.error).toMatchObject({
          kind: "cancelled",
          cancellation: { reason: null },
        });
      expect(stop).toHaveBeenCalledOnce();
    } finally {
      execution.release(completed);
      cleanup.release(ok(null));
      await pending;
    }
  },
);

it.each([false, true])(
  "records the session close on a late remote failure (cleanup failed: %s)",
  async (cleanupFailed) => {
    const execution = phaseGate<void, ExecutionResult>();
    const original = GhidraSessionError.create(
      "remote",
      "decompile limit reached",
      { remote_code: "decompile_timed_out" },
      { remoteCode: "decompile_timed_out" },
    );
    const controller = new AbortController();
    const reason = new Error("client deadline");
    const cleanupFailure = new ProviderCleanupError(
      "ghidra",
      ["owned session"],
      {
        reason: "Fixture cleanup needs retry",
      },
    );
    const queue = new GhidraRequestQueue(
      () => execution.hold(),
      failure,
      () => Promise.resolve(cleanupFailed ? err(cleanupFailure) : ok(null)),
    );
    const pending = queue.run("active", {}, { signal: controller.signal });
    controller.abort(reason);
    execution.release(err(original));
    const result = await pending;
    if (result.ok) throw new Error("Expected the remote failure");
    expect(result.error).toMatchObject({
      kind: "remote",
      remoteCode: "decompile_timed_out",
      message: "decompile limit reached",
      concurrentCancellation: { reason },
      diagnostics: {
        remote_code: "decompile_timed_out",
        session_closed_by_cancellation: true,
      },
    });
    expect(result.error.cleanupFailure).toBe(
      cleanupFailed ? cleanupFailure : undefined,
    );
    expect(result.error.cancellation).toBeUndefined();
    expect(original.concurrentCancellation).toBeUndefined();
  },
);

it("awaits active cancellation cleanup when execution rejects", async () => {
  const execution = phaseGate<void, ExecutionResult>();
  const cleanup = phaseGate<void, CleanupResult>();
  const cause = new Error("executor rejected");
  const cleanupFailure = new ProviderCleanupError(
    "ghidra",
    ["owned-runtime"],
    {},
  );
  const controller = new AbortController();
  const queue = new GhidraRequestQueue(
    (_method, _parameters, options) => {
      options.onAdmitted?.(91, 0);
      return execution.hold();
    },
    failure,
    () => cleanup.hold(),
  );
  let settled = false;
  const pending = queue
    .run("active", {}, { signal: controller.signal })
    .then((result) => {
      settled = true;
      return result;
    });
  expect(queue.activity()).toMatchObject({
    requestId: 91,
    operation: "active",
    callerState: "waiting",
  });
  controller.abort(null);
  execution.reject(cause);
  await nextTurn();
  expect(settled).toBe(false);
  expect(queue.activity()).toMatchObject({
    requestId: 91,
    callerState: "cancelled",
    queuedRequests: 0,
  });
  cleanup.release(err(cleanupFailure));
  const result = await pending;
  expect(queue.activity()).toBeNull();
  if (result.ok) throw new Error("Expected execution failure");
  expect(result.error).toMatchObject({ kind: "protocol", cause });
  expect(result.error.cleanupFailure).toBe(cleanupFailure);
});

it("holds reopened work behind the cancelled request until cleanup settles", async () => {
  const execution = phaseGate<void, ExecutionResult>();
  const cleanup = phaseGate<void, CleanupResult>();
  const called: string[] = [];

  const queue = new GhidraRequestQueue(
    (method, _parameters, options) => {
      called.push(method);
      options.onAdmitted?.(called.length, 2);
      return method === "active" ? execution.hold() : Promise.resolve(ok(null));
    },
    failure,
    () => cleanup.hold(),
  );
  const controller = new AbortController();
  const active = queue.run("active", {}, { signal: controller.signal });
  const stale = queue.run("old", {}, {});
  controller.abort();
  execution.release(ok(null));
  await cleanup.reached(active, "cancellation cleanup");
  await expect(stale).resolves.toMatchObject({
    ok: false,
    error: { kind: "process" },
  });
  queue.reopen();
  const admissions: ReturnType<GhidraRequestQueue["activity"]>[] = [];
  const readAheadCounts: number[] = [];
  const onAdmitted = (_requestId: number, readAhead: number) => {
    admissions.push(queue.activity());
    readAheadCounts.push(readAhead);
  };
  const first = queue.run("first", {}, { onAdmitted });
  const second = queue.run("second", {}, { onAdmitted });
  expect(called).toEqual(["active"]);
  expect(queue.activity()).toMatchObject({
    operation: "active",
    callerState: "cancelled",
    queuedRequests: 2,
  });
  cleanup.release(ok(null));
  await expect(active).resolves.toMatchObject({
    ok: false,
    error: { kind: "cancelled" },
  });
  await expect(Promise.all([first, second])).resolves.toEqual([
    ok(null),
    ok(null),
  ]);
  expect(called).toEqual(["active", "first", "second"]);
  expect(readAheadCounts).toEqual([2, 2]);
  expect(admissions).toMatchObject([
    {
      requestId: 2,
      operation: "first",
      callerState: "waiting",
      queuedRequests: 1,
    },
    {
      requestId: 3,
      operation: "second",
      callerState: "waiting",
      queuedRequests: 0,
    },
  ]);
  expect(queue.activity()).toBeNull();
});

it("normalizes a synchronous executor rejection and drains the next request", async () => {
  const cause = new Error("synchronous execution rejected");
  const queue = new GhidraRequestQueue(
    (method) => {
      if (method === "first") throw cause;
      return Promise.resolve(ok(null));
    },
    failure,
    () => Promise.resolve(ok(null)),
  );
  const result: unknown = await queue
    .run("first", {}, {})
    .catch((failure: unknown) => failure);
  expect(result).toMatchObject({
    ok: false,
    error: { kind: "protocol", cause },
  });
  await expect(queue.run("second", {}, {})).resolves.toEqual(ok(null));
});

it.each(["return", "throw"] as const)(
  "captures cleanup rejection before execution can %s",
  async (stage) => {
    const execution = phaseGate<void, ExecutionResult>();
    const cleanup = phaseGate<void, CleanupResult>();
    const cause = new Error("early cleanup rejection");
    const original = failure("remote", "Observed operation failure");
    const controller = new AbortController();
    const queue = new GhidraRequestQueue(
      () => execution.hold(),
      failure,
      () => cleanup.hold(),
    );
    let settled = false;
    const pending = queue
      .run("active", {}, { signal: controller.signal })
      .then((result) => {
        settled = true;
        return result;
      });
    controller.abort(null);
    cleanup.reject(cause);
    await nextTurn();
    expect(settled).toBe(false);
    if (stage === "return") execution.release(err(original));
    else execution.reject(original);
    const result = await pending;
    if (result.ok) throw new Error("Expected operation and cleanup failure");
    expect(result.error.kind).toBe("remote");
    expect(result.error.cleanupFailure).toMatchObject({
      cleanupIncomplete: true,
      cause,
    });
  },
);

it("retains cleanup uncertainty when the cancellation cleanup callback throws synchronously", async () => {
  const execution = phaseGate<void, ExecutionResult>();
  const cause = new Error("synchronous cleanup rejection");
  const controller = new AbortController();
  const queue = new GhidraRequestQueue(
    () => execution.hold(),
    failure,
    () => {
      throw cause;
    },
  );
  const pending = queue.run("active", {}, { signal: controller.signal });
  controller.abort(null);
  execution.release(ok(null));
  const result = await pending;
  if (result.ok) throw new Error("Expected unconfirmed cancellation cleanup");
  expect(result.error).toMatchObject({
    kind: "cancelled",
    cancellation: { reason: null },
    cleanupFailure: { cleanupIncomplete: true, cause },
  });
});

it.each([
  { order: "execution-first", execution: "returned" },
  { order: "cancellation-first", execution: "returned" },
  { order: "execution-first", execution: "rejected" },
  { order: "cancellation-first", execution: "rejected" },
])(
  "tracks both cleanup owners through $execution execution and $order retry",
  async ({ order, execution }) => {
    const executionCleanup = new ProviderCleanupError(
      "ghidra",
      ["execution-owner"],
      {},
    );
    const cancellationCleanup = new ProviderCleanupError(
      "ghidra",
      ["cancellation-owner"],
      {},
    );
    const primary = GhidraSessionError.create(
      "remote",
      "Operation failed",
      {},
      { cleanupFailure: executionCleanup },
    );
    const controller = new AbortController();
    const queue = new GhidraRequestQueue(
      () =>
        execution === "returned"
          ? Promise.resolve(err(primary))
          : Promise.reject(primary),
      failure,
      () => Promise.resolve(err(cancellationCleanup)),
    );
    const pending = queue.run("active", {}, { signal: controller.signal });
    controller.abort(null);
    const result = await pending;
    if (result.ok || result.error.cleanupFailure === undefined)
      throw new Error("Expected both cleanup owners");
    const aggregate = result.error.cleanupFailure;
    expect(aggregate.cleanupIncomplete).toBe(true);
    const [first, second] =
      order === "execution-first"
        ? [executionCleanup, cancellationCleanup]
        : [cancellationCleanup, executionCleanup];
    releaseOwnedCleanup(first);
    expect(aggregate.cleanupIncomplete).toBe(true);
    releaseOwnedCleanup(second);
    expect(aggregate.cleanupIncomplete).toBe(false);
  },
);

it("does not admit a read-ahead request removed while it is queued", async () => {
  const execution = phaseGate<void, Result<JsonValue, GhidraSessionError>>();
  const admitted: string[] = [];
  const queue = new GhidraRequestQueue(
    () => execution.hold(),
    failure,
    () => Promise.resolve(ok(null)),
  );
  const active = queue.run("active", {}, {});
  const queued = new AbortController();
  const waiting = queue.run(
    "read-ahead",
    {},
    {
      signal: queued.signal,
      onAdmitted: () => {
        admitted.push("read-ahead");
      },
    },
  );
  expect(admitted).toEqual([]);
  queued.abort();
  const removed = await waiting;
  expect(admitted).toEqual([]);
  expect(removed).toMatchObject({
    ok: false,
    error: { kind: "cancelled" },
  });
  execution.release(ok(null));
  await active;
});

describe("Ghidra request queue interruptible cancellation", () => {
  const cancelledReply = (): GhidraSessionError =>
    GhidraSessionError.create(
      "remote",
      "Ghidra decompilation was cancelled",
      {},
      { remoteCode: "decompile_cancelled" },
    );
  const interruptibleQueue = (
    graceMs: number,
    source: "default" | "setting" = "setting",
  ) => {
    const execution = phaseGate<void, Result<JsonValue, GhidraSessionError>>();
    const cleanup = phaseGate<void, CleanupResult>();
    const executed: { method: string; options: GhidraRequestOptions }[] = [];
    const stop = vi.fn(() => cleanup.hold());
    const queue = new GhidraRequestQueue(
      (method, _parameters, options) => {
        executed.push({ method, options });
        return executed.length === 1
          ? execution.hold()
          : Promise.resolve(ok({ method }));
      },
      failure,
      stop,
      {
        interruptible: (method) => method === "decompile",
        grace: { graceMs, source },
      },
    );
    return { queue, execution, cleanup, executed, stop };
  };

  it.each(["cancelled", "success"] as const)(
    "keeps completed observations when a %s reply acknowledges cancellation",
    async (reply) => {
      const { queue, execution, stop } = interruptibleQueue(60_000);
      const controller = new AbortController();
      const reason = new Error("caller stopped after observations");
      const observation = {
        references: [{ address: "0x401000", matched: "flags" }],
      };
      const active = queue.run("decompile", {}, { signal: controller.signal });
      const queued = queue.run("queued", {}, {});
      controller.abort(reason);
      execution.release(
        reply === "success"
          ? ok(observation)
          : err(cancelledReply().withPartialObservation(observation)),
      );
      const result = await active;
      if (result.ok) throw new Error("Expected cancellation");
      expect(result.error.kind).toBe("cancelled");
      expect(result.error.cancellation?.reason).toBe(reason);
      expect(result.error.partialObservation).toEqual(
        reply === "success"
          ? { operation: "decompile", result: observation }
          : observation,
      );
      await expect(queued).resolves.toEqual(ok({ method: "queued" }));
      expect(stop).not.toHaveBeenCalled();
    },
  );

  it.each([
    { reply: "cancelled", order: "cancel-first" },
    { reply: "success", order: "cancel-first" },
    { reply: "success", order: "reply-first" },
  ] as const)(
    "keeps the session and queued work when a $reply reply settles the interrupted request ($order)",
    async ({ reply, order }) => {
      const { queue, execution, executed, stop } = interruptibleQueue(60_000);
      const controller = new AbortController();
      const reason = new Error("caller stopped");
      const active = queue.run("decompile", {}, { signal: controller.signal });
      const queued = queue.run("queued", {}, {});
      const completed = reply === "success" ? ok(null) : err(cancelledReply());
      if (order === "reply-first") execution.release(completed);
      controller.abort(reason);
      expect(executed[0]?.options.interrupt?.aborted).toBe(true);
      expect(executed[0]?.options.signal?.aborted).toBe(false);
      execution.release(completed);

      const result = await active;
      if (result.ok) throw new Error("Expected the cancellation");
      expect(result.error).toMatchObject({
        kind: "cancelled",
        cancellation: { reason },
      });
      expect(result.error.cleanupFailure).toBeUndefined();
      expect(result.error.concurrentCancellation).toBeUndefined();
      await expect(queued).resolves.toEqual(ok({ method: "queued" }));
      await expect(queue.run("later", {}, {})).resolves.toEqual(
        ok({ method: "later" }),
      );
      expect(stop).not.toHaveBeenCalled();
    },
  );

  it("keeps an unrelated bridge failure primary without recording a session close", async () => {
    const { queue, execution, stop } = interruptibleQueue(60_000);
    const controller = new AbortController();
    const original = GhidraSessionError.create(
      "remote",
      "decompile limit reached",
      {},
      { remoteCode: "decompile_timed_out" },
    );
    const active = queue.run("decompile", {}, { signal: controller.signal });
    const queued = queue.run("queued", {}, {});
    controller.abort(null);
    execution.release(err(original));
    const result = await active;
    if (result.ok) throw new Error("Expected the remote failure");
    expect(result.error).toBe(original);
    await expect(queued).resolves.toEqual(ok({ method: "queued" }));
    expect(stop).not.toHaveBeenCalled();
  });

  it("closes the session when no reply settles within the grace period, then keeps it closed for a late reply", async () => {
    const { queue, execution, cleanup, executed, stop } = interruptibleQueue(5);
    const controller = new AbortController();
    const reason = new Error("caller stopped");
    let settled = false;
    const active = queue
      .run("decompile", {}, { signal: controller.signal })
      .then((result) => {
        settled = true;
        return result;
      });
    const queued = queue.run("queued", {}, {});
    controller.abort(reason);
    await cleanup.reached(active, "active cancellation cleanup");
    expect(executed[0]?.options.signal?.aborted).toBe(true);
    expect(executed[0]?.options.signal?.reason).toBe(reason);
    await expect(queued).resolves.toMatchObject({
      ok: false,
      error: {
        kind: "process",
        message:
          "Ghidra session closed after active request cancellation: Ghidra did not answer the cancelled request within the cancel grace (REA_GHIDRA_CANCEL_GRACE_MS is 5 ms (source launch environment; default 2000, floor 100, maximum 60000); set in the environment that starts REA)",
      },
    });
    execution.release(err(cancelledReply()));
    await nextTurn();
    expect(settled).toBe(false);
    cleanup.release(ok(null));
    const result = await active;
    if (result.ok) throw new Error("Expected the cancellation");
    expect(result.error).toMatchObject({
      kind: "remote",
      remoteCode: "decompile_cancelled",
      concurrentCancellation: { reason },
      diagnostics: { session_closed_by_cancellation: true },
    });
    expect(stop).toHaveBeenCalledOnce();
    expect(executed.map(({ method }) => method)).toEqual(["decompile"]);
  });

  it.each([
    { graceMs: 2_000, source: "default" },
    { graceMs: 150, source: "setting" },
    { graceMs: 45_000, source: "setting" },
  ] as const)(
    "defers the fallback for exactly the $graceMs ms grace ($source)",
    async ({ graceMs, source }) => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      try {
        const { queue, execution, cleanup, stop } = interruptibleQueue(
          graceMs,
          source,
        );
        const controller = new AbortController();
        const active = queue.run(
          "decompile",
          {},
          { signal: controller.signal },
        );
        const queued = queue.run("queued", {}, {});
        controller.abort(new Error("caller stopped"));
        await vi.advanceTimersByTimeAsync(graceMs - 1);
        expect(stop).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1);
        expect(stop).toHaveBeenCalledOnce();
        const refused = await queued;
        if (refused.ok) throw new Error("Expected the session close");
        expect(refused.error.message).toContain(
          ghidraCancelGraceFacts({ graceMs, source }),
        );
        execution.release(err(failure("cancelled", "abandoned")));
        cleanup.release(ok(null));
        await expect(active).resolves.toMatchObject({ ok: false });
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it("closes the session when the interrupted request fails without a bridge reply", async () => {
    const { queue, execution, cleanup, stop } = interruptibleQueue(60_000);
    const controller = new AbortController();
    const original = failure("process", "Ghidra bridge socket closed");
    const cleanupFailure = new ProviderCleanupError(
      "ghidra",
      ["owned-runtime"],
      {},
    );
    const active = queue.run("decompile", {}, { signal: controller.signal });
    const queued = queue.run("queued", {}, {});
    controller.abort(null);
    execution.release(err(original));
    await cleanup.reached(active, "active cancellation cleanup");
    cleanup.release(err(cleanupFailure));
    const result = await active;
    if (result.ok) throw new Error("Expected the process failure");
    expect(result.error).toMatchObject({ kind: "process" });
    expect(result.error.cleanupFailure).toBe(cleanupFailure);
    await expect(queued).resolves.toMatchObject({
      ok: false,
      error: { kind: "process" },
    });
    expect(stop).toHaveBeenCalledOnce();
  });

  it("interrupts active work and settles queued callers even when abort propagation stops", async () => {
    const { queue, execution, executed, stop } = interruptibleQueue(60_000);
    const controller = new AbortController();
    const { signal } = controller;
    signal.addEventListener(
      "abort",
      (event) => event.stopImmediatePropagation(),
      { once: true },
    );
    const active = queue.run("decompile", {}, { signal });
    let queuedSettled = false;
    const queued = queue.run("queued", {}, { signal }).then((result) => {
      queuedSettled = true;
      return result;
    });
    const next = queue.run("next", {}, {});
    controller.abort("caller stopped");
    await nextTurn();
    const beforeReply = {
      interrupt: executed[0]?.options.interrupt?.reason,
      abandoned: executed[0]?.options.signal?.aborted,
      queuedSettled,
      sent: executed.length,
    };
    execution.release(ok(null));
    await expect(active).resolves.toMatchObject({
      ok: false,
      error: { kind: "cancelled" },
    });
    await expect(queued).resolves.toMatchObject({
      ok: false,
      error: { kind: "cancelled", cancellation: { reason: "caller stopped" } },
    });
    await expect(next).resolves.toEqual(ok({ method: "next" }));
    expect(beforeReply).toEqual({
      interrupt: "caller stopped",
      abandoned: false,
      queuedSettled: true,
      sent: 1,
    });
    expect(executed.map((entry) => entry.method)).toEqual([
      "decompile",
      "next",
    ]);
    expect(stop).not.toHaveBeenCalled();
  });

  it("does not interrupt the active request when a queued request is cancelled", async () => {
    const { queue, execution, executed, stop } = interruptibleQueue(60_000);
    const controller = new AbortController();
    const active = queue.run("decompile", {}, { signal: controller.signal });
    expect(queue.activity()).toBeNull();
    executed[0]?.options.onAdmitted?.(12, 0);
    const queuedController = new AbortController();
    const queued = queue.run(
      "decompile",
      {},
      { signal: queuedController.signal },
    );
    expect(queue.activity()).toMatchObject({
      requestId: 12,
      queuedRequests: 1,
    });
    queuedController.abort("queued caller stopped");
    await expect(queued).resolves.toMatchObject({
      ok: false,
      error: {
        kind: "cancelled",
        cancellation: { reason: "queued caller stopped" },
      },
    });
    expect(executed[0]?.options.interrupt?.aborted).toBe(false);
    expect(queue.activity()).toMatchObject({
      requestId: 12,
      queuedRequests: 0,
      callerState: "waiting",
    });
    execution.release(ok(null));
    expect(await active).toEqual(ok(null));
    expect(queue.activity()).toBeNull();
    expect(executed).toHaveLength(1);
    expect(stop).not.toHaveBeenCalled();
  });

  it("closes the session at once for an operation that is not interruptible", async () => {
    const { queue, execution, cleanup, executed, stop } =
      interruptibleQueue(60_000);
    const controller = new AbortController();
    const active = queue.run("rename", {}, { signal: controller.signal });
    controller.abort(null);
    await cleanup.reached(active, "active cancellation cleanup");
    expect(executed[0]?.options.interrupt).toBeUndefined();
    expect(executed[0]?.options.signal).toBe(controller.signal);
    execution.release(ok(null));
    cleanup.release(ok(null));
    await expect(active).resolves.toMatchObject({
      ok: false,
      error: { kind: "cancelled", cancellation: { reason: null } },
    });
    expect(stop).toHaveBeenCalledOnce();
  });
});
