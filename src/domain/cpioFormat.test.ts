import { expect, it } from "vitest";
import {
  cpioAligned,
  cpioFileType,
  CPIO_NEWC_HEADER_BYTES,
  hasCpioNewcHeader,
  readCpioNewcHeader,
} from "./cpioFormat.js";
import { cpioRecord, CPIO_MODES } from "./cpioFormat.fixture.js";

it("parses every newc header field as stored hexadecimal", () => {
  const record = cpioRecord({
    name: "bin/sh",
    mode: CPIO_MODES.executable,
    data: "#!",
    ino: 0x1234,
    nlink: 2,
    mtime: 0x6543210f,
    devMajor: 8,
    devMinor: 1,
    rdevMajor: 0xa,
    rdevMinor: 0xb,
    check: 0xdeadbeef,
    magic: "070702",
  });
  expect(
    readCpioNewcHeader(record.subarray(0, CPIO_NEWC_HEADER_BYTES)),
  ).toEqual({
    ok: true,
    value: {
      variant: "crc",
      ino: 0x1234,
      mode: CPIO_MODES.executable,
      uid: 0,
      gid: 0,
      nlink: 2,
      mtime: 0x6543210f,
      filesize: 2,
      devmajor: 8,
      devminor: 1,
      rdevmajor: 0xa,
      rdevminor: 0xb,
      namesize: 7,
      check: 0xdeadbeef,
    },
  });
});

it("accepts lower-case digits and names the first field that is not hexadecimal", () => {
  const record = cpioRecord({ name: "a", mode: CPIO_MODES.file });
  const lower = Buffer.from(
    record.subarray(0, CPIO_NEWC_HEADER_BYTES).toString("latin1").toLowerCase(),
    "latin1",
  );
  expect(readCpioNewcHeader(lower).ok).toBe(true);
  const broken = Buffer.from(record.subarray(0, CPIO_NEWC_HEADER_BYTES));
  // The fifth field after the magic is nlink.
  broken.write("0000000G", 6 + 4 * 8, "latin1");
  expect(readCpioNewcHeader(broken)).toEqual({ ok: false, error: "nlink" });
  expect(readCpioNewcHeader(broken.subarray(0, 100))).toEqual({
    ok: false,
    error: "magic",
  });
});

it.each([
  ["070701", true],
  ["070702", true],
  ["070707", false],
  ["07070", false],
  ["\x1f\x8b\x08", false],
])("recognizes the %s magic on its own", (magic, expected) => {
  expect(hasCpioNewcHeader(Buffer.from(magic, "latin1"))).toBe(expected);
});

it("refuses a newc magic followed by bytes that are not header digits", () => {
  expect(hasCpioNewcHeader(Buffer.from("07070100000001 ", "latin1"))).toBe(
    false,
  );
  expect(
    hasCpioNewcHeader(cpioRecord({ name: "a", mode: CPIO_MODES.file })),
  ).toBe(true);
});

it("pads names and data to four-byte boundaries", () => {
  expect([0, 1, 2, 3, 4, 5].map(cpioAligned)).toEqual([0, 4, 4, 4, 4, 8]);
  // 110 header bytes + "ab\0" end at 113; data starts at 116.
  const record = cpioRecord({ name: "ab", mode: CPIO_MODES.file, data: "x" });
  expect(record.length).toBe(120);
  expect(record.subarray(116, 117).toString()).toBe("x");
});

it.each([
  [CPIO_MODES.file, "file"],
  [CPIO_MODES.directory, "directory"],
  [CPIO_MODES.symlink, "symlink"],
  [CPIO_MODES.characterDevice, "character-device"],
  [0o060600, "block-device"],
  [CPIO_MODES.fifo, "fifo"],
  [0o140755, "socket"],
  [0o644, "unknown"],
] as const)("reads mode %o as %s", (mode, type) => {
  expect(cpioFileType(mode)).toBe(type);
});
