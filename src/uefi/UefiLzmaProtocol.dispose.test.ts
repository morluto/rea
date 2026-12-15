import { PassThrough } from "node:stream";
import { expect, it } from "vitest";
import { LzmaFrameReader } from "./UefiLzmaProtocol.js";

it("settles a pending frame when disposed without an EOF event", async () => {
  const stream = new PassThrough();
  const reader = new LzmaFrameReader(stream);
  const pending = reader.readExact(1, { allowCleanEof: true });
  reader.dispose();
  stream.destroy();
  const checkpoint = new Promise((resolve) => {
    setImmediate(() => resolve("still waiting"));
  });
  await expect(Promise.race([pending, checkpoint])).resolves.toBe(null);
});

it("rejects an incomplete required frame after disposal", async () => {
  const stream = new PassThrough();
  const reader = new LzmaFrameReader(stream);
  reader.dispose();
  stream.destroy();
  await expect(reader.readExact(1)).rejects.toThrow(/Truncated/);
});
