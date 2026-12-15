import { phaseGate, phaseArrival } from "../support/lifecycleHarness.js";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  DEFAULT_FILE_READ_CONCURRENCY,
  mapWithConcurrency,
} from "../../scripts/verify/bounded-file-reads.mjs";

describe("mapWithConcurrency", () => {
  it("caps peak in-flight callbacks and preserves input order", async () => {
    const items = Array.from({ length: 16 }, (_, index) => index);
    const first = phaseGate();
    const full = phaseArrival();
    const slow = phaseGate();
    const later = phaseArrival();
    const finished: number[] = [];
    const started: number[] = [];
    const pending = mapWithConcurrency(
      items,
      async (item, index) => {
        started.push(index);
        if (started.length === 3) full.arrive();
        if (index < 3) await first.hold();
        if (index === 0) await slow.hold();
        finished.push(index);
        if (finished.length === items.length - 1) later.arrive();
        return `${index}:${item * 2}`;
      },
      3,
    );
    try {
      await full.reached(pending, "three occupied read slots");
      expect(started).toEqual([0, 1, 2]);
      first.release();
      await later.reached(pending, "remaining reads");
      expect(finished).not.toContain(0);
    } finally {
      first.release();
      slow.release();
      await Promise.allSettled([pending]);
    }
    const results = await pending;
    expect(results).toEqual(items.map((item, index) => `${index}:${item * 2}`));
  });

  it("reads temporary files with bounded concurrency", async () => {
    const root = await mkdtemp(join(tmpdir(), "rea-bounded-file-reads-"));
    try {
      const paths = await Promise.all(
        Array.from({ length: 20 }, async (_, index) => {
          const path = join(root, `file-${index}.txt`);
          await writeFile(path, `content-${index}`, "utf8");
          return path;
        }),
      );
      let inFlight = 0;
      let peakInFlight = 0;
      const contents = await mapWithConcurrency(
        paths,
        async (path) => {
          inFlight += 1;
          peakInFlight = Math.max(peakInFlight, inFlight);
          try {
            return await readFile(path, "utf8");
          } finally {
            inFlight -= 1;
          }
        },
        4,
      );

      expect(peakInFlight).toBeLessThanOrEqual(4);
      expect(contents).toEqual(
        Array.from({ length: 20 }, (_, index) => `content-${index}`),
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("returns an empty array without calling mapper when items is empty", async () => {
    let called = 0;
    const results = await mapWithConcurrency([], async () => {
      called += 1;
      return called;
    });
    expect(results).toEqual([]);
    expect(called).toBe(0);
    expect(DEFAULT_FILE_READ_CONCURRENCY).toBeGreaterThan(0);
    expect(DEFAULT_FILE_READ_CONCURRENCY).toBeLessThanOrEqual(128);
  });

  it("stops dispatching new items after a rejection", async () => {
    const started: number[] = [];
    const items = Array.from({ length: 12 }, (_, index) => index);
    const first = phaseGate<void, number>();
    const held = first.hold();
    const failure = new Error("boom");
    const pending = mapWithConcurrency(
      items,
      (item) => {
        started.push(item);
        if (item === 0) return held;
        if (item === 1) return Promise.reject(failure);
        return Promise.resolve(item);
      },
      2,
    );
    try {
      await expect(pending).rejects.toBe(failure);
    } finally {
      first.release(0);
      await Promise.allSettled([held, pending]);
    }
    expect(started).toEqual([0, 1]);
  });

  it.each([0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY])(
    "rejects invalid concurrency %s",
    async (invalid) => {
      await expect(
        mapWithConcurrency([1, 2], async (item) => item, invalid),
      ).rejects.toThrow(RangeError);
    },
  );
});
