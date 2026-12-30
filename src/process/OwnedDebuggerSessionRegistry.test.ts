import { expect, it, vi } from "vitest";
import { err, ok } from "../domain/result.js";
import {
  AnalysisCancelledError,
  cancelledBy,
} from "../domain/analysisErrorCore.js";
import type { OwnedDebuggerStopResult } from "./ownedDebuggerSession.js";
import {
  OwnedDebuggerSessionRegistry,
  cancelledWithCallerReason,
} from "./OwnedDebuggerSessionRegistry.js";

const createRegistry = (
  stopProcess: () => Promise<OwnedDebuggerStopResult> = async () => {
    throw new Error("no published session");
  },
) =>
  new OwnedDebuggerSessionRegistry({
    provider: "fixture",
    displayName: "fixture",
    sealSession: () => {},
    stopProcess,
    stopFailurePrefix: "stop",
  });

it("preserves the caller's reason while a retained cancellation waits for release", () => {
  const reason = new Error("caller stopped waiting");
  const previous = new AnalysisCancelledError("start", {
    cleanup: {
      reason: "session still closing",
      resources: ["session"],
    },
  });
  const claim = { cleanupReleased: false };
  previous.bindCleanupReleaseClaim(claim);
  const current = cancelledWithCallerReason(
    "close",
    AbortSignal.abort(reason),
    previous,
  );
  expect(current.cause).toBe(reason);
  expect(current.cleanupPrimary).toBe(previous);
  expect(current.cleanupIncomplete).toBe(true);
  expect(current.cleanupResources).toEqual(["session"]);
  claim.cleanupReleased = true;
  expect(current.cleanupIncomplete).toBe(false);
  expect(
    cancelledWithCallerReason("close", AbortSignal.abort(reason))
      .cleanupIncomplete,
  ).toBe(false);
});

it("relays cancellation to a starting session when another listener stops abort propagation", async () => {
  const registry = createRegistry();
  const caller = new AbortController();
  caller.signal.addEventListener(
    "abort",
    (event) => event.stopImmediatePropagation(),
    { once: true },
  );
  const reason = new Error("stop startup");
  const result = await registry.start(
    "start",
    caller.signal,
    async (signal) => {
      caller.abort(reason);
      return signal.aborted
        ? err(new AnalysisCancelledError("start"))
        : ok("started");
    },
  );
  expect(result).toMatchObject({ ok: false, error: { cause: reason } });
});

it("cancels a start whose caller aborted while the abort listener was added", async () => {
  const caller = new AbortController();
  const reason = { source: "caller" };
  const add = caller.signal.addEventListener.bind(caller.signal);
  vi.spyOn(caller.signal, "addEventListener").mockImplementation((...args) => {
    caller.abort(reason);
    add(...args);
  });
  const result = await createRegistry().start(
    "start",
    caller.signal,
    async (signal) =>
      signal.aborted ? err(cancelledBy("start", signal)) : ok("started"),
  );
  expect(result).toMatchObject({
    ok: false,
    error: { _tag: "AnalysisCancelledError", cause: reason },
  });
});

it.each([
  { failure: new Error("signal refused"), addressable: false },
  { failure: "signal refused", addressable: true },
])(
  "shares a rejected stop and retains its session until a retry succeeds (addressable=$addressable)",
  async ({ failure, addressable }) => {
    const session = {
      id: "session-1",
      launched: { process: {} },
      supervisor: { ref: () => {}, unref: () => {} },
    };
    let stops = 0;
    let recovered = false;
    const registry = createRegistry(async () => {
      stops += 1;
      if (!recovered) throw failure;
      return { status: "stopped", inferior: { state: "none_observed" } };
    });
    registry.add(session);

    const [stopped, joined] = await Promise.all([
      registry.stop(session),
      registry.stop(session),
    ]);
    expect(stops).toBe(1);
    expect(joined).toBe(stopped);
    expect(stopped).toEqual({
      status: "incomplete",
      code: "stop-failed",
      reason: "stop: signal refused",
    });
    if (stopped.status !== "incomplete") return;
    const retained = registry.retainCleanupFailure(session, "close", stopped);
    expect(retained.cleanupIncomplete).toBe(true);
    expect(retained.cleanupResources).toEqual([session.id]);

    expect(await registry.retryCleanupFailures(() => addressable)).toEqual(
      err(retained),
    );
    recovered = true;
    expect(await registry.retryCleanupFailures(() => addressable)).toEqual(
      ok(null),
    );
    expect(stops).toBe(3);
    expect(retained.cleanupIncomplete).toBe(false);
    expect(registry.has(session.id)).toBe(addressable);
    expect(await registry.retryCleanupFailures(() => false)).toEqual(ok(null));
    expect(stops).toBe(3);
  },
);
