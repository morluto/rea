import { expect, it } from "vitest";

import { createProgressReporter } from "./ProgressReporter.js";

it("limits intermediate sends to 100 ms and always delivers terminal status", async () => {
  let now = 0;
  const sent: number[] = [];
  const reporter = createProgressReporter(
    async () => {
      sent.push(now);
    },
    { now: () => now },
  );
  for (const [completed, elapsed] of [0, 25, 50, 99, 100, 199, 200].entries()) {
    now = elapsed;
    await reporter.report({
      phase: "running",
      completed,
      total: null,
      message: "Observed capture status",
    });
  }
  expect(sent).toEqual([0, 100, 200]);
  now = 201;
  await reporter.report({
    phase: "cleanup",
    completed: 7,
    total: null,
    message: "Owned cleanup complete",
    terminal: true,
  });
  expect(sent).toEqual([0, 100, 200, 201]);
});

it("bounds each phase separately, so a heartbeat cannot suppress another phase", async () => {
  let now = 0;
  const sent: string[] = [];
  const reporter = createProgressReporter(
    async (update) => {
      sent.push(`${update.phase}@${String(now)}#${String(update.sequence)}`);
    },
    { now: () => now },
  );
  const report = (phase: string, at: number) => {
    now = at;
    return reporter.report({
      phase,
      completed: 0,
      total: null,
      message: phase,
    });
  };
  // A heartbeat every second, and a workflow update 1 ms after one of them.
  await report("hopper_request", 0);
  await report("hopper_request", 1000);
  await report("decompile_all", 1001);
  await report("decompile_all", 1050);
  await report("hopper_request", 1060);
  await report("hopper_request", 2000);
  expect(sent).toEqual([
    "hopper_request@0#1",
    "hopper_request@1000#2",
    "decompile_all@1001#3",
    "hopper_request@2000#4",
  ]);
});

/** A clock and timer queue the test advances by hand. */
const manualTime = () => {
  let now = 0;
  const timers: { at: number; run: () => void; cancelled: boolean }[] = [];
  return {
    now: () => now,
    schedule: (run: () => void, delayMs: number) => {
      const timer = { at: now + delayMs, run, cancelled: false };
      timers.push(timer);
      return {
        cancel: () => {
          timer.cancelled = true;
        },
      };
    },
    advance(to: number) {
      now = to;
      for (const timer of timers.splice(0))
        if (timer.cancelled) continue;
        else if (timer.at <= to) timer.run();
        else timers.push(timer);
    },
    set(to: number) {
      now = to;
    },
    pending: () => timers.filter(({ cancelled }) => !cancelled).length,
  };
};

const streamedReporter = (time: ReturnType<typeof manualTime>) => {
  const sent: string[] = [];
  const reporter = createProgressReporter(
    async (update) => {
      sent.push(
        `${update.message}@${String(time.now())}#${String(update.sequence)}`,
      );
    },
    {
      minimumIntervalMs: 0,
      streamIntervalMs: 1000,
      now: time.now,
      schedule: time.schedule,
    },
  );
  const item = (message: string, at: number) => {
    time.set(at);
    return reporter.report({
      phase: message.split(" ")[0] ?? message,
      completed: 0,
      total: 1,
      message,
      stream: "sources",
    });
  };
  return { sent, reporter, item };
};

it("bounds a stream's alternating phases together and flushes its newest update", async () => {
  const time = manualTime();
  const { sent, item } = streamedReporter(time);
  await item("parse a.js", 0);
  await item("static a.js", 10);
  await item("parse b.js", 20);
  await item("semantic b.js", 30);
  // b.js stalls in its semantic stage: the window's end shows that, not a.js.
  time.advance(1000);
  expect(sent).toEqual(["parse a.js@0#1", "semantic b.js@1000#2"]);
  await item("parse c.js", 1500);
  time.advance(2000);
  // d.js arrives inside the window c.js's flush opened, so it waits too.
  await item("parse d.js", 2100);
  time.advance(3000);
  expect(sent).toEqual([
    "parse a.js@0#1",
    "semantic b.js@1000#2",
    "parse c.js@2000#3",
    "parse d.js@3000#4",
  ]);
});

it("opens the next stream window when a late flush is written", async () => {
  const time = manualTime();
  const { sent, item } = streamedReporter(time);
  await item("parse a.js", 0);
  await item("parse b.js", 10);
  // The flush was due at 1000 ms but a busy process runs it at 1990 ms.
  time.advance(1990);
  await item("parse c.js", 2000);
  time.advance(2990);
  expect(sent).toEqual([
    "parse a.js@0#1",
    "parse b.js@1990#2",
    "parse c.js@2990#3",
  ]);
});

it("lets any later delivery supersede a waiting stream update", async () => {
  const time = manualTime();
  const { sent, reporter, item } = streamedReporter(time);
  await item("parse a.js", 0);
  await item("parse b.js", 10);
  time.set(20);
  await reporter.report({
    phase: "build_graph",
    completed: 0,
    total: 1,
    message: "build graph",
  });
  time.set(30);
  await item("parse c.js", 30);
  time.set(40);
  await reporter.report({
    phase: "done",
    completed: 1,
    total: 1,
    message: "done",
    terminal: true,
  });
  time.advance(5000);
  expect(sent).toEqual(["parse a.js@0#1", "build graph@20#2", "done@40#3"]);
});

it("sends nothing after close, including an update waiting for its window", async () => {
  const time = manualTime();
  const { sent, reporter, item } = streamedReporter(time);
  await item("parse a.js", 0);
  await item("parse b.js", 10);
  reporter.close();
  expect(time.pending()).toBe(0);
  await item("parse c.js", 5000);
  time.advance(9000);
  expect(sent).toEqual(["parse a.js@0#1"]);
});

it("raises a deferred delivery's sink failure on the next report", async () => {
  const time = manualTime();
  const failure = new Error("stderr closed");
  let calls = 0;
  const reporter = createProgressReporter(
    async () => {
      calls += 1;
      if (calls === 2) throw failure;
    },
    { streamIntervalMs: 1000, now: time.now, schedule: time.schedule },
  );
  const item = (at: number) => {
    time.set(at);
    return reporter.report({
      phase: "parse",
      completed: 0,
      total: 1,
      message: "parse",
      stream: "sources",
    });
  };
  await item(0);
  await item(10);
  time.advance(1000);
  await new Promise((resolve) => setImmediate(resolve));
  await expect(item(3000)).rejects.toBe(failure);
});

it("keeps per-phase bounds for a stream unless the surface coalesces streams", async () => {
  let now = 0;
  const sent: string[] = [];
  const reporter = createProgressReporter(
    async (update) => {
      sent.push(update.phase);
    },
    { now: () => now },
  );
  for (const [at, phase] of [
    [0, "parse"],
    [10, "static"],
    [20, "parse"],
  ] as const) {
    now = at;
    await reporter.report({
      phase,
      completed: 0,
      total: 1,
      message: phase,
      stream: "sources",
    });
  }
  expect(sent).toEqual(["parse", "static"]);
});
