import { open, writeFile, type FileHandle } from "node:fs/promises";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import {
  createCachedPrefixReader,
  MAX_FILE_HANDLE_READ_CHUNK_BYTES,
  readFileHandleRange,
} from "../../../src/filesystem/readFileHandleRange.js";

const source = async () => {
  const root = await createTestTempDirectory("rea-file-window-");
  const path = join(root, "bytes");
  await writeFile(path, "0123456789");
  const handle = await open(path, "r");
  onTestFinished(() => handle.close());
  const read = handle.read.bind(handle);
  const cappedRead = (
    buffer: Buffer,
    offset: number,
    length: number,
    position: number,
  ) => read(buffer, offset, Math.min(length, 2), position);
  const spy = vi
    .spyOn(handle, "read")
    .mockImplementation(cappedRead as typeof handle.read);
  return { handle, spy };
};

it("fills positional windows across positive short reads and stops only at EOF", async () => {
  const { handle } = await source();
  expect((await readFileHandleRange(handle, 3, 5)).toString()).toBe("34567");
  expect((await readFileHandleRange(handle, 8, 5)).toString()).toBe("89");
  expect(await readFileHandleRange(handle, 12, 2)).toHaveLength(0);
  expect((await handle.stat()).size).toBe(10);
});

it("validates ranges and checks cancellation even for empty windows", async () => {
  const { handle, spy } = await source();
  expect(await readFileHandleRange(handle, 2, 0)).toHaveLength(0);
  for (const [offset, length] of [
    [-1, 2],
    [0, -1],
    [0.5, 2],
    [Number.MAX_SAFE_INTEGER, 1],
  ] as const)
    await expect(readFileHandleRange(handle, offset, length)).rejects.toThrow(
      RangeError,
    );
  expect(spy).not.toHaveBeenCalled();
  const cancelled = new Error("cancelled");
  await expect(
    readFileHandleRange(handle, 0, 0, () => {
      throw cancelled;
    }),
  ).rejects.toBe(cancelled);
});

it("checks cancellation after each fulfilled read and retains native failures", async () => {
  const { handle, spy } = await source();
  const cancelled = new Error("cancelled");
  await expect(
    readFileHandleRange(handle, 0, 4, () => {
      if (spy.mock.calls.length > 0) throw cancelled;
    }),
  ).rejects.toBe(cancelled);
  expect(spy).toHaveBeenCalledTimes(1);
  const native = new Error("native I/O failure");
  const controller = new AbortController();
  spy.mockImplementationOnce(async () => {
    controller.abort(cancelled);
    throw native;
  });
  await expect(
    readFileHandleRange(handle, 0, 4, () => controller.signal.throwIfAborted()),
  ).rejects.toBe(native);
});

it("returns explicit EOF for the caller to interpret before late cancellation", async () => {
  const { handle, spy } = await source();
  expect(
    await readFileHandleRange(handle, 10, 4, () => {
      if (spy.mock.calls.length > 0) throw new Error("late cancellation");
    }),
  ).toHaveLength(0);
});

it("reports complete acquisition so the owner can finalize bytes after a late abort", async () => {
  const { handle, spy } = await source();
  const checkpoints: number[] = [];
  const bytes = await readFileHandleRange(handle, 0, 4, (acquired) => {
    checkpoints.push(acquired);
    if (spy.mock.calls.length >= 2 && acquired < 4)
      throw new Error("cancelled before full acquisition");
  });
  expect(bytes.toString()).toBe("0123");
  expect(spy).toHaveBeenCalledTimes(2);
  expect(checkpoints.at(-1)).toBe(4);
  expect([...new Set(checkpoints)]).toEqual([0, 2, 4]);
  expect(
    checkpoints.every(
      (value, index) => index === 0 || value >= checkpoints[index - 1]!,
    ),
  ).toBe(true);
});

it("rejects invalid windows even when the complete file is cached", async () => {
  const { handle, spy } = await source();
  const read = createCachedPrefixReader(handle, Buffer.from("0123456789"), 10);
  for (const [position, length] of [
    [0.5, 2],
    [2, 1.5],
    [Number.MAX_SAFE_INTEGER, 1],
    [Infinity, 1],
  ] as const) {
    await expect(read(position, length)).rejects.toThrow(RangeError);
  }
  expect((await read(9, 3)).equals(Buffer.from("9"))).toBe(true);
  expect(spy).not.toHaveBeenCalled();
});

it("validates cached windows before checking cancellation", async () => {
  const { handle, spy } = await source();
  const cancelled = new Error("read cancelled");
  const assertActive = vi.fn(() => {
    throw cancelled;
  });
  const read = createCachedPrefixReader(
    handle,
    Buffer.from("0123456789"),
    10,
    assertActive,
  );

  await expect(read(0.5, 2)).rejects.toThrow(RangeError);
  expect(assertActive).not.toHaveBeenCalled();
  expect(spy).not.toHaveBeenCalled();

  await expect(read(0, 1)).rejects.toBe(cancelled);
  expect(assertActive).toHaveBeenCalledTimes(1);
  expect(spy).not.toHaveBeenCalled();
});

it("reads ranges larger than one chunk in bounded handle.read calls", async () => {
  const total = MAX_FILE_HANDLE_READ_CHUNK_BYTES + 13;
  const requests: {
    offset: number;
    length: number;
    position: number | null;
  }[] = [];
  const checkpoints: number[] = [];
  const handle = {
    read: (async (
      buffer: Buffer,
      offset: number,
      length: number,
      position: number | null,
    ) => {
      requests.push({ offset, length, position });
      const pos = position ?? 0;
      buffer[offset] = pos & 0xff;
      buffer[offset + length - 1] = (pos + length - 1) & 0xff;
      return { bytesRead: length, buffer };
    }) as FileHandle["read"],
  };
  const result = await readFileHandleRange(handle, 7, total, (bytesRead) => {
    checkpoints.push(bytesRead);
  });
  expect(result.length).toBe(total);
  expect(requests).toEqual([
    {
      offset: 0,
      length: MAX_FILE_HANDLE_READ_CHUNK_BYTES,
      position: 7,
    },
    {
      offset: MAX_FILE_HANDLE_READ_CHUNK_BYTES,
      length: 13,
      position: 7 + MAX_FILE_HANDLE_READ_CHUNK_BYTES,
    },
  ]);
  expect(result[0]).toBe(7);
  expect(result[MAX_FILE_HANDLE_READ_CHUNK_BYTES]).toBe(
    (7 + MAX_FILE_HANDLE_READ_CHUNK_BYTES) & 0xff,
  );
  expect(result[total - 1]).toBe((7 + total - 1) & 0xff);
  expect(checkpoints).toEqual([
    0,
    0,
    MAX_FILE_HANDLE_READ_CHUNK_BYTES,
    MAX_FILE_HANDLE_READ_CHUNK_BYTES,
    total,
  ]);
});
