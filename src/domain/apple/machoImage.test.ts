import { expect, it } from "vitest";
import { bufferByteSource } from "../byteSource.js";
import { LC } from "./machoLoadCommandCodes.js";
import { readMachoImage, readMachoImageFromReader } from "./machoImage.js";

const MAGICS = [
  { magic: 0xfeedface, bits: 32, headerSize: 28 },
  { magic: 0xfeedfacf, bits: 64, headerSize: 32 },
  { magic: 0xcefaedfe, bits: 32, headerSize: 28 },
  { magic: 0xcffaedfe, bits: 64, headerSize: 32 },
] as const;

const expected = (bits: number, headerSize: number, size: number) => {
  const message = `truncated Mach-O header: a ${bits}-bit header needs ${headerSize} bytes; the file has ${size}`;
  return {
    message,
    failure: {
      kind: "truncated",
      format: "macho",
      field: "header",
      offset: 0,
      detail: message,
      extent: { availableBytes: size, requiredBytes: headerSize },
    },
  };
};

it.each(MAGICS)(
  "reports a $bits-bit thin image cut to four bytes as truncated",
  ({ magic, bits, headerSize }) => {
    const bytes = Buffer.alloc(4);
    bytes.writeUInt32BE(magic);
    expect(() => readMachoImage(bytes)).toThrow(
      expect.objectContaining(expected(bits, headerSize, 4)),
    );
  },
);

it.each(MAGICS)(
  "reports a $bits-bit thin image cut before its header from a reader as truncated",
  async ({ magic, bits, headerSize }) => {
    const bytes = Buffer.alloc(headerSize - 1);
    bytes.writeUInt32BE(magic);
    await expect(
      readMachoImageFromReader(bufferByteSource(bytes)),
    ).rejects.toMatchObject(expected(bits, headerSize, headerSize - 1));
  },
);

it.each(MAGICS)(
  "keeps a complete $bits-bit segment command with an invalid cmdsize separate from a cut file ($magic)",
  async ({ magic, bits, headerSize }) => {
    const little = magic === 0xcefaedfe || magic === 0xcffaedfe;
    const wide = bits === 64;
    const commandSize = 8;
    const image = Buffer.alloc(headerSize + commandSize);
    image.writeUInt32BE(magic);
    const fields = new DataView(
      image.buffer,
      image.byteOffset,
      image.byteLength,
    );
    fields.setUint32(16, 1, little);
    fields.setUint32(20, commandSize, little);
    fields.setUint32(headerSize, wide ? LC.SEGMENT_64 : LC.SEGMENT, little);
    fields.setUint32(headerSize + 4, commandSize, little);
    const malformed = {
      failure: {
        kind: "malformed",
        format: "macho",
        field: "cmdsize",
        offset: headerSize + 4,
      },
    };
    expect(() => readMachoImage(image)).toThrow(
      expect.objectContaining({
        failure: expect.objectContaining(malformed.failure),
      }),
    );
    await expect(
      readMachoImageFromReader(bufferByteSource(image)),
    ).rejects.toMatchObject(malformed);
    await expect(
      readMachoImageFromReader(bufferByteSource(image.subarray(0, -1))),
    ).rejects.toMatchObject({
      failure: {
        kind: "truncated",
        field: "Mach-O load commands",
        offset: headerSize,
      },
    });
  },
);

it("distinguishes a missing Mach-O section tail from an undersized command", async () => {
  const headerSize = 32;
  const segmentSize = 72;
  const commandSize = segmentSize + 80;
  const image = Buffer.alloc(headerSize + commandSize);
  image.writeUInt32LE(0xfeedfacf);
  image.writeUInt32LE(1, 16);
  image.writeUInt32LE(commandSize, 20);
  image.writeUInt32LE(0x19, headerSize);
  image.writeUInt32LE(commandSize, headerSize + 4);
  image.writeUInt32LE(1, headerSize + 64);
  expect(readMachoImage(image).sections).toHaveLength(1);

  const cut = image.subarray(0, -1);
  await expect(
    readMachoImageFromReader(bufferByteSource(cut)),
  ).rejects.toMatchObject({
    failure: { kind: "truncated", field: "Mach-O load commands" },
  });

  image.writeUInt32LE(commandSize - 8, 20);
  image.writeUInt32LE(commandSize - 8, headerSize + 4);
  await expect(
    readMachoImageFromReader(bufferByteSource(image)),
  ).rejects.toMatchObject({
    failure: { kind: "malformed" },
  });
});
