import { expect, it } from "vitest";

import { phaseGate } from "../../../tests/support/lifecycleHarness.js";

import {
  createProcessCaptureProgressTracker,
  type ProcessCaptureProgress,
  type ProcessCaptureProgressTracker,
} from "./ProcessCaptureProgress.js";

const counts = { frames: 1, samples: 0, interactions: 0 };

const withBlockedProgress = async (
  queue: (tracker: ProcessCaptureProgressTracker) => void | Promise<void>,
) => {
  const gate = phaseGate();
  const delivered: Parameters<ProcessCaptureProgress["report"]>[0][] = [];
  const tracker = createProcessCaptureProgressTracker({
    async report(update) {
      delivered.push(update);
      if (delivered.length === 1) await gate.hold();
    },
  });
  const pending = tracker.report({ phase: "running", counts });
  try {
    await gate.reached(pending, "first progress delivery");
    await queue(tracker);
    expect(delivered).toHaveLength(1);
  } finally {
    gate.release();
    await pending;
  }
  return { tracker, delivered };
};

it("coalesces updates while the receiver is blocked", async () => {
  const { delivered } = await withBlockedProgress((tracker) => {
    for (let frames = 2; frames <= 1_000; frames++) {
      void tracker.report({ phase: "running", counts: { ...counts, frames } });
    }
  });
  expect(delivered.map((update) => update.completed)).toEqual([1, 1_000]);
  expect(delivered[1]?.message).toContain("frames=1000");
});

it("discards stale live observations before reporting known cleanup states", async () => {
  const { tracker, delivered } = await withBlockedProgress(async (tracker) => {
    void tracker.report({
      phase: "settling",
      counts: { frames: 2, samples: 1, interactions: 0 },
    });
    tracker.closeLive();
    const ignored = tracker.report({
      phase: "running",
      counts: { frames: 10, samples: 10, interactions: 10 },
    });
    await expect(
      Promise.race([
        ignored,
        new Promise((resolve) => setImmediate(() => resolve("blocked"))),
      ]),
    ).resolves.toBeUndefined();
  });
  expect(delivered).toHaveLength(1);
  await tracker.report({
    phase: "cleanup",
    counts: { frames: 2, samples: 2, interactions: 0 },
    disposition: "exited",
    terminal: true,
    cleanup: {
      owned_process_group: { state: "not_required", reason: null },
      terminal_renderer: { state: "not_required", reason: null },
      temporary_root: { state: "cleaned", reason: null },
    },
  });
  expect(delivered[1]).toMatchObject({
    phase: "cleanup",
    completed: 4,
    total: null,
    terminal: true,
    message: expect.stringContaining(
      "owned_process_group=not_required terminal_renderer=not_required temporary_root=cleaned",
    ),
  });
});

it("still delivers terminal status after an observer rejects an update", async () => {
  const delivered: Parameters<ProcessCaptureProgress["report"]>[0][] = [];
  const tracker = createProcessCaptureProgressTracker({
    async report(update) {
      delivered.push(update);
      if (delivered.length === 1) throw new Error("Observer disconnected");
    },
  });
  await tracker.report({
    phase: "prepare",
    counts: { frames: 0, samples: 0, interactions: 0 },
  });
  tracker.closeLive();
  await expect(
    tracker.report({
      phase: "cleanup",
      counts: { frames: 1, samples: 1, interactions: 0 },
      disposition: "failed",
      terminal: true,
    }),
  ).resolves.toBeUndefined();
  expect(delivered.at(-1)).toMatchObject({
    phase: "cleanup",
    completed: 2,
    terminal: true,
  });
  expect(delivered.at(-1)?.message).toContain(
    "owned_process_group=unverified terminal_renderer=unverified temporary_root=unverified",
  );
});

it("keeps terminal cleanup queued when a late sample races a blocked observer", async () => {
  const { delivered } = await withBlockedProgress((tracker) => {
    void tracker.report({
      phase: "cleanup",
      counts,
      terminal: true,
      disposition: "cancelled",
    });
    void tracker.report({ phase: "running", counts: { ...counts, frames: 2 } });
    tracker.closeLive();
  });
  expect(delivered.map((update) => update.phase)).toEqual([
    "running",
    "cleanup",
  ]);
  expect(delivered[1]).toMatchObject({ terminal: true, completed: 1 });
});
