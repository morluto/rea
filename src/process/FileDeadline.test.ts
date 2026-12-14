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
