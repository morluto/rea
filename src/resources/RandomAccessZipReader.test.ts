import { expect, it } from "vitest";
import { bufferByteSource } from "../domain/byteSource.js";
import { RandomAccessZipReader } from "./RandomAccessZipReader.js";

it("keeps ZIP source EOF clamping distinct from an out-of-range offset", async () => {
  const reader = new RandomAccessZipReader(
    bufferByteSource(Buffer.from([1, 2, 3, 4])),
    "/sample.zip",
  );
  expect(
    Buffer.from(await reader.readUint8Array(2, 4)).equals(Buffer.from([3, 4])),
  ).toBe(true);
  expect(await reader.readUint8Array(4, 4)).toHaveLength(0);
  await expect(reader.readUint8Array(5, 1)).rejects.toMatchObject({
    reason: "malformed",
    message:
      "ZIP archive is malformed: read at 5 extends beyond the 4-byte archive",
    parseFailure: { kind: "malformed", format: "zip" },
  });
});

it("keeps a short admitted source read as an integrity failure", async () => {
  const reader = new RandomAccessZipReader(
    { size: 4, readRange: async () => Buffer.from([1]) },
    "/sample.zip",
  );
  await expect(reader.readUint8Array(0, 4)).rejects.toMatchObject({
    reason: "integrity",
    integrityCheck: "read-coverage",
  });
});
