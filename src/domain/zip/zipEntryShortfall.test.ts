import { TextReader, Uint8ArrayWriter, ZipWriter } from "@zip.js/zip.js";
import { expect, it } from "vitest";

import { zipEntryShortfall } from "./zipEntryShortfall.js";

const zipArchive = async (
  dataDescriptor: boolean,
  options: { readonly comment?: string; readonly payload?: string } = {},
) => {
  const writer = new ZipWriter(new Uint8ArrayWriter(), {
    dataDescriptor,
    level: 0,
  });
  await writer.add("a.txt", new TextReader(options.payload ?? "hello"));
  await writer.add("b.txt", new TextReader("world!"));
  return Buffer.from(
    await writer.close(
      options.comment === undefined
        ? undefined
        : new TextEncoder().encode(options.comment),
    ),
  );
};

const shortfallAt = (zip: Buffer, length: number) => {
  const file = zip.subarray(0, length);
  return zipEntryShortfall(
    file.length,
    async (start, size) => file.subarray(start, start + size),
    { maximumEntries: 1000, checkpoint: () => undefined },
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

it("requires the declared EOCD comment when the fixed end record fits", async () => {
  const zip = await zipArchive(false, { comment: "x".repeat(100) });
  const end = zip.length - 22 - 100;
  expect(await shortfallAt(zip, end + 27)).toEqual({
    detail: `ZIP EOCD record at offset ${String(end)} needs 122 bytes; 27 remain`,
    offset: end,
    field: "directory",
    extent: { availableBytes: 27, requiredBytes: 122 },
  });
});

it("reports a cut entry whose stored data holds a ZIP64 end signature", async () => {
  const zip = await zipArchive(false, {
    payload: "PK\u0006\u0006" + "y".repeat(200),
  });
  const shortfall = await shortfallAt(zip, 150);
  expect(shortfall?.field).toBe("data");
  expect(shortfall?.offset).toBe(0);
});

it("stops without a verdict past the member limit's local, central and end records and checks cancellation per record", async () => {
  const zip = await zipArchive(false);
  const file = zip.subarray(0, zip.length - 5);
  let checks = 0;
  const read = async (start: number, size: number) =>
    file.subarray(start, start + size);
  expect(
    await zipEntryShortfall(file.length, read, {
      maximumEntries: 1,
      checkpoint: () => {
        checks += 1;
      },
    }),
  ).toBeUndefined();
  expect(checks).toBe(4);
  await expect(
    zipEntryShortfall(file.length, read, {
      maximumEntries: 10,
      checkpoint: () => {
        throw new Error("cancelled");
      },
    }),
  ).rejects.toThrow("cancelled");
});

it("reads each record with at most one central directory header of bytes", async () => {
  const zip = await zipArchive(false, { payload: "z".repeat(70_000) });
  const file = zip.subarray(0, zip.length - 3);
  const lengths: number[] = [];
  const shortfall = await zipEntryShortfall(
    file.length,
    async (start, size) => {
      lengths.push(size);
      return file.subarray(start, start + size);
    },
    { maximumEntries: 10, checkpoint: () => undefined },
  );
  expect(shortfall?.field).toBe("directory");
  expect(Math.max(...lengths)).toBeLessThanOrEqual(46);
});

it("reports a cut end record when the member limit equals the member count", async () => {
  const zip = await zipArchive(false);
  const file = zip.subarray(0, zip.length - 5);
  const shortfall = await zipEntryShortfall(
    file.length,
    async (start, size) => file.subarray(start, start + size),
    { maximumEntries: 2, checkpoint: () => undefined },
  );
  expect(shortfall).toEqual({
    detail: `ZIP EOCD record at offset ${String(zip.length - 22)} needs 22 bytes; 17 remain`,
    offset: zip.length - 22,
    field: "directory",
    extent: { availableBytes: 17, requiredBytes: 22 },
  });
});
