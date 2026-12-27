import { getEventListeners } from "node:events";
import type { FileHandle } from "node:fs/promises";
import { open, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { buffer } from "node:stream/consumers";
import { expect, it, vi } from "vitest";
import { withVerifierCleanup } from "../../../scripts/lib/verifier-cleanup.mjs";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { phaseGate } from "../../support/lifecycleHarness.js";
import {
  FileReadCancelled,
  readFileHandleChunks,
} from "../../../src/filesystem/readFileHandleChunks.js";

it.each(["EOF", "last byte of range", "failure"] as const)(
  "settles the pending descriptor read before cancellation: %s",
  async (outcome) => {
    const descriptorRead = phaseGate<
      void,
      { bytesRead: number; buffer: Buffer }
    >();
    const read = vi.fn((target: Buffer) => {
      target.fill(0x61);
      return descriptorRead.hold();
    }) as unknown as FileHandle["read"];
    const controller = new AbortController();
    const range = outcome === "last byte of range";
    const source = readFileHandleChunks(
      { read },
      { signal: controller.signal, ...(range ? { end: 0 } : {}) },
    );
    let settled = false;
    const result = buffer(source)
      .catch((cause: unknown) => cause)
      .finally(() => {
        settled = true;
      });
    await withVerifierCleanup(async () => {
      await descriptorRead.reached(result, "descriptor read");
      controller.abort(null);
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(settled).toBe(false);
      expect(source.destroyed).toBe(false);
      const failure = new Error("controlled native read failure");
      if (outcome === "failure") descriptorRead.reject(failure);
      else {
        const bytesRead = range ? 1 : 0;
        descriptorRead.release({
          bytesRead,
          buffer: Buffer.alloc(bytesRead, 0x61),
        });
      }
      const error = await result;
      if (outcome === "failure") expect(error).toBe(failure);
      else {
        expect(error).toBeInstanceOf(FileReadCancelled);
        if (error instanceof FileReadCancelled) expect(error.reason).toBeNull();
      }
      expect(read).toHaveBeenCalledTimes(1);
    }, [
      () => controller.abort(null),
      () => descriptorRead.release({ bytesRead: 0, buffer: Buffer.alloc(0) }),
      async () => {
        await result;
      },
    ]);
  },
);

it.each([false, true])(
  "cancels an unconsumed stream without admitting a read (already aborted: %s)",
  async (alreadyAborted) => {
    const controller = new AbortController();
    const reason = new Error("caller cancellation");
    const read = vi.fn() as unknown as FileHandle["read"];
    if (alreadyAborted) controller.abort(reason);
    const source = readFileHandleChunks(
      { read },
      { signal: controller.signal },
    );
    const failed = new Promise<Error>((resolve) =>
      source.once("error", resolve),
    );
    if (!alreadyAborted) controller.abort(reason);
    const error = await failed;
    expect(error).toBeInstanceOf(FileReadCancelled);
    if (error instanceof FileReadCancelled) expect(error.reason).toBe(reason);
    expect(read).not.toHaveBeenCalled();
  },
);

it("interrupts an idle stream despite stopped abort propagation", async () => {
  const owner = new AbortController();
  owner.signal.addEventListener(
    "abort",
    (event) => event.stopImmediatePropagation(),
    { once: true },
  );
  const read = vi.fn() as unknown as FileHandle["read"];
  const stream = readFileHandleChunks({ read }, { signal: owner.signal });
  const closed = new Promise<void>((resolve) => stream.once("close", resolve));
  stream.on("error", () => {});
  try {
    owner.abort("idle cancellation");
    expect(stream.destroyed).toBe(true);
    expect(stream.errored).toMatchObject({ reason: "idle cancellation" });
    expect(read).not.toHaveBeenCalled();
  } finally {
    stream.destroy();
    await closed;
  }
});

it("removes cancellation observation after normal stream completion", async () => {
  const controller = new AbortController();

  const read = vi.fn(async () => ({
    bytesRead: 0,
    buffer: Buffer.alloc(0),
  })) as unknown as FileHandle["read"];
  const source = readFileHandleChunks({ read }, { signal: controller.signal });
  expect(Buffer.compare(await buffer(source), Buffer.alloc(0))).toBe(0);
  expect(getEventListeners(controller.signal, "abort")).toHaveLength(0);
  controller.abort(null);
  expect(source.errored).toBeNull();
});

it.each([false, true])(
  "preserves a rejected descriptor read before error forwarding (same reason: %s)",
  async (sameReason) => {
    const root = await createTestTempDirectory("rea-read-rejection-forward-");
    const path = join(root, "write-only");
    await writeFile(path, "inert bytes");
    const handle = await open(path, "w");
    const controller = new AbortController();
    const original = handle.read.bind(handle);
    const reason = new Error("caller cancelled after read rejection");
    let physical: unknown;
    const read = vi
      .spyOn(handle, "read")
      .mockImplementationOnce(async (...args) => {
        try {
          return await original(...args);
        } catch (cause: unknown) {
          physical = cause;
          queueMicrotask(() =>
            queueMicrotask(() => controller.abort(sameReason ? cause : reason)),
          );
          throw cause;
        }
      });
    try {
      const source = readFileHandleChunks(handle, {
        signal: controller.signal,
      });
      const outcome: unknown = await buffer(source).catch(
        (cause: unknown) => cause,
      );
      expect(physical).toBeInstanceOf(Error);
      expect(outcome).toBe(physical);
      expect(controller.signal.aborted).toBe(true);
      expect(source.readCoverage()).toEqual({ kind: "incomplete", bytes: 0n });
      expect(read).toHaveBeenCalledOnce();
    } finally {
      read.mockRestore();
      await handle.close();
    }
  },
);

it.each(["range", "eof"])(
  "retains physical %s coverage independently of stream delivery",
  async (boundary) => {
    let calls = 0;
    const read = (async (
      target: Buffer,
      _offset: number,
      length: number,
      position: bigint,
    ) => {
      calls++;
      expect(position).toBe(calls === 1 ? 5n : 6n);
      if (boundary === "eof" && calls === 2)
        return { bytesRead: 0, buffer: target };
      const bytes = boundary === "range" ? 3 : 1;
      target.fill(0x61, 0, bytes);
      expect(length).toBe(3);
      return { bytesRead: bytes, buffer: target };
    }) as FileHandle["read"];
    const source = readFileHandleChunks({ read }, { start: 5, end: 7 });
    expect(source.readCoverage()).toEqual({ kind: "incomplete", bytes: 0n });
    expect(
      Buffer.compare(
        await buffer(source),
        Buffer.alloc(boundary === "range" ? 3 : 1, 0x61),
      ),
    ).toBe(0);
    const coverage = source.readCoverage();
    expect(coverage).toEqual({
      kind: "complete",
      bytes: boundary === "range" ? 3n : 1n,
      boundary,
    });
    expect(Object.isFrozen(coverage)).toBe(true);
    expect(calls).toBe(boundary === "range" ? 1 : 2);
  },
);

it("releases unused descriptor storage on short reads", async () => {
  let remaining = 2;
  const read = (async (target: Buffer) => {
    target[0] = remaining;
    return { bytesRead: remaining-- > 0 ? 1 : 0, buffer: target };
  }) as unknown as FileHandle["read"];
  const source = readFileHandleChunks({ read });
  const chunks: Buffer[] = [];
  source.on("data", (chunk: Buffer) => chunks.push(chunk));
  await new Promise<void>((resolve, reject) => {
    source.once("end", resolve);
    source.once("error", reject);
  });
  expect(Buffer.concat(chunks).equals(Buffer.from([2, 1]))).toBe(true);
  expect(chunks.map((chunk) => chunk.buffer.byteLength)).toEqual([1, 1]);
  expect(source.readCoverage()).toEqual({
    kind: "complete",
    bytes: 2n,
    boundary: "eof",
  });
});

it.each([32_768, 32_769])(
  "copies at most half a descriptor buffer for a %i-byte read",
  async (size) => {
    let storage: ArrayBufferLike | undefined;
    const read = (async (target: Buffer) => {
      if (storage !== undefined) return { bytesRead: 0, buffer: target };
      storage = target.buffer;
      target.fill(0x61, 0, size);
      return { bytesRead: size, buffer: target };
    }) as unknown as FileHandle["read"];
    const source = readFileHandleChunks({ read });
    const chunks: Buffer[] = [];
    source.on("data", (chunk: Buffer) => chunks.push(chunk));
    await new Promise<void>((resolve, reject) => {
      source.once("end", resolve);
      source.once("error", reject);
    });
    expect(chunks).toHaveLength(1);
    const chunk = chunks[0]!;
    expect(chunk.equals(Buffer.alloc(size, 0x61))).toBe(true);
    expect(storage?.byteLength).toBe(65_536);
    if (size === 32_768) expect(chunk.buffer.byteLength).toBe(size);
    else expect(chunk.buffer).toBe(storage);
  },
);
