import {
  Reader,
  TextReader,
  Uint8ArrayReader,
  Uint8ArrayWriter,
  ZipReader,
  ZipWriter,
} from "@zip.js/zip.js";
import { expect, it } from "vitest";
import { Zip64TailReader } from "../resources/Zip64TailReader.js";
import { optionalZip64Archive } from "../../tests/fixtures/optionalZip64.js";
import { zip64LeadingBytes } from "../../tests/fixtures/zip64LeadingBytes.js";

const archive = async () => {
  const writer = new ZipWriter(new Uint8ArrayWriter());
  await writer.add("a.txt", new TextReader("alpha\n"), { level: 0 });
  await writer.add("b.txt", new TextReader("bravo\n"), { level: 0 });
  return writer.close();
};

it.each([75, 76, 77])(
  "reads all members when the first CEN is %i bytes",
  async (firstRecordBytes) => {
    for (const comment of [
      Buffer.alloc(0),
      Buffer.from("archive comment"),
      Buffer.alloc(0xffff, 0x61),
    ]) {
      for (const extensionBytes of [0, 6]) {
        const fixture = optionalZip64Archive(await archive(), {
          firstRecordBytes,
          comment,
          extensionBytes,
        });
        const original = Buffer.from(fixture.bytes);
        const reader = new ZipReader(
          new Zip64TailReader(new Uint8ArrayReader(fixture.bytes)),
        );
        try {
          const entries = await reader.getEntries();
          const secondLocal = original.indexOf(
            Buffer.from([0x50, 0x4b, 0x03, 0x04]),
            4,
          );
          expect(entries.map((e) => [e.filename, e.offset])).toEqual([
            ["a.txt", 0],
            ["b.txt", secondLocal],
          ]);
          for (const [index, entry] of entries.entries()) {
            if (entry.directory) throw new Error("Expected a file entry");
            expect(
              Buffer.from(
                await entry.getData(new Uint8ArrayWriter(), {
                  checkSignature: true,
                }),
              ).toString(),
            ).toBe(["alpha\n", "bravo\n"][index]);
          }
          expect(reader.directoryOffset).toBe(fixture.directory);
        } finally {
          await reader.close();
        }
        expect(Buffer.compare(fixture.bytes, original)).toBe(0);
      }
    }
  },
);

it("copies borrowed ranges before setting the equivalent sentinel, including partial reads", async () => {
  const fixture = optionalZip64Archive(await archive(), {
    firstRecordBytes: 76,
  });
  const original = Buffer.from(fixture.bytes);
  class BorrowedReader extends Reader<Uint8Array> {
    constructor() {
      super(fixture.bytes);
      this.size = fixture.bytes.length;
    }
    override readUint8Array(index: number, length: number) {
      return fixture.bytes.subarray(index, index + length);
    }
  }
  const reader = new Zip64TailReader(new BorrowedReader());
  const expected = Buffer.from(original);
  expected.writeUInt32LE(0xffffffff, fixture.end + 16);
  for (const length of [1, 3, 4, 7, expected.length]) {
    const chunks: Uint8Array[] = [];
    for (let at = 0; at < expected.length; at += length)
      chunks.push(await reader.readUint8Array(at, length));
    expect(Buffer.compare(Buffer.concat(chunks), expected)).toBe(0);
    expect(Buffer.compare(fixture.bytes, original)).toBe(0);
  }
});

const neighbors = [
  ["classic disk", "end", 4, 1, 2],
  ["classic directory disk", "end", 6, 1, 2],
  ["classic count on disk", "end", 8, 1, 2],
  ["classic total count", "end", 10, 1, 2],
  ["classic count sentinel", "end", 10, 0xffff, 2],
  ["classic size sentinel", "end", 12, 0xffffffff, 4],
  ["classic offset sentinel", "end", 16, 0xffffffff, 4],
  ["locator signature", "locator", 0, 0, 4],
  ["locator disk", "locator", 4, 1, 4],
  ["locator disk count", "locator", 16, 2, 4],
  ["locator offset beyond record", "locator", 8, 0xffffffff, 4],
  ["record signature", "record", 0, 0, 4],
  ["record too short", "record", 4, 43, 4],
  ["record extent beyond locator", "record", 4, 45, 4],
  ["record disk", "record", 16, 1, 4],
  ["record directory disk", "record", 20, 1, 4],
  ["record count on disk", "record", 24, 1, 4],
  ["record total count", "record", 32, 1, 4],
  ["record directory size", "record", 40, 1, 4],
  ["record directory offset", "record", 48, 1, 4],
] as const;

it.each(neighbors)(
  "leaves a conflicting %s to the existing ZIP validator",
  async (_name, part, relative, value, width) => {
    const fixture = optionalZip64Archive(await archive(), {
      firstRecordBytes: 76,
    });
    if (width === 2)
      fixture.bytes.writeUInt16LE(value, fixture[part] + relative);
    else fixture.bytes.writeUInt32LE(value, fixture[part] + relative);
    const reader = new Zip64TailReader(new Uint8ArrayReader(fixture.bytes));
    expect(
      Buffer.compare(
        Buffer.from(await reader.readUint8Array(0, fixture.bytes.length)),
        fixture.bytes,
      ),
    ).toBe(0);
  },
);

it("leaves classic, required ZIP64, truncated and appended carriers unchanged", async () => {
  const classic = Buffer.from(await archive());
  const optional = optionalZip64Archive(classic, {
    firstRecordBytes: 76,
  }).bytes;
  const required = (await zip64LeadingBytes({ prefix: Buffer.alloc(0) })).bytes;
  for (const bytes of [
    classic,
    required,
    optional.subarray(0, optional.length - 1),
    Buffer.concat([optional, Buffer.from("suffix")]),
  ]) {
    const reader = new Zip64TailReader(new Uint8ArrayReader(bytes));
    expect(
      Buffer.compare(
        Buffer.from(await reader.readUint8Array(0, bytes.length)),
        bytes,
      ),
    ).toBe(0);
  }
});

it("does not claim a record ending before its locator or a directory ending before its record", async () => {
  const early = optionalZip64Archive(await archive(), { extensionBytes: 6 });
  early.bytes.writeBigUInt64LE(44n, early.record + 4);
  const gap = optionalZip64Archive(await archive());
  const bytes = Buffer.concat([
    gap.bytes.subarray(0, gap.record),
    Buffer.from([0]),
    gap.bytes.subarray(gap.record),
  ]);
  bytes.writeBigUInt64LE(BigInt(gap.record + 1), gap.locator + 1 + 8);
  for (const source of [early.bytes, bytes]) {
    const reader = new Zip64TailReader(new Uint8ArrayReader(source));
    expect(
      Buffer.compare(
        Buffer.from(await reader.readUint8Array(0, source.length)),
        source,
      ),
    ).toBe(0);
  }
});

it("keeps an empty archive unchanged within its archive-sized metadata read budget", async () => {
  const writer = new ZipWriter(new Uint8ArrayWriter());
  const { bytes } = optionalZip64Archive(await writer.close());
  class SmallReads extends Reader<Uint8Array> {
    constructor() {
      super(bytes);
      this.size = bytes.length;
    }
    override readUint8Array(index: number, length: number) {
      if (length > bytes.length) throw new Error("Metadata budget exceeded");
      return bytes.subarray(index, index + length);
    }
  }
  const compatible = new Zip64TailReader(new SmallReads());
  const reader = new ZipReader(compatible);
  try {
    expect(await reader.getEntries()).toEqual([]);
    expect(
      Buffer.compare(
        Buffer.from(await compatible.readUint8Array(0, bytes.length)),
        bytes,
      ),
    ).toBe(0);
  } finally {
    await reader.close();
  }
});

it("does not probe negative or out-of-file offsets for incomplete ZIP64 candidates", async () => {
  const early = Buffer.alloc(98);
  early.writeUInt32LE(0x06054b50);
  early.writeUInt16LE(1, 8);
  early.writeUInt16LE(1, 10);
  early.writeUInt16LE(76, 20);
  const distant = optionalZip64Archive(await archive());
  distant.bytes.writeBigUInt64LE(
    BigInt(distant.bytes.length + 1),
    distant.locator + 8,
  );
  for (const bytes of [
    Buffer.alloc(0),
    Buffer.alloc(1),
    Buffer.alloc(21),
    early,
    distant.bytes,
  ]) {
    class ExtentReader extends Reader<Uint8Array> {
      constructor() {
        super(bytes);
        this.size = bytes.length;
      }
      override readUint8Array(index: number, length: number) {
        if (index < 0 || index > this.size || length < 0)
          throw new Error("Probe exceeds the admitted source extent");
        return bytes.subarray(index, index + length);
      }
    }
    const reader = new Zip64TailReader(new ExtentReader());
    expect(
      Buffer.compare(
        Buffer.from(await reader.readUint8Array(0, bytes.length)),
        bytes,
      ),
    ).toBe(0);
  }
});

it("does not normalize matching but split entry counts or a ZIP64-required count", async () => {
  const split = optionalZip64Archive(await archive());
  split.bytes.writeUInt16LE(1, split.end + 8);
  split.bytes.writeBigUInt64LE(1n, split.record + 24);
  const required = optionalZip64Archive(await archive());
  required.bytes.writeUInt16LE(0xffff, required.end + 8);
  required.bytes.writeUInt16LE(0xffff, required.end + 10);
  required.bytes.writeBigUInt64LE(0xffffn, required.record + 24);
  required.bytes.writeBigUInt64LE(0xffffn, required.record + 32);
  for (const bytes of [split.bytes, required.bytes]) {
    const reader = new Zip64TailReader(new Uint8ArrayReader(bytes));
    expect(
      Buffer.compare(
        Buffer.from(await reader.readUint8Array(0, bytes.length)),
        bytes,
      ),
    ).toBe(0);
  }
});

it("leaves contradictory directory fields unchanged even when their CEN extents fit", async () => {
  const short = optionalZip64Archive(await archive(), { firstRecordBytes: 76 });
  short.bytes.writeUInt32LE(
    short.bytes.readUInt32LE(short.end + 12) - 1,
    short.end + 12,
  );
  const shifted = optionalZip64Archive(await archive(), {
    firstRecordBytes: 76,
  });
  shifted.bytes.writeUInt32LE(shifted.directory + 76, shifted.end + 16);
  for (const bytes of [short.bytes, shifted.bytes]) {
    const reader = new Zip64TailReader(new Uint8ArrayReader(bytes));
    expect(
      Buffer.compare(
        Buffer.from(await reader.readUint8Array(0, bytes.length)),
        bytes,
      ),
    ).toBe(0);
  }
});

it.each([
  ["a ZIP64 size marker", 0, 0xffffffff],
  ["a ZIP64 entry count", 0xffff, 0],
  ["an empty directory", 0, 0],
  ["a directory with no central header", 1, 46],
] as const)(
  "reads the real ZIP64 directory when a comment claims %s",
  async (_, count, size) => {
    const fixture = optionalZip64Archive(await archive(), {
      firstRecordBytes: 76,
      comment: Buffer.alloc(22),
    });
    const comment = fixture.bytes.subarray(-22);
    comment.writeUInt32LE(0x06054b50);
    comment.writeUInt16LE(count, 8);
    comment.writeUInt16LE(count, 10);
    comment.writeUInt32LE(size, 12);
    if (count === 1)
      comment.writeUInt32LE(fixture.bytes.length - comment.length - size, 16);
    const reader = new ZipReader(
      new Zip64TailReader(new Uint8ArrayReader(fixture.bytes)),
    );
    try {
      expect(
        (await reader.getEntries()).map((entry) => entry.filename),
      ).toEqual(["a.txt", "b.txt"]);
    } finally {
      await reader.close();
    }
  },
);

it("confirms an ordinary directory without loading the full comment window", async () => {
  const bytes = await archive();
  class HeaderReader extends Uint8ArrayReader {
    override readUint8Array(index: number, length: number) {
      if (length > 46) throw new Error("Expected only fixed header reads");
      return super.readUint8Array(index, length);
    }
  }
  const source = new HeaderReader(bytes);
  const reader = new Zip64TailReader(source);
  await reader.init();
  expect(await reader.readUint8Array(0, 4)).toEqual(bytes.subarray(0, 4));
});

it("joins asynchronous source initialization once across concurrent and repeated reads", async () => {
  const { bytes } = optionalZip64Archive(await archive());
  class AsyncSource extends Reader<undefined> {
    calls = 0;
    constructor() {
      super(undefined);
    }
    override async init() {
      this.calls += 1;
      await Promise.resolve();
      this.size = bytes.length;
    }
    override readUint8Array(index: number, length: number) {
      if (this.size === 0)
        throw new Error("Source was read before initialization");
      return bytes.subarray(index, index + length);
    }
  }
  const source = new AsyncSource();
  const reader = new Zip64TailReader(source);
  await Promise.all([
    reader.init(),
    reader.init(),
    reader.readUint8Array(0, 4),
  ]);
  expect(
    Buffer.compare(
      Buffer.from(await reader.readUint8Array(0, 4)),
      bytes.subarray(0, 4),
    ),
  ).toBe(0);
  expect(source.calls).toBe(1);
});
