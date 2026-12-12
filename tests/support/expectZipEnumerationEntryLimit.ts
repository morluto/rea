import { ZipReader } from "@zip.js/zip.js";
import { expect, vi } from "vitest";
import { ParseFailureError } from "../../src/domain/parseFailure.js";

export const expectZipEnumerationEntryLimit = async (
  bytes: Uint8Array,
  parse: (maxEntries: number) => Promise<unknown>,
): Promise<void> => {
  const maximum = 2;
  // The end-of-central-directory record declares the archive's entry total.
  const packed = Buffer.from(bytes);
  const declared = packed.readUInt16LE(
    packed.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06])) + 10,
  );
  expect(declared).toBeGreaterThan(20);
  const original = ZipReader.prototype.getEntriesGenerator;
  let yielded = 0;
  const enumeration = vi
    .spyOn(ZipReader.prototype, "getEntriesGenerator")
    .mockImplementation(async function* (this: ZipReader<unknown>, options) {
      for await (const entry of original.call(this, options)) {
        yielded += 1;
        yield entry;
      }
      return true;
    });
  try {
    await expect(parse(maximum)).rejects.toMatchObject({
      constructor: ParseFailureError,
      failure: {
        kind: "limit",
        limit: { name: "max_entries", maximum, required: declared },
      },
    });
    expect(yielded).toBe(maximum + 1);
  } finally {
    enumeration.mockRestore();
  }
};
