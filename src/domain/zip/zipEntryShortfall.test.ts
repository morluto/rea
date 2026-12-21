import { TextReader, Uint8ArrayWriter, ZipWriter } from "@zip.js/zip.js";
import { expect, it } from "vitest";

import { zipEntryShortfall } from "./zipEntryShortfall.js";

const zipArchive = async (dataDescriptor: boolean) => {
  const writer = new ZipWriter(new Uint8ArrayWriter(), {
    dataDescriptor,
    level: 0,
  });
  await writer.add("a.txt", new TextReader("hello"));
  await writer.add("b.txt", new TextReader("world!"));
  return Buffer.from(await writer.close());
};

const shortfallAt = (zip: Buffer, length: number) => {
  const file = zip.subarray(0, length);
  return zipEntryShortfall(file.length, async (start, size) =>
    file.subarray(start, start + size),
  );
};

const localEntryEnds = (zip: Buffer): number[] => {
  const ends: number[] = [];
  for (let offset = 0; zip.readUInt32LE(offset) === 0x04034b50;) {
    offset +=
      30 +
      zip.readUInt16LE(offset + 26) +
      zip.readUInt16LE(offset + 28) +
      zip.readUInt32LE(offset + 18);
    ends.push(offset);
  }
  return ends;
};

it("reports a ZIP cut after its first local header as truncated, except at an entry boundary", async () => {
  const zip = await zipArchive(false);
  const boundaries = new Set(localEntryEnds(zip));
  expect(await shortfallAt(zip, zip.length)).toBeUndefined();
  for (let length = 30; length < zip.length; length += 1) {
    const shortfall = await shortfallAt(zip, length);
    if (boundaries.has(length)) expect(shortfall).toBeUndefined();
    else {
      expect(shortfall).toBeDefined();
      expect(shortfall?.offset).toBeLessThanOrEqual(length);
    }
  }
  const firstEnd = localEntryEnds(zip)[0];
  expect(await shortfallAt(zip, 40)).toEqual({
    detail: `ZIP entry at offset 0 needs ${String(firstEnd)} bytes; 40 remain`,
    offset: 0,
    field: "data",
    extent: { availableBytes: 40, requiredBytes: firstEnd },
  });
});

it("leaves a cut ZIP undecided when its entries defer sizes to data descriptors", async () => {
  const zip = await zipArchive(true);
  for (let length = 30; length < zip.length - 22; length += 1)
    expect(await shortfallAt(zip, length)).toBeUndefined();
});
