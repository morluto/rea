import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { buffer } from "node:stream/consumers";
import { expect, it } from "vitest";

import { buildRomfsImage } from "../domain/firmware/romfs.fixture.js";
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
  try {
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
  } finally {
    await reader.close();
  }
});

it("keeps the declared file size readable without a limitation", async () => {
  const { reader, coverage, entry } = await inspect();
  try {
    expect(coverage).toEqual([{ status: "complete", limitations: [] }]);
    expect((await buffer(await reader.open(entry))).toString()).toBe(
      "hello world",
    );
  } finally {
    await reader.close();
  }
});
