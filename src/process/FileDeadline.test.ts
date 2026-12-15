import { promiseHooks } from "node:v8";
import { expect, it, vi } from "vitest";
import { fileDeadline } from "./FileDeadline.js";

it("rejects a late file result before the deadline timer gets a turn", async () => {
  const now = vi.spyOn(performance, "now").mockReturnValue(100);
  const deadline = fileDeadline(undefined, 500);
  try {
    const result = await deadline.run(async () => {
      now.mockReturnValue(600);
      return "late";
    });
    expect(result).toEqual({ status: "interrupted", by: "deadline" });
    const next = vi.fn(async () => "unused");
    expect(await deadline.run(next)).toEqual(result);
    expect(next).not.toHaveBeenCalled();
  } finally {
    deadline.release();
    now.mockRestore();
  }
});

it("does not start file work with an exhausted budget", async () => {
  const deadline = fileDeadline(undefined, 0);
  try {
    const start = vi.fn(async () => 1);
    expect(await deadline.run(start)).toEqual({
      status: "interrupted",
      by: "deadline",
    });
    expect(start).not.toHaveBeenCalled();
  } finally {
    deadline.release();
  }
});

it("rearms an early timer and interrupts stalled work at the deadline", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const now = vi.spyOn(performance, "now").mockReturnValue(100);
  const deadline = fileDeadline(undefined, 500);
  try {
    const settled = vi.fn();
    const pending = deadline.run(() => new Promise<void>(() => {}));
    void pending.then(settled);
    now.mockReturnValue(599);
    await vi.advanceTimersByTimeAsync(500);
    expect(settled).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(1);

    now.mockReturnValue(600);
    await vi.advanceTimersByTimeAsync(1);
    expect(settled).toHaveBeenCalledWith({
      status: "interrupted",
      by: "deadline",
    });
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    deadline.release();
    now.mockRestore();
    vi.useRealTimers();
  }
});

it("interrupts all live steps after earlier file steps finish", async () => {
  const owner = new AbortController();
  const task = fileDeadline(owner.signal, undefined);
  try {
    await task.run(async () => "done");
    const stall = () => new Promise<void>(() => {});
    const first = task.run(stall);
    const second = task.run(stall);
    owner.abort();
    const stopped = { status: "interrupted", by: "cancellation" };
    expect(await Promise.all([first, second])).toEqual([stopped, stopped]);
  } finally {
    task.release();
  }
});

it("observes cancellation inside the step factory", async () => {
  const owner = new AbortController();
  const task = fileDeadline(owner.signal, undefined);
  try {
    const result = await task.run(() => {
      owner.abort();
      return new Promise<void>(() => {});
    });
    expect(result).toEqual({ status: "interrupted", by: "cancellation" });
  } finally {
    task.release();
  }
});

it.each(["fulfilled", "rejected"] as const)(
  "does not wake %s file steps on a later cancellation",
  async (status) => {
    const owner = new AbortController();
    const task = fileDeadline(owner.signal, undefined);
    try {
      const failure = new Error("The file step failed.");
      for (let index = 0; index < 128; index++) {
        const result = await task.run(() =>
          status === "fulfilled"
            ? Promise.resolve(index)
            : Promise.reject(failure),
        );
        expect(result).toEqual(
          status === "fulfilled"
            ? { status, value: index }
            : { status, cause: failure },
        );
      }

      // With no active steps, abort must not settle a shared interruption
      // promise or any per-step resolvers. Observe only synchronous dispatch.
      let settled = 0;
      const stop = promiseHooks.onSettled(() => {
        settled += 1;
      });
      try {
        owner.abort();
      } finally {
        stop();
      }
      expect(task.ended).toBe("cancellation");
      expect(settled).toBe(0);
    } finally {
      task.release();
    }
  },
);
