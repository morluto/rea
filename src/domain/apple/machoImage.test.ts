import { expect, it } from "vitest";
import { bufferByteSource } from "../byteSource.js";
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
