import { TextReader, Uint8ArrayWriter, ZipWriter } from "@zip.js/zip.js";
import { expect, it } from "vitest";

import { zipEntryShortfall } from "./zipEntryShortfall.js";

const zipArchive = async (
  options: { readonly comment?: string; readonly payload?: string } = {},
) => {
  const writer = new ZipWriter(new Uint8ArrayWriter(), {
    dataDescriptor: false,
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
    { maximumEntries: 1000, windowBytes: 64, checkpoint: () => undefined },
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
  const zip = await zipArchive();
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

const deferredArchive = async (
  options: { readonly zip64?: boolean; readonly level?: number } = {},
) => {
  const writer = new ZipWriter(new Uint8ArrayWriter(), {
    dataDescriptor: true,
    level: options.level ?? 0,
    zip64: options.zip64 ?? false,
  });
  await writer.add("a.txt", new TextReader("PK\u0007\u0008".repeat(40)));
  await writer.add("empty.txt", new TextReader(""));
  await writer.add("b.txt", new TextReader("world!"));
  return Buffer.from(await writer.close());
};

const deferredEntryEnds = (zip: Buffer): number[] => {
  const starts: number[] = [];
  const directory = zip.indexOf(Buffer.from("PK\u0001\u0002"));
  for (
    let offset = directory;
    offset !== -1;
    offset = zip.indexOf(Buffer.from("PK\u0001\u0002"), offset + 1)
  )
    starts.push(zip.readUInt32LE(offset + 42));
  return [...starts.slice(1), directory];
};

it.each([
  ["stored entries", {}, [0]],
  ["deflated entries, one of them empty", { level: 6 }, [0]],
  [
    "64-bit descriptors, which match a complete 32-bit one 8 bytes early",
    { zip64: true },
    [8, 0],
  ],
])(
  "reports a cut ZIP whose sizes follow the data as truncated, except at an entry boundary: %s",
  async (_label, options, undecidedBefore) => {
    const zip = await deferredArchive(options);
    const boundaries = deferredEntryEnds(zip);
    expect(boundaries).toHaveLength(3);
    expect(await shortfallAt(zip, zip.length)).toBeUndefined();
    const undecided: number[] = [];
    for (let length = 30; length < zip.length; length += 1)
      if ((await shortfallAt(zip, length)) === undefined)
        undecided.push(length);
    expect(undecided).toEqual(
      boundaries.flatMap((end) => undecidedBefore.map((bytes) => end - bytes)),
    );
  },
);

it("states no required size for an entry whose data descriptor is missing", async () => {
  const zip = await deferredArchive();
  expect(await shortfallAt(zip, 100)).toEqual({
    detail:
      "ZIP entry at offset 0 declares its size in a data descriptor after its data; the file ends before that descriptor",
    offset: 0,
    field: "data",
  });
});

it("checks cancellation for every window it searches for a data descriptor", async () => {
  const file = (await deferredArchive()).subarray(0, 150);
  const windows: number[] = [];
  let checks = 0;
  await zipEntryShortfall(
    file.length,
    async (start, size) => {
      windows.push(size);
      return file.subarray(start, start + size);
    },
    {
      maximumEntries: 10,
      windowBytes: 64,
      checkpoint: () => {
        checks += 1;
      },
    },
  );
  expect(windows.length).toBeGreaterThan(2);
  expect(Math.max(...windows)).toBeLessThanOrEqual(64);
  expect(checks).toBe(windows.length);
});

it("requires the declared EOCD comment when the fixed end record fits", async () => {
  const zip = await zipArchive({ comment: "x".repeat(100) });
  const end = zip.length - 22 - 100;
  expect(await shortfallAt(zip, end + 27)).toEqual({
    detail: `ZIP EOCD record at offset ${String(end)} needs 122 bytes; 27 remain`,
    offset: end,
    field: "directory",
    extent: { availableBytes: 27, requiredBytes: 122 },
  });
});

it("reports a cut entry whose stored data holds a ZIP64 end signature", async () => {
  const zip = await zipArchive({
    payload: "PK\u0006\u0006" + "y".repeat(200),
  });
  const shortfall = await shortfallAt(zip, 150);
  expect(shortfall?.field).toBe("data");
  expect(shortfall?.offset).toBe(0);
});

it("stops without a verdict past the member limit's local, central and end records and checks cancellation per record", async () => {
  const zip = await zipArchive();
  const file = zip.subarray(0, zip.length - 5);
  let checks = 0;
  const read = async (start: number, size: number) =>
    file.subarray(start, start + size);
  expect(
    await zipEntryShortfall(file.length, read, {
      maximumEntries: 1,
      windowBytes: 64,
      checkpoint: () => {
        checks += 1;
      },
    }),
  ).toBeUndefined();
  expect(checks).toBe(4);
  await expect(
    zipEntryShortfall(file.length, read, {
      maximumEntries: 10,
      windowBytes: 64,
      checkpoint: () => {
        throw new Error("cancelled");
      },
    }),
  ).rejects.toThrow("cancelled");
});

it("reads each record with at most one central directory header of bytes", async () => {
  const zip = await zipArchive({ payload: "z".repeat(70_000) });
  const file = zip.subarray(0, zip.length - 3);
  const lengths: number[] = [];
  const shortfall = await zipEntryShortfall(
    file.length,
    async (start, size) => {
      lengths.push(size);
      return file.subarray(start, start + size);
    },
    { maximumEntries: 10, windowBytes: 64, checkpoint: () => undefined },
  );
  expect(shortfall?.field).toBe("directory");
  expect(Math.max(...lengths)).toBeLessThanOrEqual(46);
});

it("reports a cut end record when the member limit equals the member count", async () => {
  const zip = await zipArchive();
  const file = zip.subarray(0, zip.length - 5);
  const shortfall = await zipEntryShortfall(
    file.length,
    async (start, size) => file.subarray(start, start + size),
    { maximumEntries: 2, windowBytes: 64, checkpoint: () => undefined },
  );
  expect(shortfall).toEqual({
    detail: `ZIP EOCD record at offset ${String(zip.length - 22)} needs 22 bytes; 17 remain`,
    offset: zip.length - 22,
    field: "directory",
    extent: { availableBytes: 17, requiredBytes: 22 },
  });
});
