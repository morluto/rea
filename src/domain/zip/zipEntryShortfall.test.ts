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

const descriptorEntry = (
  data: Buffer,
  wide: boolean,
  signed = true,
): Buffer => {
  const local = Buffer.alloc(31);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt16LE(0x08, 6);
  local.writeUInt16LE(1, 26);
  local.write("a", 30);
  const descriptor = Buffer.alloc(wide ? 24 : 16);
  descriptor.writeUInt32LE(0x08074b50, 0);
  descriptor.writeUInt32LE(data.length, 8);
  descriptor.writeUInt32LE(data.length, wide ? 16 : 12);
  return Buffer.concat([local, data, descriptor.subarray(signed ? 0 : 4)]);
};

it.each([12, 20])(
  "keeps the entry boundary undetermined after %i zero bytes of stored data",
  async (length) => {
    const file = descriptorEntry(Buffer.alloc(80), length === 20, false);
    expect(await shortfallAt(file, 31 + length)).toMatchObject({
      offset: 0,
      field: "data",
    });
  },
);

it.each([
  [false, true],
  [true, true],
  [false, false],
  [true, false],
])(
  "finds a data descriptor at any distance from a window edge (ZIP64: %s, signed: %s)",
  async (wide, signed) => {
    for (let size = 1; size <= 130; size += 1) {
      const first = descriptorEntry(Buffer.alloc(size, 0x61), wide, signed);
      const zip = Buffer.concat([
        first,
        descriptorEntry(Buffer.alloc(200, 0x62), wide, signed),
      ]);
      expect(await shortfallAt(zip, first.length + 100)).toMatchObject({
        offset: first.length,
        field: "data",
      });
    }
  },
);

it("keeps searching when payload bytes only resemble a data descriptor", async () => {
  const lookalike = Buffer.concat([
    Buffer.from("PK\u0007\u0008"),
    Buffer.alloc(20),
    Buffer.alloc(200, 0x61),
  ]);
  const first = descriptorEntry(lookalike, false);
  const zip = Buffer.concat([
    first,
    descriptorEntry(Buffer.alloc(50, 0x62), false),
  ]);
  expect(await shortfallAt(zip, 150)).toMatchObject({
    offset: 0,
    field: "data",
  });
  expect(await shortfallAt(zip, first.length + 40)).toMatchObject({
    offset: first.length,
    field: "data",
  });
});

it("leaves an archive undecided when other bytes follow its last data descriptor", async () => {
  const file = Buffer.concat([
    descriptorEntry(Buffer.alloc(50, 0x61), false),
    Buffer.alloc(100, 0x2e),
  ]);
  expect(await shortfallAt(file, file.length)).toBeUndefined();
});

it.each([
  ["signed", false, true],
  ["signed ZIP64", true, true],
  ["unsigned", false, false],
  ["unsigned ZIP64", true, false],
])(
  "leaves complete entries with %s data descriptors undecided when only the end record is missing",
  async (_label, wide, signed) => {
    const first = descriptorEntry(Buffer.alloc(90, 0x61), wide, signed);
    const locals = Buffer.concat([
      first,
      descriptorEntry(Buffer.alloc(0), wide, signed),
      descriptorEntry(Buffer.alloc(70, 0x62), wide, signed),
    ]);
    const central = Buffer.alloc(47);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(1, 28);
    const damaged = Buffer.concat([
      locals,
      central,
      central,
      central,
      Buffer.alloc(22),
    ]);
    expect(await shortfallAt(first, first.length)).toBeUndefined();
    expect(await shortfallAt(locals, locals.length)).toBeUndefined();
    expect(await shortfallAt(damaged, damaged.length)).toBeUndefined();
    expect(await shortfallAt(locals, first.length - 1)).toMatchObject({
      offset: 0,
      field: "data",
    });
  },
);

it("states no required size for an entry whose data descriptor is missing", async () => {
  const zip = await deferredArchive();
  expect(await shortfallAt(zip, 100)).toEqual({
    detail:
      "ZIP end record is missing and no data descriptor was found for the entry at offset 0, so where that entry ends is undetermined",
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

it("requires the declared EOCD comment when an empty archive starts with the end record", async () => {
  const writer = new ZipWriter(new Uint8ArrayWriter(), {
    dataDescriptor: false,
    level: 0,
  });
  const zip = Buffer.from(
    await writer.close(new TextEncoder().encode("x".repeat(100))),
  );
  expect(zip.length).toBe(122);
  expect(await shortfallAt(zip, zip.length)).toBeUndefined();
  for (const length of [22, 25, 30, 121])
    expect(await shortfallAt(zip, length)).toEqual({
      detail: `ZIP EOCD record at offset 0 needs 122 bytes; ${String(length)} remain`,
      offset: 0,
      field: "directory",
      extent: { availableBytes: length, requiredBytes: 122 },
    });
});

it("requires the declared ZIP64 end record, locator and EOCD when an empty archive starts with the ZIP64 end record", async () => {
  const bytes = Buffer.alloc(22);
  bytes.writeUInt32LE(0x06064b50, 0);
  bytes.writeBigUInt64LE(44n, 4);
  expect(await shortfallAt(bytes, bytes.length)).toEqual({
    detail:
      "ZIP64 end of central directory at offset 0 needs 98 bytes; 22 remain",
    offset: 0,
    field: "directory",
    extent: { availableBytes: 22, requiredBytes: 98 },
  });
  bytes.writeBigUInt64LE(50n, 4);
  expect((await shortfallAt(bytes, bytes.length))?.extent).toEqual({
    availableBytes: 22,
    requiredBytes: 104,
  });
  bytes.writeBigUInt64LE(1n << 53n, 4);
  expect(await shortfallAt(bytes, bytes.length)).toBeUndefined();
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
