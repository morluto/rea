import { expect, it, vi } from "vitest";

import { closedAfterTest } from "../../tests/support/closedAfterTest.js";
import {
  collectArtifactTraversal,
  collectEntries,
  collectEntriesWithCoverage,
} from "../../tests/fixtures/artifactEntries.js";
import { embeddedImages } from "../../tests/fixtures/swfImage.js";
import {
  swfBinaryData,
  swfMovie,
  swfTag,
} from "../../tests/fixtures/swfMovie.js";
import { createTestTempFile } from "../../tests/fixtures/temporaryDirectory.js";
import * as blocks from "../compression/LzmaBlock.js";
import { SwfArtifactReader } from "./SwfArtifactReader.js";

it.each(["FWS", "CWS"])(
  "reads a %s movie with bytes appended after it and reports them",
  async (signature) => {
    const movie = swfMovie(
      [swfBinaryData(3, Buffer.from("payload")), swfTag(12, Buffer.of(7, 0))],
      signature,
    );
    const inventory = async (bytes: Buffer) => {
      const path = await createTestTempFile("rea-swf-", "movie.swf", bytes);
      const reader = new SwfArtifactReader(path);
      try {
        const observed = await collectEntriesWithCoverage(reader);
        return { ...observed, metadata: reader.formatMetadata() };
      } finally {
        await reader.close();
      }
    };
    const plain = await inventory(movie);
    expect(plain.entries).toMatchObject([
      { path: "binary-data/3.bin", declaredSize: 7 },
      { path: "scripts/1.avm1", declaredSize: 2 },
    ]);
    expect(plain.coverage).toEqual([{ status: "complete", limitations: [] }]);

    expect(await inventory(Buffer.concat([movie, Buffer.from("PK")]))).toEqual({
      ...plain,
      coverage: [
        {
          status: "unknown",
          limitations: [
            `2 byte(s) after the SWF movie, starting at offset ${String(movie.length)}, were not exposed as entries.`,
          ],
        },
      ],
    });
  },
);

it("gives no source location for an image whose stray markers were removed", async () => {
  const { jpeg } = embeddedImages();
  const tables = jpeg.indexOf(Buffer.of(255, 219));
  const spliced = Buffer.concat([
    jpeg.subarray(0, tables),
    Buffer.of(255, 217, 255, 216),
    jpeg.subarray(tables),
  ]);
  const movie = swfMovie([
    swfTag(21, Buffer.concat([Buffer.of(1, 0), jpeg])),
    swfTag(21, Buffer.concat([Buffer.of(2, 0), spliced])),
  ]);
  const path = await createTestTempFile("rea-swf-", "movie.swf", movie);
  const reader = closedAfterTest(new SwfArtifactReader(path));
  expect(await collectEntries(reader)).toMatchObject([
    {
      path: "images/1.jpeg",
      byteOffset: movie.indexOf(jpeg),
    },
    {
      path: "images/2.jpeg",
      declaredSize: jpeg.length,
      byteOffset: null,
    },
  ]);
});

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
