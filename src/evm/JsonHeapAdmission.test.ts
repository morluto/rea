import { expect, it } from "vitest";

import {
  estimateJsonHeapBytes,
  retainableHeapBytes,
} from "./JsonHeapAdmission.js";

const estimate = (text: string) =>
  estimateJsonHeapBytes(Buffer.from(text), async () => {});

it("charges structure outside strings only", async () => {
  const quoted = await estimate(String.raw`"{[:,\"{[:,"`);
  expect(quoted).toBe(Buffer.byteLength(String.raw`"{[:,\"{[:,"`) * 2);
  expect(await estimate("[0,0]")).toBeGreaterThan(await estimate('"0000"'));
});

it("doubles text that needs two-byte strings", async () => {
  expect(await estimate('"éé"')).toBe(6 * 2);
  expect(await estimate('"你"')).toBe(5 * 4);
});

it("keeps string state across checkpoints", async () => {
  let checkpoints = 0;
  const text = `"${"a".repeat(1024 * 1024 - 2)}\\",,,"`;
  const bytes = await estimateJsonHeapBytes(Buffer.from(text), async () => {
    checkpoints += 1;
  });
  expect(checkpoints).toBe(2);
  expect(bytes).toBe(text.length * 2);
});

it.each([
  [4096, 3904],
  [320, 128],
  [150, 60],
])("leaves room for small files in a %i MiB heap", (limit, retainable) => {
  const mebibyte = 1024 * 1024;
  expect(
    retainableHeapBytes({
      total_available_size: limit * mebibyte,
      heap_size_limit: limit * mebibyte,
    }) / mebibyte,
  ).toBeCloseTo(retainable);
});
