import { matchRegexValues } from "./RegexMatcher.js";
import { projectAnalysisError } from "../domain/analysisErrorProjection.js";
import { afterEach, expect, it, vi } from "vitest";
import {
  phaseArrival,
  phaseGate,
  type PhaseGate,
} from "../../tests/support/lifecycleHarness.js";

const { fakeWorkers } = vi.hoisted(() => ({
  fakeWorkers: {
    onReplyHeld: undefined as (() => void) | undefined,

    nextIndices: [0],
    alive: 0,
    maxAlive: 0,
    failNextTerminate: false,
    instances: [] as {
      exited: boolean;
      heapMiB: number;
      markExited(code: number): void;
      terminateCalls: number;
      patterns: string[];
      releaseReply: (() => void) | undefined;
      termination?: PhaseGate;
    }[],
    reset(): void {
      this.onReplyHeld = undefined;

      this.nextIndices = [0];
      this.alive = 0;
      this.maxAlive = 0;
      this.failNextTerminate = false;
      this.instances = [];
    },
  },
}));

vi.mock("node:worker_threads", async () => {
  const { EventEmitter } = await import("node:events");
  return {
    Worker: class extends EventEmitter {
      exited = false;
      readonly heapMiB: number;
      terminateCalls = 0;
      readonly patterns: string[] = [];
      releaseReply: (() => void) | undefined;
      termination?: PhaseGate;

      constructor(
        _source: string,
        options: { resourceLimits: { maxOldGenerationSizeMb: number } },
      ) {
        super();
        this.heapMiB = options.resourceLimits.maxOldGenerationSizeMb;
        fakeWorkers.alive += 1;
        fakeWorkers.maxAlive = Math.max(
          fakeWorkers.maxAlive,
          fakeWorkers.alive,
        );
        fakeWorkers.instances.push(this);
      }

      postMessage(job: { pattern: string }): void {
        this.patterns.push(job.pattern);
        if (job.pattern === "STALL") return;
        const indices = fakeWorkers.nextIndices;
        fakeWorkers.nextIndices = [0];
        const deliver = () => {
          this.emit("message", {
            status: "matched",
            indices,
          });
        };
        if (job.pattern.startsWith("HOLD")) {
          this.releaseReply = deliver;
          fakeWorkers.onReplyHeld?.();
          return;
        }
        queueMicrotask(deliver);
      }

      ref(): void {}
      unref(): void {}

      markExited(code: number): void {
        if (this.exited) return;
        this.exited = true;
        fakeWorkers.alive -= 1;
        this.emit("exit", code);
      }

      async terminate(): Promise<number> {
        this.terminateCalls += 1;
        if (fakeWorkers.failNextTerminate) {
          fakeWorkers.failNextTerminate = false;
          throw new Error("terminate refused");
        }
        await this.termination?.hold();
        this.markExited(0);
        return 0;
      }
    },
  };
});

const deadline = (deadlineMs: number) =>
  ({ deadlineMs, source: "runtime" }) as const;
const heap = (heapMiB: number) => ({ heapMiB, source: "runtime" }) as const;

const search = (
  pattern: string,
  values: readonly string[],
  options: {
    readonly deadlineMs?: number;
    readonly heapMiB?: number;
    readonly signal?: AbortSignal;
  } = {},
) =>
  matchRegexValues({
    operation: "search_strings",
    pattern,
    caseSensitive: true,
    values,
    ...(options.deadlineMs === undefined
      ? {}
      : { deadline: deadline(options.deadlineMs) }),
    ...(options.heapMiB === undefined
      ? {}
      : { heapRequest: heap(options.heapMiB) }),
    ...(options.signal === undefined ? {} : { signal: options.signal }),
  });

const expireStalledMatch = async () => {
  vi.useFakeTimers({ toFake: ["performance", "setTimeout", "clearTimeout"] });
  try {
    const pending = search("STALL", ["storage"], { deadlineMs: 25 });
    await vi.advanceTimersByTimeAsync(25);
    return await pending;
  } finally {
    vi.useRealTimers();
  }
};

afterEach(() => {
  for (const worker of fakeWorkers.instances) worker.markExited(0);
  fakeWorkers.reset();
});

const releaseHeldWorkers = (): void => {
  for (const worker of fakeWorkers.instances) {
    const reply = worker.releaseReply;
    worker.releaseReply = undefined;
    reply?.();
    worker.termination?.release();
  }
};

it("reclaims the incompatible idle worker instead of starting a fifth", async () => {
  const occupied = phaseArrival();
  let heldCount = 0;
  fakeWorkers.onReplyHeld = () => {
    if (++heldCount === 4) occupied.arrive();
  };
  const held = [0, 1, 2, 3].map((index) =>
    search(`HOLD-${String(index)}`, [`HOLD-${String(index)}`], {
      heapMiB: 128,
      deadlineMs: 2_000,
    }),
  );
  const queued = search("storage", ["storage"], {
    heapMiB: 64,
    deadlineMs: 2_000,
  });
  try {
    await occupied.reached(
      Promise.race([...held, queued]),
      "four busy workers",
    );
    expect(fakeWorkers.instances.map((worker) => worker.heapMiB)).toEqual([
      128, 128, 128, 128,
    ]);
    const finished = fakeWorkers.instances[0];
    const release = finished?.releaseReply;
    if (finished === undefined || release === undefined)
      throw new Error("expected the first worker to be holding its reply");
    finished.releaseReply = undefined;
    release();
    expect(await held[0]).toEqual({ ok: true, value: [0] });
    const second = await search("other", ["other"], {
      heapMiB: 64,
      deadlineMs: 500,
    });
    expect(second).toEqual({ ok: true, value: [0] });
    expect(await queued).toEqual({ ok: true, value: [0] });
    const exited = fakeWorkers.instances.filter((worker) => worker.exited);
    const replacements = fakeWorkers.instances.filter((worker) =>
      worker.patterns.includes("storage"),
    );
    expect(fakeWorkers.instances.length).toBe(5);
    expect(fakeWorkers.maxAlive).toBeLessThanOrEqual(4);
    expect(exited).toEqual([finished]);
    expect(finished.patterns).toEqual(["HOLD-0"]);
    expect(replacements).toHaveLength(1);
    expect(replacements[0]?.heapMiB).toBe(64);
    expect(replacements[0]?.patterns).toEqual(["storage", "other"]);
  } finally {
    releaseHeldWorkers();
    await Promise.allSettled([...held, queued]);
  }
});

it("reclaims idle workers of another heap before the idle timeout", async () => {
  await Promise.all(
    [0, 1, 2, 3].map(() => search("storage", ["storage"], { heapMiB: 128 })),
  );
  expect(fakeWorkers.instances.length).toBe(4);
  expect(fakeWorkers.alive).toBe(4);
  const changed = await search("storage", ["storage"], {
    heapMiB: 64,
    deadlineMs: 500,
  });
  expect(changed).toEqual({ ok: true, value: [0] });
  expect(fakeWorkers.maxAlive).toBeLessThanOrEqual(4);
  expect(fakeWorkers.alive).toBe(4);
  expect(fakeWorkers.instances.length).toBe(5);
  expect(fakeWorkers.instances.filter((worker) => worker.exited)).toHaveLength(
    1,
  );
});

it("shares one worker across clean calls and replaces only the timed-out worker", async () => {
  expect(await search("alpha", ["alpha", "beta"])).toEqual({
    ok: true,
    value: [0],
  });
  fakeWorkers.nextIndices = [1];
  expect(await search("beta", ["alpha", "beta"])).toEqual({
    ok: true,
    value: [1],
  });
  expect(fakeWorkers.instances.length).toBe(1);
  expect(fakeWorkers.instances[0]?.patterns).toEqual(["alpha", "beta"]);

  const busy = phaseArrival();
  fakeWorkers.onReplyHeld = busy.arrive;
  const held = search("HOLD", ["HOLD"], { deadlineMs: 2_000 });
  try {
    await busy.reached(held, "first worker busy");
    const stuck = await expireStalledMatch();
    if (stuck.ok)
      throw new Error("expected the stuck pattern to miss its deadline");
    expect(projectAnalysisError(stuck.error)).toMatchObject({
      code: "resource_constraint",
      details: {
        operation: "search_strings",
        resource: "cpu",
        reported_limits: {
          matching_deadline_ms: 25,
          matching_deadline_source: "runtime",
        },
      },
    });
    expect(fakeWorkers.instances[0]?.terminateCalls).toBe(0);
    expect(fakeWorkers.instances[1]?.terminateCalls).toBe(1);
    expect(fakeWorkers.instances[1]?.exited).toBe(true);
    expect(fakeWorkers.instances.length).toBe(2);
    const release = fakeWorkers.instances[0]?.releaseReply;
    if (release === undefined)
      throw new Error("expected the held worker to stay in use");
    fakeWorkers.instances[0]!.releaseReply = undefined;
    release();
    expect(await held).toEqual({ ok: true, value: [0] });
    expect(fakeWorkers.instances[0]?.terminateCalls).toBe(0);
    expect(fakeWorkers.maxAlive).toBeLessThanOrEqual(2);

    const after = await search("storage", ["storage/read"]);
    expect(after).toEqual({ ok: true, value: [0] });
    expect(fakeWorkers.instances[0]?.patterns).toContain("storage");
    expect(fakeWorkers.instances[1]?.patterns).not.toContain("storage");
    expect(fakeWorkers.instances.length).toBe(2);
  } finally {
    releaseHeldWorkers();
    await Promise.allSettled([held]);
  }
});

it("waits for worker exit when the caller aborts during termination", async () => {
  const controller = new AbortController();
  const reason = { request: "stop search" };
  const busy = phaseArrival();
  fakeWorkers.onReplyHeld = busy.arrive;
  let exitedBeforeReturn = false;
  const pending = search("HOLD", ["HOLD"], {
    deadlineMs: 5_000,
    signal: controller.signal,
  }).then((result) => {
    exitedBeforeReturn = fakeWorkers.instances[0]?.exited === true;
    return result;
  });
  try {
    await busy.reached(pending, "worker busy");
    const worker = fakeWorkers.instances[0]!;
    const termination = phaseGate();
    worker.termination = termination;
    controller.abort(reason);
    await termination.reached(pending, "worker termination requested");
    termination.release();
    const result = await pending;
    expect(exitedBeforeReturn).toBe(true);
    if (result.ok) throw new Error("expected cancellation");
    expect(result.error.cause).toBe(reason);
    expect(projectAnalysisError(result.error)).toMatchObject({
      code: "cancelled",
      details: {
        operation: "search_strings",
        cleanup: "complete",
      },
    });
    expect(result.error.secondaryFailures).toEqual([]);
  } finally {
    releaseHeldWorkers();
    await pending;
  }
});

it("keeps the deadline when termination fails and retries the owned worker", async () => {
  fakeWorkers.failNextTerminate = true;
  const stuck = await expireStalledMatch();
  const worker = fakeWorkers.instances[0];
  if (worker === undefined) throw new Error("expected a worker");
  if (stuck.ok)
    throw new Error("expected the stuck pattern to miss its deadline");
  expect(worker.exited).toBe(false);
  expect(fakeWorkers.alive).toBe(1);
  expect(worker.terminateCalls).toBe(1);
  expect(projectAnalysisError(stuck.error)).toMatchObject({
    code: "resource_constraint",
    details: {
      operation: "search_strings",
      resource: "cpu",
      reported_limits: {
        matching_deadline_ms: 25,
        matching_deadline_source: "runtime",
      },
      secondary_failures: [
        {
          code: "cleanup_incomplete",
          details: {
            operation: "search_strings",
            reason: "Regex worker did not stop after its match ended",
            diagnostics: { worker_heap_mib: 128 },
            cleanup: "incomplete",
            resources: ["regex-worker"],
            cleanup_reason: "Regex worker termination failed",
          },
        },
      ],
    },
  });
  expect(await search("storage", ["storage"], { deadlineMs: 500 })).toEqual({
    ok: true,
    value: [0],
  });
  expect(worker.terminateCalls).toBe(2);
  expect(worker.exited).toBe(true);
  expect(fakeWorkers.instances.length).toBe(2);
  expect(fakeWorkers.maxAlive).toBeLessThanOrEqual(4);
});

it("does not post to or terminate an idle worker when the signal aborts after acquisition and before dispatch", async () => {
  const first = await search("alpha", ["alpha", "beta"]);
  expect(first).toEqual({ ok: true, value: [0] });
  const worker = fakeWorkers.instances[0]!;
  expect(worker.patterns).toEqual(["alpha"]);

  const controller = new AbortController();
  const reason = { phase: "after-acquisition" };
  const pending = search("beta", ["alpha", "beta"], {
    signal: controller.signal,
  });
  controller.abort(reason);
  const aborted = await pending;

  if (aborted.ok) throw new Error("expected cancellation");
  expect(aborted.error.cause).toBe(reason);
  expect(projectAnalysisError(aborted.error)).toMatchObject({
    code: "cancelled",
    details: { operation: "search_strings" },
  });
  expect(worker.patterns).toEqual(["alpha"]);
  expect(worker.exited).toBe(false);
  expect(worker.terminateCalls).toBe(0);
  expect(await search("gamma", ["gamma"])).toEqual({ ok: true, value: [0] });
  expect(worker.patterns).toEqual(["alpha", "gamma"]);
  expect(fakeWorkers.instances.length).toBe(1);
});

it("discards a worker reply when another listener stops abort propagation", async () => {
  const caller = new AbortController();
  caller.signal.addEventListener(
    "abort",
    (event) => event.stopImmediatePropagation(),
    { once: true },
  );
  const reason = new Error("stop matching");
  const held = phaseArrival();
  fakeWorkers.onReplyHeld = held.arrive;
  const pending = search("HOLD", ["HOLD"], {
    signal: caller.signal,
    deadlineMs: 5000,
  });
  try {
    await held.reached(pending, "worker holding the match reply");
    const worker = fakeWorkers.instances[0]!;
    caller.abort(reason);
    const deliver = worker.releaseReply!;
    worker.releaseReply = undefined;
    deliver();
    const result = await pending;
    if (result.ok) throw new Error("worker success replaced cancellation");
    expect(result.error.cause).toBe(reason);
    expect(worker.exited).toBe(true);
  } finally {
    fakeWorkers.onReplyHeld = undefined;
    releaseHeldWorkers();
    await pending;
  }
});
