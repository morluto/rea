import { expect, it } from "vitest";

import {
  RP2040_FAMILY,
  UF2_FLAGS,
  patternBytes,
  uf2Block,
  uf2File,
  uf2Image,
} from "../domain/firmware/uf2.fixture.js";
import { createTestTempFile } from "../../tests/fixtures/temporaryDirectory.js";
import { scanCanonicalArtifactInventory } from "../../tests/fixtures/artifactInventory.js";

const APP = patternBytes(600, 5);
const TAIL = APP.subarray(512);
const REGION = {
  logical_path: "family-0xe48bff56/0x10000000-0x10000257.bin",
  format_metadata: { length: 600, block_count: 3 },
};

const inventory = async (blocks: readonly Uint8Array[]) =>
  scanCanonicalArtifactInventory(
    await createTestTempFile("rea-uf2-slack-", "firmware.uf2", uf2File(blocks)),
  );

const lastBlock = (payload: readonly number[], flags?: number): Uint8Array =>
  uf2Block({
    address: 0x1000_0200,
    payload,
    declaredSize: TAIL.length,
    blockNo: 2,
    numBlocks: 3,
    familyId: RP2040_FAMILY,
    ...(flags === undefined ? {} : { flags }),
  });

const regionOf = (snapshot: Awaited<ReturnType<typeof inventory>>): unknown =>
  snapshot.occurrences.find((row) => row.logical_path === REGION.logical_path);

it("reports nonzero bytes after a block payload as unknown coverage", async () => {
  const blocks = uf2Image(RP2040_FAMILY, 0x1000_0000, APP).slice(0, 2);
  const snapshot = await inventory([
    ...blocks,
    lastBlock([...TAIL, ...new Array<number>(16).fill(0x41)]),
  ]);

  expect(snapshot.coverage.status).toBe("unknown");
  expect(snapshot.limitations).toContain(
    "16 nonzero byte(s) in the data area of 1 UF2 block(s), the first at offset 1144, follow the declared payload and were not examined.",
  );
  expect(regionOf(snapshot)).toMatchObject(REGION);
});

it("keeps complete coverage when the data area after each payload is zero", async () => {
  const snapshot = await inventory(uf2Image(RP2040_FAMILY, 0x1000_0000, APP));

  expect(snapshot.coverage.status).toBe("complete");
  expect(snapshot.limitations.join(" ")).not.toContain("nonzero byte(s)");
  expect(regionOf(snapshot)).toMatchObject(REGION);
});

it("reports blocks with undefined flag bits as unknown coverage", async () => {
  const blocks = uf2Image(RP2040_FAMILY, 0x1000_0000, APP).slice(0, 2);
  const snapshot = await inventory([
    ...blocks,
    lastBlock([...TAIL], UF2_FLAGS.familyId | 0x0000_0002),
  ]);

  expect(snapshot.coverage.status).toBe("unknown");
  expect(snapshot.limitations).toContain(
    "1 UF2 block(s) set undefined flag bit(s) (0x00000002), the first is block 2 at byte offset 1024; their meaning is unknown.",
  );
  expect(regionOf(snapshot)).toMatchObject(REGION);
});

it("combines undefined flag bits across multiple blocks including bit 31", async () => {
  const blocks = uf2Image(RP2040_FAMILY, 0x1000_0000, APP).slice(0, 2);
  const first = Buffer.from(blocks[0]!);
  first.writeUInt32LE((UF2_FLAGS.familyId | 0x0000_0002) >>> 0, 8);
  const snapshot = await inventory([
    first,
    blocks[1]!,
    lastBlock([...TAIL], (UF2_FLAGS.familyId | 0x8000_0000) >>> 0),
  ]);

  expect(snapshot.coverage.status).toBe("unknown");
  expect(snapshot.limitations).toContain(
    "2 UF2 block(s) set undefined flag bit(s) (0x80000002), the first is block 0 at byte offset 0; their meaning is unknown.",
  );
  expect(regionOf(snapshot)).toMatchObject(REGION);
});

it("leaves an MD5 structure written after a shorter payload to the MD5 report", async () => {
  const blocks = uf2Image(RP2040_FAMILY, 0x1000_0000, APP).slice(0, 2);
  const snapshot = await inventory([
    ...blocks,
    lastBlock([...TAIL, ...new Array<number>(24).fill(0x5a)], UF2_FLAGS.md5),
  ]);

  expect(snapshot.coverage.status).toBe("complete");
  expect(snapshot.limitations).toContain(
    "1 UF2 block(s) declare an MD5 flash region (flag 0x4000) and 0 declare extension tags (flag 0x8000); both are counted, not decoded or verified.",
  );
  expect(snapshot.limitations.join(" ")).not.toContain("nonzero byte(s)");
  expect(regionOf(snapshot)).toMatchObject(REGION);
});

it("leaves a file-container name after its payload to the file-container report", async () => {
  const content = Buffer.from("hello");
  const snapshot = await inventory([
    ...uf2Image(RP2040_FAMILY, 0x1000_0000, APP),
    uf2Block({
      address: 0,
      payload: [...content, ...Buffer.from("boot.txt\0")],
      declaredSize: content.length,
      blockNo: 0,
      numBlocks: 1,
      fileSize: content.length,
      flags: UF2_FLAGS.fileContainer,
    }),
  ]);

  expect(snapshot.coverage.status).toBe("unknown");
  expect(snapshot.limitations).toContain(
    "1 UF2 block(s) belong to file containers (flag 0x1000); their files were not reconstructed.",
  );
  expect(snapshot.limitations.join(" ")).not.toContain("nonzero byte(s)");
  expect(regionOf(snapshot)).toMatchObject(REGION);
});

it("reports nonzero bytes after the payload of a not-main-flash block", async () => {
  const snapshot = await inventory([
    ...uf2Image(RP2040_FAMILY, 0x1000_0000, APP),
    uf2Block({
      address: 0x2000_0000,
      payload: [1, 2, 3, 4, 0x41, 0x42],
      declaredSize: 4,
      blockNo: 0,
      numBlocks: 1,
      flags: UF2_FLAGS.notMainFlash,
    }),
  ]);

  expect(snapshot.coverage.status).toBe("unknown");
  expect(snapshot.limitations).toEqual(
    expect.arrayContaining([
      "1 UF2 block(s) are flagged not main flash (flag 0x1); their 4 payload bytes are in no region.",
      "2 nonzero byte(s) in the data area of 1 UF2 block(s), the first at offset 1572, follow the declared payload and were not examined.",
    ]),
  );
  expect(regionOf(snapshot)).toMatchObject(REGION);
});
