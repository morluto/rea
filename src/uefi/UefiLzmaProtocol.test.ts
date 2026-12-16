import { once } from "node:events";
import { Readable } from "node:stream";
import { expect, it } from "vitest";
import { LzmaFrameReader } from "./UefiLzmaProtocol.js";

const MIB = 1024 * 1024;

const openReader = async () => {
  const stream = new Readable({ read() {} });
  const flowing = once(stream, "resume");
  const reader = new LzmaFrameReader(stream);
  await flowing;
  return {
    stream,
    reader,
    close: () => {
      reader.dispose();
      stream.destroy();
    },
  };
};

it("reads a fragmented body larger than the pause threshold", async () => {
  const { stream, reader, close } = await openReader();
  try {
    const fragments = Array.from({ length: 5 }, (_, index) =>
      Buffer.alloc(MIB, index + 1),
    );
    const paused = once(stream, "pause");
    const result = reader.readExact(5 * MIB);
    for (const fragment of fragments.slice(0, 4)) stream.push(fragment);
    await paused;
    stream.push(fragments[4]!);
    expect((await result).equals(Buffer.concat(fragments))).toBe(true);
  } finally {
    close();
  }
});

it("resumes a paused reader once its queued bytes fall below two MiB", async () => {
  const { stream, reader, close } = await openReader();
  try {
    const paused = once(stream, "pause");
    stream.push(Buffer.alloc(4 * MIB, 0x71));
    await paused;
    expect((await reader.readExact(2 * MIB)).length).toBe(2 * MIB);
    expect(stream.isPaused()).toBe(true);

    const resumed = once(stream, "resume");
    expect((await reader.readExact(1)).equals(Buffer.from([0x71]))).toBe(true);
    await resumed;
    expect(stream.isPaused()).toBe(false);
  } finally {
    close();
  }
});

it("aborts a pending large-body read when its stream pauses", async () => {
  const { stream, reader, close } = await openReader();
  try {
    const controller = new AbortController();
    const reason = new Error("cancelled LZMA read");
    stream.once("pause", () => controller.abort(reason));
    const result = reader.readExact(5 * MIB, { signal: controller.signal });
    stream.push(Buffer.alloc(4 * MIB));
    await expect(result).rejects.toBe(reason);
    expect(stream.isPaused()).toBe(true);
  } finally {
    close();
  }
});

it("settles a pending frame as clean EOF after the reader is disposed", async () => {
  const { reader, close } = await openReader();
  try {
    const pending = reader.readExact(1, { allowCleanEof: true });
    reader.dispose();
    const checkpoint = new Promise((resolve) => {
      setImmediate(() => resolve("still waiting"));
    });
    await expect(Promise.race([pending, checkpoint])).resolves.toBe(null);
  } finally {
    close();
  }
});

it("reports incomplete frames when disposed before the worker exit is observed", async () => {
  const { stream, reader, close } = await openReader();
  const reason = new Error("incomplete worker reply");
  try {
    stream.push(Buffer.from([1]));
    const pending = reader.readExact(2, {
      allowCleanEof: true,
      isClosed: () => false,
      onEof: () => reason,
    });
    reader.dispose();
    const checkpoint = new Promise((resolve) => {
      setImmediate(() => resolve("still waiting"));
    });
    await expect(Promise.race([pending, checkpoint])).rejects.toBe(reason);
  } finally {
    close();
  }
});

it("cancels a stalled frame without waiting for more worker bytes", async () => {
  const { reader, close } = await openReader();
  const controller = new AbortController();
  controller.signal.addEventListener("abort", (event) => {
    event.stopImmediatePropagation();
  });
  try {
    const pending = reader.readExact(4, { signal: controller.signal });
    const reason = new Error("stop stalled frame");
    controller.abort(reason);
    await expect(pending).rejects.toBe(reason);
  } finally {
    close();
  }
});
