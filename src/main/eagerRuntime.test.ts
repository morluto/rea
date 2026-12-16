import { expect, it, vi } from "vitest";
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
