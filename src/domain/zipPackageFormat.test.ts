import { expect, it } from "vitest";

import { createSingleEntryZip } from "../../tests/fixtures/zipNames.js";
import { hasTrailingZipArchive } from "./zipPackageFormat.js";

const prefix = Buffer.from("prefix");
const probe = (archive: Buffer) => {
  const file = Buffer.concat([prefix, archive]);
  return hasTrailingZipArchive(file.length, async (start, length) =>
    file.subarray(start, start + length),
  );
};

it("requires the first trailing ZIP directory record and its local header to fit their regions", async () => {
  const zip = await createSingleEntryZip("a.txt", "hello");
  const directoryBytes = zip.readUInt32LE(zip.length - 22 + 12);
  const directory = zip.readUInt32LE(zip.length - 22 + 16);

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

const diskArchive = (
  diskStart: number,
  extra: Buffer,
  wideFields = false,
): Buffer => {
  const name = Buffer.from("a");
  const local = Buffer.alloc(30 + name.length);
  local.writeUInt32LE(0x04034b50);
  const version = extra.length > 0 ? 45 : 20;
  local.writeUInt16LE(version, 4);
  local.writeUInt16LE(name.length, 26);
  name.copy(local, 30);
  const central = Buffer.alloc(46 + name.length + extra.length);
  central.writeUInt32LE(0x02014b50);
  central.writeUInt16LE(version, 6);
  central.writeUInt16LE(name.length, 28);
  central.writeUInt16LE(extra.length, 30);
  central.writeUInt16LE(diskStart, 34);
  if (wideFields) {
    central.fill(0xff, 20, 28);
    central.writeUInt32LE(0xffffffff, 42);
  }
  name.copy(central, 46);
  extra.copy(central, 46 + name.length);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(1, 8);
  end.writeUInt16LE(1, 10);
  end.writeUInt32LE(central.length, 12);
  end.writeUInt32LE(local.length + (wideFields ? prefix.length : 0), 16);
  return Buffer.concat([local, central, end]);
};

it.each([
  ["a local disk", 0, Buffer.alloc(0), true],
  ["a foreign disk", 1, Buffer.alloc(0), false],
  ["a missing ZIP64 disk", 0xffff, Buffer.alloc(0), false],
  ["a truncated ZIP64 disk", 0xffff, Buffer.from([1, 0, 4, 0, 0, 0]), false],
  [
    "a short disk inside a complete ZIP64 field",
    0xffff,
    Buffer.from([1, 0, 3, 0, 0, 0, 0, 0, 0xff, 0, 0]),
    false,
  ],
  [
    "a foreign ZIP64 disk",
    0xffff,
    Buffer.from([1, 0, 4, 0, 1, 0, 0, 0]),
    false,
  ],
  ["a local ZIP64 disk", 0xffff, Buffer.from([1, 0, 4, 0, 0, 0, 0, 0]), true],
] as const)(
  "checks the first trailing ZIP entry with %s",
  async (_label, diskStart, extra, expected) => {
    expect(await probe(diskArchive(diskStart, extra))).toBe(expected);
  },
);

it.each([0, 0x10000])(
  "reads the full disk number %i after both ZIP64 sizes and the local offset",
  async (disk) => {
    const extra = Buffer.alloc(32);
    extra.writeUInt16LE(1);
    extra.writeUInt16LE(28, 2);
    extra.writeBigUInt64LE(BigInt(prefix.length), 20);
    extra.writeUInt32LE(disk, 28);
    expect(await probe(diskArchive(0xffff, extra, true))).toBe(disk === 0);
  },
);
