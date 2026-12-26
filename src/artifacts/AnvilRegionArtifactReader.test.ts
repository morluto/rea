import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { gzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";

import { closedAfterTest } from "../../tests/support/closedAfterTest.js";

import { readArtifactEntries } from "../../tests/fixtures/artifactEntries.js";
import { scanCanonicalArtifactInventory } from "../../tests/fixtures/artifactInventory.js";
import { createTestTempFile } from "../../tests/fixtures/temporaryDirectory.js";
import { parseBinaryTarget } from "../application/BinaryTargetResolver.js";
import {
  ANVIL_NBT,
  ANVIL_TIMESTAMP,
  ANVIL_ZLIB,
  anvilRegionFixture,
} from "../domain/anvilRegion.fixture.js";
import { ArtifactResourceScope } from "../resources/ArtifactResourceScope.js";
import { AnvilRegionArtifactReader } from "./AnvilRegionArtifactReader.js";
import { extractArtifact } from "./extraction/ArtifactExtraction.js";

const write = (bytes: Buffer, name = "r.0.0.mca"): Promise<string> =>
  createTestTempFile("rea-anvil-", name, bytes);

const read = async (bytes: Buffer) =>
  readArtifactEntries(new AnvilRegionArtifactReader(await write(bytes)));

describe("Anvil region reader", () => {
  it("lists each chunk payload with its position and compression", async () => {
    const gzip = gzipSync(ANVIL_NBT);
    const result = await read(
      anvilRegionFixture([
        { x: 0, z: 0, sector: 2 },
        { x: 5, z: 0, sector: 4, type: 1, payload: gzip },
        { x: 31, z: 31, sector: 3, type: 3, payload: ANVIL_NBT },
        { x: 2, z: 7, sector: 5, type: 4, payload: Buffer.from("LZ4Block") },
        {
          x: 3,
          z: 7,
          sector: 6,
          type: 127,
          payload: Buffer.from("\0\u0003a:b"),
        },
      ]),
    );
    expect(result.coverage).toEqual([{ status: "complete", limitations: [] }]);
    expect(result.metadata).toEqual({
      kind: "anvil-region",
      file_size: 7 * 4096,
      sector_count: 7,
      free_sector_count: 0,
      located_chunk_count: 5,
      listed_chunk_count: 5,
      external_chunks: [],
    });
    expect(result.entries.map((entry) => entry.path)).toEqual([
      "chunks/0.0.zlib",
      "chunks/5.0.gz",
      "chunks/2.7.lz4",
      "chunks/3.7.bin",
      "chunks/31.31.nbt",
    ]);
    expect(result.entries[1]?.formatMetadata).toEqual({
      kind: "anvil-chunk",
      x: 5,
      z: 0,
      sector_offset: 4,
      sector_count: 1,
      timestamp: ANVIL_TIMESTAMP,
      compression_type: 1,
      compression: "gzip",
    });
    expect(result.contents.get("chunks/0.0.zlib")?.equals(ANVIL_ZLIB)).toBe(
      true,
    );
    expect(result.contents.get("chunks/5.0.gz")?.equals(gzip)).toBe(true);
    expect(result.contents.get("chunks/31.31.nbt")?.equals(ANVIL_NBT)).toBe(
      true,
    );
  });
});

describe("Anvil region file boundaries", () => {
  it("scans every block after a payload for stored bytes", async () => {
    const region = anvilRegionFixture([{ x: 0, z: 0, sector: 2, sectors: 20 }]);
    region[region.length - 1] = 1;
    const result = await read(region);
    expect(result.coverage[0]?.status).toBe("unknown");
    expect(result.coverage[0]?.limitations[0]).toContain("nonzero bytes after");
  });

  it("shares one allowance across the padding of all chunks", async () => {
    const chunks = [2, 22, 42].map((sector, x) => ({
      x,
      z: 0,
      sector,
      sectors: 20,
    }));
    const path = await write(anvilRegionFixture(chunks));
    const padding = 20 * 4096 - 5 - ANVIL_ZLIB.length;
    const coverageWith = async (allowance: number) =>
      (
        await readArtifactEntries(
          new AnvilRegionArtifactReader(path, undefined, allowance),
        )
      ).coverage[0];
    const partial = await coverageWith(padding);
    expect(partial?.status).toBe("unknown");
    expect(partial?.limitations).toEqual([
      expect.stringMatching(
        /^2 Anvil chunk\(s\) have bytes after their payload that were not checked.*first is chunk \(1, 0\)/u,
      ),
    ]);
    expect(await coverageWith(3 * padding)).toEqual({
      status: "complete",
      limitations: [],
    });
  });

  it("lists a payload up to the last allocated byte", async () => {
    const payload = Buffer.alloc(4096 - 5, 7);
    const result = await read(
      anvilRegionFixture([{ x: 0, z: 0, sector: 2, payload }]),
    );
    expect(result.coverage[0]?.status).toBe("complete");
    expect(result.contents.get("chunks/0.0.zlib")?.equals(payload)).toBe(true);
  });

  it("lists an intact last payload and reports its missing allocated padding", async () => {
    const region = anvilRegionFixture([{ x: 0, z: 0, sector: 2 }]);
    const result = await read(region.subarray(0, 8197 + ANVIL_ZLIB.length));
    expect(result.coverage[0]).toEqual({
      status: "unknown",
      limitations: [
        expect.stringContaining(
          "declare a sector allocation that ends past the file",
        ),
      ],
    });
    expect(result.contents.get("chunks/0.0.zlib")).toEqual(ANVIL_ZLIB);
  });

  it("refuses short and overlapping tables", async () => {
    await expect(read(Buffer.alloc(8191))).rejects.toMatchObject({
      reason: "truncated",
    });
    await expect(
      read(
        anvilRegionFixture([
          { x: 0, z: 0, sector: 2, sectors: 2 },
          { x: 1, z: 0, sector: 3 },
        ]),
      ),
    ).rejects.toMatchObject({ reason: "malformed" });
  });

  it("resolves a region whatever its file name", async () => {
    const bytes = anvilRegionFixture([{ x: 0, z: 0, sector: 2 }]);
    for (const name of ["r.0.0.mca", "r.0.0.mcr", "region.bin"])
      await expect(
        parseBinaryTarget(await write(bytes, name)),
      ).resolves.toMatchObject({ value: { format: "anvil-region" } });
  });
});

it.each(["r.0.0.mca", "region.bin"])(
  "keeps the intact payload and incomplete allocation in the registered inventory of %s",
  async (name) => {
    const full = anvilRegionFixture([{ x: 0, z: 0, sector: 2, sectors: 2 }]);
    const complete = await scanCanonicalArtifactInventory(
      await write(full, name),
    );
    const cut = await scanCanonicalArtifactInventory(
      await write(full.subarray(0, 9000), name),
    );
    expect(complete.coverage.status).toBe("complete");
    expect(cut.coverage.status).toBe("unknown");
    expect(cut.limitations).toContainEqual(
      expect.stringContaining(
        "declare a sector allocation that ends past the file",
      ),
    );
    expect(
      cut.occurrences.find((row) => row.logical_path === "chunks/0.0.zlib"),
    ).toMatchObject({
      format_metadata: { kind: "anvil-chunk", sector_count: 2 },
    });
  },
);

it("inventories and extracts chunks through the registered workflows", async () => {
  const path = await write(
    anvilRegionFixture([
      { x: 0, z: 0, sector: 2 },
      { x: 4, z: 1, sector: 3, type: 3, payload: ANVIL_NBT },
    ]),
  );
  const snapshot = await scanCanonicalArtifactInventory(path);
  expect(snapshot.coverage.status).toBe("complete");
  expect(
    snapshot.occurrences.map((row) => [
      row.logical_path,
      row.format_metadata?.kind,
    ]),
  ).toEqual(
    expect.arrayContaining([
      [".", "anvil-region"],
      ["chunks/0.0.zlib", "anvil-chunk"],
      ["chunks/4.1.nbt", "anvil-chunk"],
    ]),
  );

  const resourceScope = closedAfterTest(new ArtifactResourceScope());
  const { output_root: root } = await extractArtifact({
    inputPath: path,
    inputFormat: "anvil-region",
    outputRoot: join(dirname(path), "out"),
    environment: process.env,
    integrityPolicy: "fail",
    resourceScope,
  });
  for (const [name, expected] of [
    ["0.0.zlib", ANVIL_ZLIB],
    ["4.1.nbt", ANVIL_NBT],
  ] as const)
    expect((await readFile(join(root, "chunks", name))).equals(expected)).toBe(
      true,
    );
});
