import { TextReader, Uint8ArrayWriter, ZipWriter } from "@zip.js/zip.js";
import { expect, it } from "vitest";

import { hasTrailingZipArchive } from "./zipPackageFormat.js";

it("requires the first trailing ZIP directory record and its local header to fit their regions", async () => {
  const writer = new ZipWriter(new Uint8ArrayWriter());
  await writer.add("a.txt", new TextReader("hello"));
  const zip = Buffer.from(await writer.close());
  const prefix = Buffer.from("#!/bin/sh\nexit 0\n");
  const directoryBytes = zip.readUInt32LE(zip.length - 22 + 12);
  const directory = zip.readUInt32LE(zip.length - 22 + 16);
  const probe = async (archive: Buffer) => {
    const file = Buffer.concat([prefix, archive]);
    return hasTrailingZipArchive(file.length, async (start, length) =>
      file.subarray(start, start + length),
    );
  };

  const overlappingFixedHeader = Buffer.from(zip);
  overlappingFixedHeader.writeUInt32LE(0x04034b50, directory - 4);
  overlappingFixedHeader.writeUInt32LE(directory - 4, directory + 42);
  const overlappingExtraField = Buffer.from(zip);
  overlappingExtraField.writeUInt16LE(directory, 28);
  const overlappingComment = Buffer.from(zip);
  overlappingComment.writeUInt16LE(directoryBytes, directory + 32);

  expect(await probe(zip)).toBe(true);
  expect(await probe(overlappingFixedHeader)).toBe(false);
  expect(await probe(overlappingExtraField)).toBe(false);
  expect(await probe(overlappingComment)).toBe(false);
});

const diskArchive = (diskStart: number, extra: Buffer): Buffer => {
  const name = Buffer.from("a");
  const local = Buffer.alloc(30 + name.length);
  local.writeUInt32LE(0x04034b50);
  local.writeUInt16LE(20, 4);
  local.writeUInt16LE(name.length, 26);
  name.copy(local, 30);
  const central = Buffer.alloc(46 + name.length + extra.length);
  central.writeUInt32LE(0x02014b50);
  central.writeUInt16LE(20, 6);
  central.writeUInt16LE(name.length, 28);
  central.writeUInt16LE(extra.length, 30);
  central.writeUInt16LE(diskStart, 34);
  name.copy(central, 46);
  extra.copy(central, 46 + name.length);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(1, 8);
  end.writeUInt16LE(1, 10);
  end.writeUInt32LE(central.length, 12);
  end.writeUInt32LE(local.length, 16);
  return Buffer.concat([Buffer.from("#!/bin/sh\n"), local, central, end]);
};

it.each([
  ["a local disk", 0, Buffer.alloc(0), true],
  ["a foreign disk", 1, Buffer.alloc(0), false],
  ["a missing ZIP64 disk", 0xffff, Buffer.alloc(0), false],
  ["a truncated ZIP64 disk", 0xffff, Buffer.from([1, 0, 4, 0, 0, 0]), false],
  ["a local ZIP64 disk", 0xffff, Buffer.from([1, 0, 4, 0, 0, 0, 0, 0]), true],
] as const)(
  "rejects trailing ZIP entries that declare %s",
  async (_label, diskStart, extra, expected) => {
    const file = diskArchive(diskStart, extra);
    expect(
      await hasTrailingZipArchive(file.length, async (start, length) =>
        file.subarray(start, start + length),
      ),
    ).toBe(expected);
  },
);
