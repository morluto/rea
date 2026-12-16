import type { Stats } from "node:fs";

import { expect, it } from "vitest";

import { runWithAnalysisOperationSnapshot } from "../domain/analysisOperationSnapshot.js";
import { settleChangeTimeBaseline } from "../filesystem/ChangeTimeBaseline.js";

const DRIFT_MS = 2_000;

const statsAt = (changeTimeMs: number): Stats =>
  ({ isFile: () => true, ctimeMs: changeTimeMs }) as Stats;

const scriptedRead = (changeTimes: readonly number[]) => {
  let index = 0;
  const read = async (): Promise<Stats> => {
    const value = changeTimes[Math.min(index, changeTimes.length - 1)]!;
    index += 1;
    return statsAt(value);
  };
  return { read, reads: () => index };
};

const advancingSeams = (startMs: number, pollMs: number) => {
  let now = startMs;
  const sleeps: number[] = [];
  return {
    platform: "win32" as const,
    now: () => now,
    sleep: async (delayMs: number) => {
      sleeps.push(delayMs);
      now += pollMs;
    },
    sleeps,
  };
};

it("treats a non-Windows host as already settled", async () => {
  const { read, reads } = scriptedRead([1_000]);
  const settled = await settleChangeTimeBaseline(read, {
    platform: "darwin",
    now: () => 1_001,
  });
  expect(settled.ctimeMs).toBe(1_000);
  expect(reads()).toBe(1);
});

it("does not re-enter the drift window for an established file", async () => {
  const { read, reads } = scriptedRead([1_000]);
  const settled = await settleChangeTimeBaseline(
    read,
    advancingSeams(1_000 + DRIFT_MS + 1, 100),
  );
  expect(settled.ctimeMs).toBe(1_000);
  expect(reads()).toBe(1);
});

it("keeps observing past a match that precedes a delayed Windows update", async () => {
  const { read, reads } = scriptedRead([1_500, 1_500, 1_500, 1_700, 1_700]);
  const settled = await settleChangeTimeBaseline(
    read,
    advancingSeams(1_500, 25),
  );
  expect(settled.ctimeMs).toBe(1_700);
  expect(reads()).toBeGreaterThan(2);
});

it("exits on the window closing rather than on a repeated value", async () => {
  const { read, reads } = scriptedRead([1_500, 1_500, 1_500]);
  const seams = advancingSeams(1_500, 1_000);
  const settled = await settleChangeTimeBaseline(read, seams);
  expect(settled.ctimeMs).toBe(1_500);
  expect(reads()).toBe(3);
  expect(seams.sleeps.length).toBe(2);
});

it("re-observes an unreadable Windows ChangeTime but does not wait on other hosts", async () => {
  const windows = scriptedRead([Number.NaN, 1_000]);
  const seams = advancingSeams(5_000, 100);
  const settled = await settleChangeTimeBaseline(windows.read, seams);
  expect(settled.ctimeMs).toBe(1_000);
  expect(windows.reads()).toBe(2);
  expect(seams.sleeps).toHaveLength(1);

  const linux = scriptedRead([Number.NaN, 1_000]);
  const unreadable = await settleChangeTimeBaseline(linux.read, {
    platform: "linux",
  });
  expect(unreadable.ctimeMs).toBeNaN();
  expect(linux.reads()).toBe(1);
});

it("gives up settling instead of stalling admission forever", async () => {
  const { read, reads } = scriptedRead([1_000]);
  const sleeps: number[] = [];
  const settled = await settleChangeTimeBaseline(read, {
    platform: "win32",
    now: () => 1_000,
    sleep: async (delayMs: number) => {
      sleeps.push(delayMs);
    },
  });
  expect(settled.ctimeMs).toBe(1_000);
  expect(sleeps.length).toBe(40);
  expect(reads()).toBeLessThanOrEqual(41);
});

it("uses the configured drift window, poll, and poll budget", async () => {
  const established = scriptedRead([1_000]);
  const settled = await settleChangeTimeBaseline(established.read, {
    platform: "win32",
    now: () => 1_500,
    environment: { REA_WINDOWS_CHANGE_TIME_DRIFT_MS: "100" },
  });
  expect(settled.ctimeMs).toBe(1_000);
  expect(established.reads()).toBe(1);

  const drifting = scriptedRead([1_000]);
  const sleeps: number[] = [];
  await settleChangeTimeBaseline(drifting.read, {
    platform: "win32",
    now: () => 1_000,
    sleep: async (delayMs: number) => {
      sleeps.push(delayMs);
    },
    environment: {
      REA_WINDOWS_CHANGE_TIME_SETTLE_POLL_MS: "7",
      REA_WINDOWS_CHANGE_TIME_SETTLE_MAX_POLLS: "2",
    },
  });
  expect(sleeps).toEqual([7, 7]);
  expect(drifting.reads()).toBe(3);
});

it("refuses an invalid drift setting instead of using the default", async () => {
  const { read, reads } = scriptedRead([1_000]);
  await expect(
    settleChangeTimeBaseline(read, {
      platform: "win32",
      environment: { REA_WINDOWS_CHANGE_TIME_DRIFT_MS: "1e3" },
    }),
  ).rejects.toMatchObject({
    _tag: "ConfigurationError",
    settings: [{ setting: "REA_WINDOWS_CHANGE_TIME_DRIFT_MS" }],
  });
  expect(reads()).toBe(0);
});

it("reads the settle limits from the selected runtime environment", async () => {
  const observeWith = async (environment: Record<string, string>) => {
    const { read, reads } = scriptedRead([1_000]);
    await settleChangeTimeBaseline(read, {
      platform: "win32",
      now: () => 1_001,
      environment,
      sleep: async () => {},
    });
    return reads();
  };

  expect(
    await observeWith({ REA_WINDOWS_CHANGE_TIME_DRIFT_MS: "50000" }),
  ).toBeGreaterThan(1);
});

it("refuses an invalid value from the selected environment", async () => {
  const { read } = scriptedRead([1_000]);
  await expect(
    settleChangeTimeBaseline(read, {
      platform: "win32",
      now: () => 1_001,
      environment: { REA_WINDOWS_CHANGE_TIME_DRIFT_MS: "nonsense" },
    }),
  ).rejects.toThrow(/REA_WINDOWS_CHANGE_TIME_DRIFT_MS/);
});

it("stops settling as soon as the owning operation is cancelled", async () => {
  // A cancelled scope must not sit out the whole drift window; the previous
  // fixed budget bounded that at about one second (greptile review on rea#8979).
  const controller = new AbortController();
  const { read, reads } = scriptedRead([1_000, 1_000, 1_000]);
  const seams = advancingSeams(1_001, 25);
  await expect(
    settleChangeTimeBaseline(read, {
      ...seams,
      sleep: async (delayMs: number) => {
        await seams.sleep(delayMs);
        controller.abort(new Error("scope closed"));
      },
      signal: controller.signal,
    }),
  ).rejects.toThrow("scope closed");
  expect(reads()).toBe(1);
});

it("throws the caller's typed cancellation rather than the raw reason", async () => {
  class Cancelled extends Error {}
  const controller = new AbortController();
  const { read } = scriptedRead([1_000]);
  const seams = advancingSeams(1_001, 25);
  await expect(
    settleChangeTimeBaseline(read, {
      ...seams,
      sleep: async (delayMs: number) => {
        await seams.sleep(delayMs);
        controller.abort(new Error("raw reason"));
      },
      signal: controller.signal,
      cancellationError: (reason) => new Cancelled(String(reason)),
    }),
  ).rejects.toBeInstanceOf(Cancelled);
});

it("uses a Windows settle override before rejecting an invalid launch seed", async () => {
  const delays: number[] = [];
  let reads = 0;
  const observed = await runWithAnalysisOperationSnapshot(
    {
      revision: 1,
      overrides: {
        "windows.change_time_drift_ms": 50,
        "windows.change_time_settle_poll_ms": 10,
        "windows.change_time_settle_max_polls": 4,
      },
    },
    () =>
      settleChangeTimeBaseline(
        async () => {
          reads += 1;
          return statsAt(1_000);
        },
        {
          now: () => 1_010,
          sleep: async (delay) => {
            delays.push(delay);
          },
          environment: {
            REA_WINDOWS_CHANGE_TIME_DRIFT_MS: "nope",
            REA_WINDOWS_CHANGE_TIME_SETTLE_POLL_MS: "0",
            REA_WINDOWS_CHANGE_TIME_SETTLE_MAX_POLLS: "1001",
          },
          platform: "win32",
        },
      ),
  );
  expect(observed.ctimeMs).toBe(1_000);
  expect(reads).toBe(5);
  expect(delays).toEqual([10, 10, 10, 10]);
});

it("does not consume Windows limits on other hosts and preserves cancellation during the read", async () => {
  const controller = new AbortController();
  const reason = new Error("cancelled during baseline read");
  await expect(
    settleChangeTimeBaseline(
      async () => {
        controller.abort(reason);
        return statsAt(1_000);
      },
      {
        platform: "linux",
        environment: { REA_WINDOWS_CHANGE_TIME_DRIFT_MS: "invalid" },
        signal: controller.signal,
      },
    ),
  ).rejects.toBe(reason);
});

it("preserves cancellation during a Windows read even when the timestamp is stable", async () => {
  const controller = new AbortController();
  const reason = new Error("cancelled during read");
  await expect(
    settleChangeTimeBaseline(
      async () => {
        controller.abort(reason);
        return statsAt(1);
      },
      { platform: "win32", now: () => 10000, signal: controller.signal },
    ),
  ).rejects.toBe(reason);
});
