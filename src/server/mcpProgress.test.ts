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

it.each([undefined, "workflow"] as const)(
  "stops awaiting a blocked %s write on cancellation without starting another",
  async (completion) => {
    const write = phaseGate();
    const controller = new AbortController();
    const notify = vi.fn(() => write.hold());
    const reporter = mcpProgressReporter(
      {
        mcpReq: {
          _meta: { progressToken: "token" },
          notify,
          signal: controller.signal,
        },
      },
      completion,
    );
    const update = {
      phase: "native",
      completed: 0,
      total: null,
      message: "working",
    };
    const reporting = reporter.report(update);
    expect(notify).toHaveBeenCalledOnce();
    controller.abort();
    await reporter.report({ ...update, phase: "cleanup", terminal: true });
    await reporting;
    write.reject(new Error("late transport failure"));
    await reporter.report({ ...update, terminal: true });
    expect(notify).toHaveBeenCalledOnce();
  },
);

it("offers one terminal workflow update after cancellation without waiting for delivery", async () => {
  const controller = new AbortController();
  const write = phaseGate();
  const notify = vi
    .fn()
    .mockResolvedValueOnce(undefined)
    .mockImplementation(() => write.hold());
  const reporter = mcpProgressReporter(
    {
      mcpReq: {
        _meta: { progressToken: "capture" },
        notify,
        signal: controller.signal,
      },
    },
    "workflow",
  );
  const update = {
    phase: "running",
    completed: 0,
    total: null,
    message: "active",
  };
  await reporter.report(update);
  controller.abort();
  await reporter.report({ ...update, phase: "settling" });
  const terminal = {
    ...update,
    phase: "cleanup",
    message: "disposition=cancelled",
    terminal: true,
  };
  await reporter.report(terminal);
  await reporter.report({ ...terminal, phase: "delivery" });
  expect(notify).toHaveBeenCalledTimes(2);
  expect(notify).toHaveBeenLastCalledWith({
    method: "notifications/progress",
    params: {
      progressToken: "capture",
      progress: 2,
      message: "cleanup: disposition=cancelled",
    },
  });
  write.reject(new Error("late cleanup delivery failure"));
});

it("keeps ordinary completion silent after cancellation", async () => {
  const controller = new AbortController();
  const notify = vi.fn().mockResolvedValue(undefined);
  const reporter = mcpProgressReporter({
    mcpReq: { _meta: { progressToken: 0 }, notify, signal: controller.signal },
  });
  controller.abort();
  await reporter.report({
    phase: "analysis",
    completed: 1,
    total: 1,
    message: "failed",
    terminal: true,
  });
  expect(notify).not.toHaveBeenCalled();
});
