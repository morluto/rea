/** Boundary tests for the shared Mach-O section-span reader. */
import { describe, expect, it } from "vitest";

import { machoNamedSectionSpans } from "./NuitkaContainerSpans.js";
import { NuitkaRangeReader } from "./NuitkaRangeReader.js";

const MACHO_HEADER_BYTES = 32;
const MACHO_SEGMENT_COMMAND_BYTES = 72;
const MACHO_SECTION_COMMAND_BYTES = 80;
const MACHO_LC_SEGMENT_64 = 0x19;

const writeSection = (
  bytes: Buffer,
  at: number,
  name: string,
  size: bigint,
  offset: number,
): void => {
  bytes.write(name, at, "ascii");
  bytes.write("__TEXT", at + 16, "ascii");
  bytes.writeBigUInt64LE(size, at + 40);
  bytes.writeUInt32LE(offset, at + 48);
};

/** One segment command whose cmdsize holds one section record; the second
 * `__const` record sits in the following command slot but outside the
 * segment's declared cmdsize. */
const borrowedSectionImage = (): Buffer => {
  const commandsSize =
    MACHO_SEGMENT_COMMAND_BYTES + MACHO_SECTION_COMMAND_BYTES * 2;
  const bytes = Buffer.alloc(MACHO_HEADER_BYTES + commandsSize + 8);
  bytes.writeUInt32LE(0xfeedfacf, 0);
  bytes.writeUInt32LE(0x0100000c, 4);
  bytes.writeUInt32LE(2, 12);
  bytes.writeUInt32LE(1, 16);
  bytes.writeUInt32LE(commandsSize, 20);
  bytes.writeUInt32LE(MACHO_LC_SEGMENT_64, MACHO_HEADER_BYTES);
  bytes.writeUInt32LE(
    MACHO_SEGMENT_COMMAND_BYTES + MACHO_SECTION_COMMAND_BYTES,
    MACHO_HEADER_BYTES + 4,
  );
  bytes.write("__TEXT", MACHO_HEADER_BYTES + 8, "ascii");
  bytes.writeBigUInt64LE(BigInt(bytes.length), MACHO_HEADER_BYTES + 32);
  bytes.writeBigUInt64LE(0n, MACHO_HEADER_BYTES + 40);
  bytes.writeBigUInt64LE(BigInt(bytes.length), MACHO_HEADER_BYTES + 48);
  // Two section records are declared but only one fits the command.
  bytes.writeUInt32LE(2, MACHO_HEADER_BYTES + 64);
  writeSection(
    bytes,
    MACHO_HEADER_BYTES + MACHO_SEGMENT_COMMAND_BYTES,
    "__other",
    0n,
    0,
  );
  const borrowedAt =
    MACHO_HEADER_BYTES +
    MACHO_SEGMENT_COMMAND_BYTES +
    MACHO_SECTION_COMMAND_BYTES;
  writeSection(bytes, borrowedAt, "__const", 8n, bytes.length - 8);
  return bytes;
};

describe("machoNamedSectionSpans admission", () => {
  it("does not let a section record borrow bytes beyond its command's cmdsize", () => {
    const image = borrowedSectionImage();
    const reader = new NuitkaRangeReader(image, image.length);

    const { spans } = machoNamedSectionSpans(
      image,
      reader,
      { offset: 0, size: image.length },
      ["__const"],
    );

    expect(spans).toEqual([]);
  });

  it("does not read sizeofcmds beyond its own fat slice", () => {
    const image = Buffer.alloc(1024);
    image.writeUInt32LE(0xfeedfacf, 0);
    image.writeUInt32LE(0x0100000c, 4);
    image.writeUInt32LE(2, 12);
    image.writeUInt32LE(1, 16);
    // A command table larger than the 256-byte slice but inside the file.
    image.writeUInt32LE(512, 20);
    image.writeUInt32LE(MACHO_LC_SEGMENT_64, MACHO_HEADER_BYTES);
    image.writeUInt32LE(MACHO_SEGMENT_COMMAND_BYTES, MACHO_HEADER_BYTES + 4);
    image.write("__TEXT", MACHO_HEADER_BYTES + 8, "ascii");
    image.writeUInt32LE(1, MACHO_HEADER_BYTES + 64);
    writeSection(
      image,
      MACHO_HEADER_BYTES + MACHO_SEGMENT_COMMAND_BYTES,
      "__const",
      8n,
      400,
    );
    const reader = new NuitkaRangeReader(image, image.length);

    const { spans } = machoNamedSectionSpans(
      image,
      reader,
      { offset: 0, size: 256 },
      ["__const"],
    );

    expect(spans).toEqual([]);
  });
});
