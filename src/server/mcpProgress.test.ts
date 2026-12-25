import { expect, it, vi } from "vitest";
import { phaseGate } from "../../tests/support/lifecycleHarness.js";
import { mcpProgressReporter } from "./mcpProgress.js";

it("emits monotonic MCP progress when a composed workflow starts another phase", async () => {
  const notify = vi.fn().mockResolvedValue(undefined);
  const reporter = mcpProgressReporter({
    mcpReq: {
      _meta: { progressToken: "token" },
      notify,
      signal: new AbortController().signal,
    },
  });
  await reporter.report({
    phase: "native",
    completed: 1,
    total: 1,
    message: "complete",
    terminal: true,
  });
  await reporter.report({
    phase: "reconcile",
    completed: 0,
    total: null,
    message: "examined",
    terminal: true,
  });
  expect(notify.mock.calls.map(([message]) => message.params.progress)).toEqual(
    [1, 2],
  );
  expect(notify.mock.calls[1]?.[0].params.message).toBe("reconcile: examined");
});

it("does not emit progress without a negotiated token", async () => {
  const notify = vi.fn().mockResolvedValue(undefined);
  const reporter = mcpProgressReporter({
    mcpReq: { notify, signal: new AbortController().signal },
  });
  await reporter.report({
    phase: "native",
    completed: 1,
    total: 1,
    message: "complete",
    terminal: true,
  });
  expect(notify).not.toHaveBeenCalled();
});

it("stops awaiting progress on cancellation and observes a late write failure", async () => {
  const write = phaseGate();
  const controller = new AbortController();
  const notify = vi.fn(() => write.hold());
  const reporter = mcpProgressReporter({
    mcpReq: {
      _meta: { progressToken: "token" },
      notify,
      signal: controller.signal,
    },
  });
  const update = {
    phase: "native",
    completed: 0,
    total: null,
    message: "working",
  };
  const reporting = reporter.report(update);
  expect(notify).toHaveBeenCalledOnce();
  controller.abort();
  await reporting;
  write.reject(new Error("late transport failure"));
  await reporter.report({ ...update, terminal: true });
  expect(notify).toHaveBeenCalledOnce();
});
