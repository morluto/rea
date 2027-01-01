import { expect, it, vi } from "vitest";
import { decodeLz4BlockWithin } from "./lz4Block.js";

it("checks cancellation before reserving the decoded block", async () => {
  const input = Buffer.from([0x10, 0x61]);
  const cancelled = new Error("reader cancelled");
  const allocation = vi.spyOn(Buffer, "alloc");
  const decoded = decodeLz4BlockWithin(input, 1024 * 1024, () => {
    throw cancelled;
  });
  const calls = allocation.mock.calls.length;
  allocation.mockRestore();
  await expect(decoded).rejects.toBe(cancelled);
  expect(calls).toBe(0);
});
