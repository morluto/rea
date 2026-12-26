import { getEventListeners } from "node:events";
import { err, ok } from "../domain/result.js";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { MAX_NODE_TIMER_DELAY_MS } from "../domain/analysisResourceLimits.js";
import {
  ProviderStartupDeadline,
  waitForAbortableDelay,
} from "./ProviderDeadline.js";

beforeEach(() => {
  vi.useFakeTimers({
    toFake: ["setTimeout", "clearTimeout", "Date", "performance"],
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

it.each([-3_600_000, 3_600_000])(
  "keeps the elapsed budget when the wall clock jumps by %i ms",
  async (jump) => {
    const deadline = new ProviderStartupDeadline(1000);
    try {
      await vi.advanceTimersByTimeAsync(250);
      vi.setSystemTime(Date.now() + jump);
      expect(deadline.remainingMs()).toBe(750);
      expect(deadline.interruption).toBeUndefined();
      expect(deadline.signal.aborted).toBe(false);
      const waiting = deadline.wait(2000);
      await vi.advanceTimersByTimeAsync(749);
      expect(deadline.interruption).toBeUndefined();
      await vi.advanceTimersByTimeAsync(1);
      await expect(waiting).resolves.toBe("aborted");
      expect(deadline.interruption).toBe("timeout");
      expect(deadline.remainingMs()).toBe(0);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      deadline.dispose();
    }
  },
);

it("interrupts startup and polling despite earlier propagation stops", async () => {
  const owner = new AbortController();
  const stop = (event: Event) => event.stopImmediatePropagation();
  owner.signal.addEventListener("abort", stop, { once: true });
  const deadline = new ProviderStartupDeadline(1000, owner.signal);
  try {
    deadline.signal.addEventListener("abort", stop, { once: true });
    const poll = deadline.wait(500);
    const reason = new Error("cancel startup");
    owner.abort(reason);
    expect(deadline.interruption).toBe("cancelled");
    expect(deadline.signal.reason).toBe(reason);
    expect(vi.getTimerCount()).toBe(0);
    expect(await poll).toBe("aborted");
    const result = await deadline.finishStartup(
      async () => ok("ready"),
      async () => err("cancelled"),
    );
    expect(result).toEqual(err("cancelled"));
    expect(getEventListeners(owner.signal, "abort")).toHaveLength(0);
    expect(getEventListeners(deadline.signal, "abort")).toHaveLength(0);
  } finally {
    deadline.dispose();
  }
});

it("preserves caller cancellation after a forward wall-clock correction", async () => {
  const controller = new AbortController();
  const reason = new Error("caller cancelled");
  const deadline = new ProviderStartupDeadline(1000, controller.signal);
  try {
    const waiting = deadline.wait(1000);
    await vi.advanceTimersByTimeAsync(100);
    vi.setSystemTime(Date.now() + 3_600_000);
    controller.abort(reason);
    expect(deadline.signal.aborted).toBe(true);
    expect(deadline.remainingMs()).toBe(900);
    await expect(waiting).resolves.toBe("aborted");
    expect(deadline.interruption).toBe("cancelled");
    expect(deadline.signal.reason).toBe(reason);
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    deadline.dispose();
  }
});

it("classifies elapsed time before a delayed timer callback and a later abort", () => {
  const controller = new AbortController();
  const deadline = new ProviderStartupDeadline(1000, controller.signal);
  try {
    const now = vi.spyOn(performance, "now").mockReturnValue(1001);
    vi.setSystemTime(Date.now() - 3_600_000);
    expect(deadline.interruption).toBe("timeout");
    expect(deadline.remainingMs()).toBe(0);
    now.mockReturnValue(1300);
    expect(deadline.timeoutElapsedMs).toBe(1001);
    controller.abort();
    expect(deadline.interruption).toBe("timeout");
    expect(deadline.signal.reason).toMatchObject({ name: "TimeoutError" });
    expect(vi.getTimerCount()).toBe(0);
    now.mockReturnValue(1600);
    deadline.finalize();
    expect(deadline.timeoutElapsedMs).toBe(1001);
  } finally {
    deadline.dispose();
  }
});

it.each([true, false])(
  "uses the final monotonic cutoff for startup readiness (successful reply: %s)",
  async (succeeded) => {
    const now = vi.spyOn(performance, "now").mockReturnValue(0);
    const deadline = new ProviderStartupDeadline(1000);
    const refusal = err(new Error("startup refusal already observed"));
    const interrupted = err(new Error("startup deadline elapsed"));
    const interrupt = vi.fn(async () => interrupted);
    try {
      const result = await deadline.finishStartup(async () => {
        now.mockReturnValue(1001);
        return succeeded ? ok("ready") : refusal;
      }, interrupt);
      expect(deadline.signal.aborted).toBe(false);
      expect(result).toBe(succeeded ? interrupted : refusal);
      expect(interrupt).toHaveBeenCalledTimes(succeeded ? 1 : 0);
    } finally {
      deadline.dispose();
    }
  },
);

it("keeps remaining milliseconds integral for downstream request budgets", () => {
  const now = vi.spyOn(performance, "now").mockReturnValue(10.25);
  const deadline = new ProviderStartupDeadline(1000);
  try {
    now.mockReturnValue(260.5);
    expect(deadline.remainingMs()).toBe(750);
    now.mockReturnValue(1010.2);
    expect(deadline.remainingMs()).toBe(1);
    expect(deadline.interruption).toBeUndefined();
    now.mockReturnValue(1010.25);
    expect(deadline.remainingMs()).toBe(0);
    expect(deadline.interruption).toBe("timeout");
  } finally {
    deadline.dispose();
  }
});

it("rejects a NaN poll without consuming the startup budget", async () => {
  const deadline = new ProviderStartupDeadline(1000);
  try {
    await expect(deadline.wait(NaN)).rejects.toThrow(RangeError);
    expect(vi.getTimerCount()).toBe(1);
    expect(deadline.remainingMs()).toBe(1000);
    const next = deadline.wait(10);
    await vi.advanceTimersByTimeAsync(10);
    await expect(next).resolves.toBe("elapsed");
    expect(deadline.signal.aborted).toBe(false);
    expect(deadline.remainingMs()).toBe(990);
  } finally {
    deadline.dispose();
  }
});

it("rejects overflowing delays before scheduling a timer", async () => {
  const overflow = MAX_NODE_TIMER_DELAY_MS + 1;
  await expect(waitForAbortableDelay(overflow)).rejects.toThrow(RangeError);
  await expect(waitForAbortableDelay(Infinity)).rejects.toThrow(RangeError);
  expect(vi.getTimerCount()).toBe(0);
  const owner = new AbortController();
  const pending = waitForAbortableDelay(MAX_NODE_TIMER_DELAY_MS, owner.signal);
  expect(vi.getTimerCount()).toBe(1);
  owner.abort();
  await expect(pending).resolves.toBe("aborted");
  expect(vi.getTimerCount()).toBe(0);
  await expect(waitForAbortableDelay(overflow, owner.signal)).resolves.toBe(
    "aborted",
  );
});

it("keeps a full-budget wait pending until the absolute deadline when clocks are sampled at different times", async () => {
  const now = vi.spyOn(performance, "now").mockReturnValue(0);
  const caller = new AbortController();
  const deadline = new ProviderStartupDeadline(40, caller.signal);
  let outcome: string | undefined;
  now.mockReturnValueOnce(0).mockReturnValue(5);
  const pending = deadline.wait(500).then((result) => {
    outcome = result;
    return result;
  });
  try {
    now.mockReturnValue(39);
    await vi.advanceTimersByTimeAsync(40);
    expect(deadline.signal.aborted).toBe(false);
    expect(deadline.remainingMs()).toBe(1);
    expect(outcome).toBeUndefined();
    now.mockReturnValue(40);
    await vi.advanceTimersByTimeAsync(1);
    await expect(pending).resolves.toBe("aborted");
    expect(deadline.interruption).toBe("timeout");
    expect(deadline.remainingMs()).toBe(0);
  } finally {
    caller.abort();
    deadline.dispose();
  }
});

it("releases the timer and listener on dispose with a pending wait", async () => {
  let monotonic = 0;
  vi.spyOn(performance, "now").mockImplementation(() => monotonic);
  const caller = new AbortController();
  const deadline = new ProviderStartupDeadline(40, caller.signal);
  try {
    const pending = deadline.wait(500);
    deadline.dispose();
    caller.abort(new Error("caller stopped startup"));
    expect(deadline.signal.aborted).toBe(false);
    expect(deadline.interruption).toBeUndefined();
    monotonic = 100;
    await vi.advanceTimersByTimeAsync(100);
    expect(deadline.signal.aborted).toBe(false);
    await expect(pending).resolves.toBe("aborted");
  } finally {
    deadline.dispose();
  }
});

it("reports no remaining time after terminal expiry near the monotonic boundary", async () => {
  const now = vi.spyOn(performance, "now").mockReturnValue(1_000);
  const deadline = new ProviderStartupDeadline(40);
  try {
    now.mockReturnValue(1_039.6);
    await vi.advanceTimersByTimeAsync(40);
    expect(deadline.signal.aborted).toBe(false);
    expect(deadline.interruption).toBeUndefined();
    expect(deadline.remainingMs()).toBe(1);
    now.mockReturnValue(1_040);
    await vi.advanceTimersByTimeAsync(1);
    expect(deadline.signal.aborted).toBe(true);
    expect(deadline.interruption).toBe("timeout");
    now.mockReturnValue(1_039);
    expect(deadline.remainingMs()).toBe(0);
  } finally {
    deadline.dispose();
  }
});

it("finalizes an expired startup under its own budget and the caller's signal", async () => {
  const caller = new AbortController();
  const deadline = new ProviderStartupDeadline(100, caller.signal, {
    finalizeMs: 1_000,
  });
  try {
    await vi.advanceTimersByTimeAsync(100);
    expect(deadline.signal.aborted).toBe(true);
    expect(deadline.interruption).toBe("timeout");

    vi.setSystemTime(Date.now() - 3_600_000);
    expect(deadline.remainingMs()).toBe(0);
    expect(deadline.interruption).toBe("timeout");
    await expect(deadline.wait(1000)).resolves.toBe("aborted");
    expect(vi.getTimerCount()).toBe(0);

    const finalization = deadline.finalize();
    expect(finalization.signal).toBe(caller.signal);
    expect(finalization.signal?.aborted).toBe(false);
    expect(finalization.deadline.remainingMs()).toBe(1_000);
  } finally {
    deadline.dispose();
  }
});
