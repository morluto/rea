import { getEventListeners } from "node:events";
import { expect, it, vi } from "vitest";
import { phaseGate } from "../../tests/support/lifecycleHarness.js";
import { runEager } from "./eagerRuntime.js";

it("does not start serving after the outer owner cancels during startup", async () => {
  const owner = new AbortController();
  owner.signal.addEventListener("abort", (event) => {
    event.stopImmediatePropagation();
  });
  const serve = vi.fn(async () => ({ close: async () => {} }));
  const code = await runEager({
    env: {},
    transport: "http",
    startupSignal: owner.signal,
    captureShutdown: () => owner.abort(new Error("outer owner closed")),
    registerShutdown: () => () => {},
    writeStderr: () => {},
    setExitCode: () => {},
    serve,
  });
  expect(serve).not.toHaveBeenCalled();
  expect(code).toBe(0);
});

it("closes a late transport after suppressed outer startup cancellation", async () => {
  const owner = new AbortController();
  owner.signal.addEventListener(
    "abort",
    (event) => event.stopImmediatePropagation(),
    { once: true },
  );
  const reason = new Error("outer owner closed");
  const publication = phaseGate<AbortSignal | undefined>();
  const close = vi.fn(async () => {});
  let shutdown: (() => Promise<void>) | undefined;
  const running = runEager({
    env: {},
    transport: "http",
    startupSignal: owner.signal,
    captureShutdown: (stop) => {
      shutdown = stop;
    },
    registerShutdown: () => () => {},
    writeStderr: () => {},
    setExitCode: () => {},
    loadOptionalProviders: async () => ({}),
    serve: async (_factory, options) => {
      await publication.hold(options?.signal);
      return { close };
    },
  });
  try {
    const signal = await publication.reached(running, "transport startup");
    owner.abort(reason);
    expect(signal?.reason).toBe(reason);
    expect(close).not.toHaveBeenCalled();
    publication.release();
    await expect(running).resolves.toBe(0);
    expect(close).toHaveBeenCalledTimes(1);
    expect(getEventListeners(owner.signal, "abort")).toEqual([]);
  } finally {
    publication.release();
    await running.catch(() => undefined);
    await shutdown?.();
  }
});
