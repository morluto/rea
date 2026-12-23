import { writeFile } from "node:fs/promises";
import { join } from "node:path";

import { expect, it } from "vitest";

import { inventoryArtifact } from "../../fixtures/artifactInventory.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";

const PEF_HEADER_BYTES = 40;
const PEF_SECTION_HEADER_BYTES = 28;
const SECTION_KIND_CODE = 0;
const SECTION_KIND_CONSTANT = 3;
const SHARE_KIND_PROCESS = 1;
const NO_NAME_OFFSET = -1;

const buildPef = (
  gapBytes: number,
  trailingBytes = 0,
  secondSectionOffsetOverride?: number,
): Buffer => {
  const headerEnd = PEF_HEADER_BYTES + PEF_SECTION_HEADER_BYTES * 2;
  const sec0Data = Buffer.from([0x4e, 0x80, 0x00, 0x20]);
  const sec1Data = Buffer.from([1, 2, 3, 4, 5, 6]);
  const sec0Offset = headerEnd;
  const sec1Offset =
    secondSectionOffsetOverride ?? sec0Offset + sec0Data.length + gapBytes;

  const header = Buffer.alloc(PEF_HEADER_BYTES);
  header.write("Joy!peffpwpc", 0, "latin1");
  header.writeUInt32BE(1, 12);
  header.writeUInt16BE(2, 32);
  header.writeUInt16BE(1, 34);

  const s0 = Buffer.alloc(PEF_SECTION_HEADER_BYTES);
  s0.writeInt32BE(NO_NAME_OFFSET, 0);
  s0.writeUInt32BE(sec0Data.length, 8);
  s0.writeUInt32BE(sec0Data.length, 12);
  s0.writeUInt32BE(sec0Data.length, 16);
  s0.writeUInt32BE(sec0Offset, 20);
  s0.writeUInt8(SECTION_KIND_CODE, 24);
  s0.writeUInt8(SHARE_KIND_PROCESS, 25);

  const s1 = Buffer.alloc(PEF_SECTION_HEADER_BYTES);
  s1.writeInt32BE(NO_NAME_OFFSET, 0);
  s1.writeUInt32BE(sec1Data.length, 8);
  s1.writeUInt32BE(sec1Data.length, 12);
  s1.writeUInt32BE(sec1Data.length, 16);
  s1.writeUInt32BE(sec1Offset, 20);
  s1.writeUInt8(SECTION_KIND_CONSTANT, 24);
  s1.writeUInt8(SHARE_KIND_PROCESS, 25);

  return Buffer.concat([
    header,
    s0,
    s1,
    sec0Data,
    Buffer.alloc(gapBytes, 0xaa),
    sec1Data,
    Buffer.alloc(trailingBytes, 0xbb),
  ]);
};

const inspectOnDisk = async (name: string, bytes: Buffer) => {
  const root = await createTestTempDirectory("rea-pef-gap-");
  const path = join(root, name);
  await writeFile(path, bytes);
  return inventoryArtifact(path);
};

it("keeps a contiguous PEF container complete on disk", async () => {
  const result = await inspectOnDisk("contiguous.pef", buildPef(0));
  expect(result.coverage.status).toBe("complete");
  expect(
    result.limitations.some((line) => line.includes("not exposed as entries")),
  ).toBe(false);
});

it("reports an interior gap between PEF sections as unknown coverage", async () => {
  const result = await inspectOnDisk("gapped.pef", buildPef(64));
  expect(result.coverage.status).toBe("unknown");
  expect(result.limitations).toContain(
    "64 byte(s) in 1 range(s), starting at offset 100, lie outside the PEF header and section data and were not exposed as entries.",
  );
});

it("preserves the trailing-bytes message when only trailing bytes are unexposed", async () => {
  const result = await inspectOnDisk("trailing.pef", buildPef(0, 12));
  expect(result.coverage.status).toBe("unknown");
  expect(result.limitations).toContain(
    "12 byte(s) after the PEF header and section data, starting at offset 106, were not exposed as entries.",
  );
});

it("clips out-of-bounds section offsets to file length before counting unexposed bytes", async () => {
  const result = await inspectOnDisk("past-eof.pef", buildPef(0, 0, 1000));
  expect(result.coverage.status).toBe("unknown");
  expect(result.limitations).toContain(
    "6 byte(s) after the PEF header and section data, starting at offset 100, were not exposed as entries.",
  );
});
