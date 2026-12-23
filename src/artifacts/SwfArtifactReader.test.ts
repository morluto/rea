import { expect, it, vi } from "vitest";
import {
  collectArtifactTraversal,
  collectEntries,
} from "../../tests/fixtures/artifactEntries.js";
import { swfMovie, swfTag } from "../../tests/fixtures/swfMovie.js";
import { createTestTempFile } from "../../tests/fixtures/temporaryDirectory.js";
import * as blocks from "../compression/LzmaBlock.js";
import { SwfArtifactReader } from "./SwfArtifactReader.js";

it("cancels ZWS expansion before publishing entries and permits a fresh read", async () => {
  const bytes = swfMovie([swfTag(12, Buffer.of(7, 0))], "ZWS");
  const path = await createTestTempFile("rea-zws-abort-", "movie.swf", bytes);
  const reader = new SwfArtifactReader(path);
  const controller = new AbortController();
  const reason = new Error("cancel SWF decompression");
  const decode = blocks.decodeLzmaBlock;
  const spy = vi
    .spyOn(blocks, "decodeLzmaBlock")
    .mockImplementationOnce((input, size, maximum, signal) => {
      expect(signal).toBe(controller.signal);
      const pending = decode(input, size, maximum, signal);
      globalThis.setImmediate(() => controller.abort(reason));
      return pending;
    });
  try {
    await expect(
      collectArtifactTraversal(reader.entries(controller.signal)),
    ).rejects.toMatchObject({ reason: "cancelled", cause: reason });
    expect(reader.formatMetadata()).toBeUndefined();
    expect(await collectEntries(reader)).toMatchObject([
      { path: "scripts/1.avm1" },
    ]);
    expect(spy).toHaveBeenCalledTimes(2);
  } finally {
    spy.mockRestore();
    await reader.close();
  }
});
