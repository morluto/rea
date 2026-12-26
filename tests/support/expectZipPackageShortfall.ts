import { expect } from "vitest";
import { zipArchive } from "../../src/domain/desktop/zipArchive.fixture.js";

export const expectZipPackageShortfall = async (
  format: string,
  parse: (bytes: Uint8Array) => Promise<unknown>,
): Promise<void> => {
  const bytes = zipArchive([{ name: "demo.py", data: "abcdefgh", method: 0 }]);
  await expect(parse(bytes.subarray(0, 40))).rejects.toMatchObject({
    failure: {
      kind: "truncated",
      format,
      offset: 0,
      field: "data",
      extent: { availableBytes: 40, requiredBytes: 45 },
    },
  });
  await expect(parse(bytes.subarray(0, 45))).rejects.toMatchObject({
    failure: { kind: "malformed", format },
  });
  await expect(parse(bytes.subarray(0, 60))).rejects.toMatchObject({
    failure: {
      kind: "truncated",
      format,
      offset: 45,
      field: "directory",
      extent: { availableBytes: 15, requiredBytes: 46 },
    },
  });
  const deferred = zipArchive([
    { name: "demo.py", data: "abcdefgh", method: 0, flags: 0x08 },
  ]);
  await expect(parse(deferred.subarray(0, 40))).rejects.toMatchObject({
    failure: { kind: "truncated", format, offset: 0, field: "data" },
  });
};
