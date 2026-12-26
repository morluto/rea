import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { randomBytes } from "node:crypto";
import { deflateSync } from "node:zlib";
import { describe, expect, it } from "vitest";

import { readArtifactEntries } from "../../tests/fixtures/artifactEntries.js";
import { scanCanonicalArtifactInventory } from "../../tests/fixtures/artifactInventory.js";
import { createTestTempFile } from "../../tests/fixtures/temporaryDirectory.js";
import { ba2Fixture, bsaFixture } from "../domain/bethesdaArchive.fixture.js";
import type { ArtifactEntry } from "../resources/index.js";
import { ArtifactResourceScope } from "../resources/ArtifactResourceScope.js";
import { BethesdaArchiveArtifactReader } from "./BethesdaArchiveArtifactReader.js";
import { extractArtifact } from "./extraction/ArtifactExtraction.js";

const LARGE = Buffer.concat([randomBytes(200_000), Buffer.alloc(200_000)]);
const ONE_CHUNK = randomBytes(60_000);
const FILES = [
  { path: "a\\stored.txt", content: Buffer.from("stored") },
  { path: "a\\packed.bin", content: LARGE, compressed: true },
];

const emptyZlibStream = (blocks: number): Buffer =>
  Buffer.concat([
    Buffer.from([0x78, 0x9c]),
    Buffer.alloc(blocks * 5, Buffer.from([0, 0, 0, 0xff, 0xff])),
    Buffer.from([1, 0, 0, 0xff, 0xff, 0, 0, 0, 1]),
  ]);

const readerFor = async (bytes: Buffer, expandedBytes?: number) =>
  new BethesdaArchiveArtifactReader(
    await createTestTempFile("rea-bethesda-", "data.bsa", bytes),
    undefined,
    expandedBytes,
  );

const openFirst = async (bytes: Buffer, signal?: AbortSignal) => {
  const reader = await readerFor(bytes);
  try {
    const entries: ArtifactEntry[] = [];
    for await (const entry of reader.entries()) entries.push(entry);
    const chunks: Buffer[] = [];
    for await (const chunk of await reader.open(entries[0]!, signal))
      chunks.push(chunk as Buffer);
    return Buffer.concat(chunks);
  } finally {
    await reader.close();
  }
};

describe("Bethesda archive reader", () => {
  it.each([
    ["BSA with a compression toggle", bsaFixture(FILES)],
    [
      "BSA with embedded names",
      bsaFixture(
        FILES.map((file) => ({ ...file, compressed: true })),
        { flags: 0x107 },
      ),
    ],
    ["BA2", ba2Fixture(FILES)],
  ])("extracts stored and zlib members from a %s", async (_name, bytes) => {
    const result = await readArtifactEntries(await readerFor(bytes));
    expect(result.coverage).toEqual([{ status: "complete", limitations: [] }]);
    expect(result.entries.map((entry) => entry.path)).toEqual([
      "a/stored.txt",
      "a/packed.bin",
    ]);
    expect(result.contents.get("a/stored.txt")?.toString()).toBe("stored");
    expect(result.contents.get("a/packed.bin")?.equals(LARGE)).toBe(true);
    expect(result.entries[1]?.formatMetadata).toMatchObject({
      kind: "bethesda-archive-entry",
      index: 1,
      stored_name: "a\\packed.bin",
      compression: "zlib",
    });
  });

  it.each([
    ["damaged zlib", { packed: Buffer.from("not zlib data") }],
    ["a cut zlib stream", { packed: deflateSync(LARGE).subarray(0, 1000) }],
    [
      "another chunk after its zlib stream",
      {
        content: ONE_CHUNK,
        packed: Buffer.concat([deflateSync(ONE_CHUNK), Buffer.alloc(10_000)]),
      },
    ],
    [
      "bytes after its zlib stream",
      { packed: Buffer.concat([deflateSync(LARGE), Buffer.alloc(4)]) },
    ],
    ["more bytes than declared", { declaredSize: 100 }],
    ["fewer bytes than declared", { declaredSize: LARGE.length + 1 }],
  ])("refuses a member with %s", async (_name, change) => {
    await expect(
      openFirst(ba2Fixture([{ ...FILES[1]!, ...change }])),
    ).rejects.toMatchObject({ reason: "malformed" });
  });

  it("refuses members in a codec it does not decode", async () => {
    await expect(
      openFirst(bsaFixture([FILES[1]!], { version: 105 })),
    ).rejects.toMatchObject({ reason: "unavailable" });
  });

  it("stops a cancelled member read", async () => {
    const controller = new AbortController();
    const reader = await readerFor(ba2Fixture([FILES[1]!]));
    const entries: ArtifactEntry[] = [];
    for await (const entry of reader.entries()) entries.push(entry);
    const stream = await reader.open(entries[0]!, controller.signal);
    controller.abort(new Error("stop"));
    await expect(stream.toArray()).rejects.toMatchObject({
      reason: "cancelled",
    });
    await reader.close();
  });

  it("charges declared member sizes to the expansion budget", async () => {
    const bytes = ba2Fixture(FILES);
    await expect(
      readArtifactEntries(await readerFor(bytes, LARGE.length)),
    ).rejects.toMatchObject({ reason: "limit" });
  });

  it("charges stored bytes that members share but that decode to nothing", async () => {
    const stream = emptyZlibStream(500);
    const bytes = ba2Fixture(
      Array.from({ length: 50 }, (_, index) => ({
        path: `empty${String(index)}.bin`,
        content: Buffer.alloc(0),
        compressed: true,
        packed: index === 0 ? stream : Buffer.alloc(0),
      })),
    );
    for (let record = 0; record < 50; record++) {
      bytes.copy(bytes, 24 + record * 36 + 16, 24 + 16, 24 + 28);
    }
    const budget = stream.length * 50;
    const result = await readArtifactEntries(await readerFor(bytes, budget));
    expect(result.entries).toHaveLength(50);
    await expect(
      readArtifactEntries(await readerFor(bytes, budget - 1)),
    ).rejects.toMatchObject({ reason: "limit" });
  });
});

it.each([
  ["BSA", "data.bsa", bsaFixture(FILES, { flags: 0x102 })],
  ["BA2", "data.ba2", ba2Fixture(FILES)],
] as const)(
  "inventories and extracts %s members through the registered workflows",
  async (_format, name, bytes) => {
    const path = await createTestTempFile("rea-bethesda-", name, bytes);
    const snapshot = await scanCanonicalArtifactInventory(path);
    expect(snapshot.coverage.status).toBe("complete");
    expect(
      snapshot.occurrences.map((row) => [
        row.logical_path,
        row.format_metadata?.kind,
      ]),
    ).toEqual(
      expect.arrayContaining([
        [".", "bethesda-archive"],
        ["a/stored.txt", "bethesda-archive-entry"],
        ["a/packed.bin", "bethesda-archive-entry"],
      ]),
    );
    expect(
      snapshot.occurrences.find((row) => row.logical_path === "a/packed.bin")
        ?.source_location?.length,
    ).toBe(deflateSync(LARGE).length);

    const resourceScope = new ArtifactResourceScope();
    try {
      const { output_root: root } = await extractArtifact({
        inputPath: path,
        inputFormat: "bethesda-archive",
        outputRoot: join(dirname(path), "out"),
        environment: process.env,
        integrityPolicy: "fail",
        resourceScope,
      });
      for (const [name, expected] of [
        ["a/stored.txt", Buffer.from("stored")],
        ["a/packed.bin", LARGE],
      ] as const)
        expect((await readFile(join(root, name))).equals(expected)).toBe(true);
    } finally {
      await resourceScope.close();
    }
  },
);
