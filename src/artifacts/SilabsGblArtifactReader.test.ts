import { join } from "node:path";
import { readFile } from "node:fs/promises";

import { expect, it } from "vitest";

import { scanCanonicalArtifactInventory } from "../../tests/fixtures/artifactInventory.js";
import {
  createTestTempDirectory,
  createTestTempFile,
} from "../../tests/fixtures/temporaryDirectory.js";
import { readArtifactEntries } from "../../tests/fixtures/artifactEntries.js";
import { GBL_TAG, gblFile } from "../domain/firmware/silabsGbl.fixture.js";
import { ArtifactResourceScope } from "../resources/ArtifactResourceScope.js";
import { extractArtifact } from "./extraction/ArtifactExtraction.js";
import { SilabsGblArtifactReader } from "./SilabsGblArtifactReader.js";

const TAGS = [
  { id: GBL_TAG.eraseProgram, words: [0x4000], data: [1, 2, 3, 4] },
  { id: GBL_TAG.eraseProgram, words: [0x4008], data: [5, 6] },
  { id: GBL_TAG.metadata, data: [0x7b, 0x7d] },
];

const writeGbl = (bytes: Uint8Array): Promise<string> =>
  createTestTempFile("rea-gbl-", "firmware.gbl", bytes);

it("inventories joined program regions without a single source range", async () => {
  const snapshot = await scanCanonicalArtifactInventory(
    await writeGbl(gblFile({ tags: TAGS })),
  );
  expect(snapshot.manifest.root_format).toBe("silabs-gbl");
  expect(snapshot.coverage.status).toBe("complete");
  expect(snapshot.integrity_contradictions).toEqual([]);
  expect(
    snapshot.occurrences
      .filter((row) => row.logical_path !== ".")
      .map((row) => [
        row.logical_path,
        row.source_location,
        row.format_metadata,
      ]),
  ).toEqual([
    [
      "metadata-0.bin",
      { offset: 54, length: 2 },
      {
        kind: "silabs-gbl-entry",
        role: "metadata",
        start_address: null,
        end_address: null,
        length: 2,
        tag_count: 1,
        erased_fill_bytes: 0,
        vector_table: null,
      },
    ],
    [
      "program-0-0x00004000-0x00004009.bin",
      null,
      {
        kind: "silabs-gbl-entry",
        role: "program",
        start_address: 0x4000,
        end_address: 0x4009,
        length: 10,
        tag_count: 2,
        erased_fill_bytes: 4,
        vector_table: null,
      },
    ],
  ]);
});

it("refuses a CRC mismatch and records it under record-and-continue", async () => {
  const path = await writeGbl(gblFile({ tags: TAGS, crc: 0 }));
  const outputRoot = join(await createTestTempDirectory("rea-gbl-out-"), "out");
  const resourceScope = new ArtifactResourceScope();
  const input = {
    inputPath: path,
    inputFormat: "silabs-gbl",
    outputRoot,
    environment: process.env,
    resourceScope,
  } as const;
  try {
    await expect(
      extractArtifact({ ...input, integrityPolicy: "fail" }),
    ).rejects.toMatchObject({ reason: "integrity" });
    const extracted = await extractArtifact({
      ...input,
      integrityPolicy: "record-and-continue",
    });
    expect(extracted.integrity_contradictions).toEqual([
      expect.objectContaining({ logical_path: ".", algorithm: "crc32" }),
    ]);
    expect([
      ...(await readFile(
        join(extracted.output_root, "program-0-0x00004000-0x00004009.bin"),
      )),
    ]).toEqual([1, 2, 3, 4, 255, 255, 255, 255, 5, 6]);
  } finally {
    await resourceScope.close();
  }
});

it("reports a cut file as truncated", async () => {
  const bytes = gblFile({ tags: TAGS });
  await expect(
    readArtifactEntries(
      new SilabsGblArtifactReader(await writeGbl(bytes.subarray(0, 40))),
    ),
  ).rejects.toMatchObject({
    reason: "truncated",
    parseFailure: { format: "silabs-gbl" },
  });
});

it.each([
  [
    "a program tag without an address",
    { id: GBL_TAG.program, data: [1, 2] },
    20,
  ],
  [
    "a program that wraps the address space",
    { id: GBL_TAG.program, words: [0xffff_fffe], data: [1, 2, 3] },
    24,
  ],
])("locates %s in the file", async (_name, tag, offset) => {
  const path = await writeGbl(gblFile({ tags: [tag] }));
  await expect(
    readArtifactEntries(new SilabsGblArtifactReader(path)),
  ).rejects.toMatchObject({
    reason: "malformed",
    parseFailure: { kind: "malformed", format: "silabs-gbl", offset },
  });
});

it("refuses a file with too many tags as a fixed allowance", async () => {
  const path = await writeGbl(
    gblFile({
      tags: Array.from({ length: 65_536 }, () => ({ id: GBL_TAG.metadata })),
    }),
  );
  await expect(
    readArtifactEntries(new SilabsGblArtifactReader(path)),
  ).rejects.toMatchObject({
    reason: "limit",
    fixedAllowance: { name: "The Silicon Labs GBL tag allowance" },
  });
});
