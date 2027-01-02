import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { buffer } from "node:stream/consumers";
import { expect, it, onTestFinished } from "vitest";

import { buildRomfsImage } from "../domain/firmware/romfs.fixture.js";
import { romfsWordSum } from "../domain/firmware/romfs.js";
import type {
  ArtifactEntry,
  ArtifactReaderTraversal,
} from "../resources/index.js";
import { createTestTempDirectory } from "../../tests/fixtures/temporaryDirectory.js";
import { RomfsArtifactReader } from "./RomfsArtifactReader.js";

const inspect = async (overrideSize?: number) => {
  const built = buildRomfsImage({
    entries: [
      {
        kind: "file",
        name: "a.txt",
        content: "hello world",
        ...(overrideSize === undefined ? {} : { overrideSize }),
      },
    ],
  });
  const directory = await createTestTempDirectory("rea-romfs-range-");
  const path = join(directory, "image.romfs");
  await writeFile(path, built.bytes);
  const reader = new RomfsArtifactReader(path);
  onTestFinished(() => reader.close());
  const coverage: ArtifactReaderTraversal[] = [];
  const entries: ArtifactEntry[] = [];
  for await (const entry of reader.entries(undefined, {
    onCoverage: (value) => coverage.push(value),
  }))
    entries.push(entry);
  return { built, reader, coverage, entry: entries[0]! };
};

it("reports the full end of a file data range that passes 4 GiB", async () => {
  const { built, reader, coverage, entry } = await inspect(0xffff_ffff);
  const limitation = `romfs file data range [0x00000080, 0x10000007f) extends past declared full_size (${String(built.fullSize)}) and cannot be read.`;
  expect(coverage).toEqual([
    {
      status: "unknown",
      limitations: [
        "One or more romfs regular files extend past the declared or available image size and cannot be extracted.",
      ],
    },
  ]);
  expect(entry.limitations).toEqual([limitation]);
  await expect(reader.open(entry)).rejects.toMatchObject({
    reason: "unavailable",
    message: `romfs file a.txt cannot be read: ${limitation}`,
    limitation,
  });
});

it("keeps the declared file size readable without a limitation", async () => {
  const { reader, coverage, entry } = await inspect();
  expect(coverage).toEqual([{ status: "complete", limitations: [] }]);
  expect((await buffer(await reader.open(entry))).toString()).toBe(
    "hello world",
  );
});

it("reports unknown coverage when interior bytes lie outside walked romfs entries", async () => {
  const built = buildRomfsImage({
    includeRootDotEntries: false,
    entries: [
      { kind: "file", name: "a.txt", content: "hello" },
      { kind: "file", name: "b.txt", content: "world" },
    ],
  });
  const aOffset = built.headerOffsets.get("a.txt")!;
  const bOffset = built.headerOffsets.get("b.txt")!;
  const gapped = Buffer.concat([
    built.bytes.subarray(0, bOffset),
    Buffer.alloc(32, 0x5a),
    built.bytes.subarray(bOffset),
  ]);
  gapped.writeUInt32BE((((bOffset + 32) & 0xfffffff0) | 0x02) >>> 0, aOffset);
  gapped.writeUInt32BE(0, aOffset + 12);
  gapped.writeUInt32BE(
    (0x1_0000_0000 - romfsWordSum(gapped.subarray(aOffset, aOffset + 32))) >>>
      0,
    aOffset + 12,
  );
  gapped.writeUInt32BE(gapped.length >>> 0, 8);
  gapped.writeUInt32BE(0, 12);
  gapped.writeUInt32BE(
    (0x1_0000_0000 -
      romfsWordSum(gapped.subarray(0, Math.min(512, gapped.length)))) >>>
      0,
    12,
  );

  const directory = await createTestTempDirectory("rea-romfs-gap-");
  const path = join(directory, "gapped.romfs");
  await writeFile(path, gapped);
  const reader = new RomfsArtifactReader(path);
  onTestFinished(() => reader.close());
  const coverage: ArtifactReaderTraversal[] = [];
  const entries: ArtifactEntry[] = [];
  for await (const entry of reader.entries(undefined, {
    onCoverage: (value) => coverage.push(value),
  }))
    entries.push(entry);

  expect(entries.map((entry) => entry.path)).toEqual(["a.txt", "b.txt"]);
  expect(coverage).toEqual([
    {
      status: "unknown",
      limitations: [
        `32 byte(s) in 1 range(s), the first at offset ${String(bOffset)}, lie inside the declared romfs full_size outside every visited header, payload and NUL alignment padding and were not exposed as entries.`,
      ],
    },
  ]);
  expect((await buffer(await reader.open(entries[1]!))).toString()).toBe(
    "world",
  );
});
