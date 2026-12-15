import { open } from "node:fs/promises";
import { expect, it } from "vitest";
import { PlainTarStream, type TarByteStream } from "./TarByteStream.js";

it("does not advance a plain tar cursor on a cancelled skip", async () => {
  const handle = await open(process.execPath, "r");
  const archive = new PlainTarStream(handle, 512);
  const stream: TarByteStream = archive;
  try {
    await expect(stream.skip(128, AbortSignal.abort())).rejects.toThrow();
    expect(stream.position).toBe(0);
    expect(await stream.skip(128)).toBe(128);
    expect(stream.position).toBe(128);
  } finally {
    stream.close();
    await handle.close();
  }
});
