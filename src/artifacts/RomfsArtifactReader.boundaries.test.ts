import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import {
  buildRomfsImage,
  type RomfsFixtureNode,
} from "../domain/firmware/romfs.fixture.js";
import { collectEntries } from "../../tests/fixtures/artifactEntries.js";
import { artifactReaderLifecycleCases } from "../../tests/fixtures/artifactReaderLifecycle.js";
import { createTestTempDirectory } from "../../tests/fixtures/temporaryDirectory.js";
import {
  RomfsArtifactReader,
  type RomfsReaderLimitOverrides,
} from "./RomfsArtifactReader.js";

const writeBoundaryImage = async (bytes: Buffer): Promise<string> => {
  const dir = await createTestTempDirectory("rea-romfs-boundary-");
  const path = join(dir, "boundary.romfs");
  await writeFile(path, bytes);
  return path;
};

const readBoundary = async (
  path: string,
  expandedBytes?: number,
  limits?: RomfsReaderLimitOverrides,
) => {
  const reader = new RomfsArtifactReader(
    path,
    undefined,
    expandedBytes,
    limits,
  );
  try {
    return await collectEntries(reader);
  } finally {
    await reader.close();
  }
};

describe("RomfsArtifactReader boundaries", () => {
  artifactReaderLifecycleCases({
    image: () =>
      buildRomfsImage({
        volumeName: "lifecycle",
        includeRootDotEntries: false,
        entries: [
          {
            kind: "file",
            name: "payload.bin",
            content: "romfs-lifecycle-data",
          },
          { kind: "file", name: "second.txt", content: "second" },
        ],
      }).bytes,
    createReader: (path, admitted) => new RomfsArtifactReader(path, admitted),
  });

  it("reports fixed ceiling failures for depth, entry count, filename length, and path budget", async () => {
    const nest = (depth: number): RomfsFixtureNode =>
      depth === 0
        ? { kind: "file", name: "leaf.bin", content: "ok" }
        : {
            kind: "directory",
            name: `level${String(depth)}`,
            includeDotEntries: false,
            children: [nest(depth - 1)],
          };

    const deepPath = await writeBoundaryImage(
      buildRomfsImage({
        includeRootDotEntries: false,
        entries: [nest(3)],
      }).bytes,
    );
    await expect(
      readBoundary(deepPath, undefined, { maxDirectoryDepth: 2 }),
    ).rejects.toMatchObject({
      reason: "limit",
      fixedAllowance: {
        name: "The romfs directory depth allowance",
        limit: 2,
        unit: "levels",
      },
    });

    await expect(
      readBoundary(deepPath, undefined, { maxVisitedEntries: 2 }),
    ).rejects.toMatchObject({
      reason: "limit",
      fixedAllowance: {
        name: "The romfs entry count allowance",
        limit: 2,
        unit: "entries",
      },
    });

    await expect(
      readBoundary(deepPath, undefined, { maxPathBytes: 12 }),
    ).rejects.toMatchObject({
      reason: "limit",
      fixedAllowance: {
        name: "The romfs expanded path allowance",
        limit: 12,
        unit: "bytes",
      },
    });

    const longNamePath = await writeBoundaryImage(
      buildRomfsImage({
        includeRootDotEntries: false,
        entries: [{ kind: "file", name: "a".repeat(32), content: "ok" }],
      }).bytes,
    );
    await expect(
      readBoundary(longNamePath, undefined, { maxNameBytes: 16 }),
    ).rejects.toMatchObject({
      reason: "limit",
      fixedAllowance: {
        name: "The romfs filename byte allowance",
        limit: 16,
        unit: "bytes",
      },
    });
  });

  it("enforces artifact_limits.expanded_bytes across regular files", async () => {
    const path = await writeBoundaryImage(
      buildRomfsImage({
        includeRootDotEntries: false,
        entries: [
          { kind: "file", name: "a.bin", content: Buffer.alloc(64, 0x41) },
          { kind: "file", name: "b.bin", content: Buffer.alloc(64, 0x42) },
        ],
      }).bytes,
    );

    await expect(readBoundary(path, 100)).rejects.toMatchObject({
      reason: "limit",
      readerLimit: {
        parameter: "artifact_limits.expanded_bytes",
        effective_value: 100,
        unit: "bytes",
        required_value: 128,
      },
    });

    const admitted = await readBoundary(path, 128);
    expect(admitted).toHaveLength(2);
  });

  it("rejects cyclic pointers and truncated superblocks cleanly", async () => {
    const built = buildRomfsImage({
      includeRootDotEntries: false,
      entries: [{ kind: "file", name: "loop.txt", content: "loop" }],
    });
    const loopOffset = built.headerOffsets.get("loop.txt")!;
    const cyclic = Buffer.from(built.bytes);
    cyclic.writeUInt32BE(((loopOffset & 0xfffffff0) | 0x02) >>> 0, loopOffset);
    const cyclicPath = await writeBoundaryImage(cyclic);
    await expect(readBoundary(cyclicPath)).rejects.toMatchObject({
      reason: "malformed",
    });

    const shortSuperblockPath = await writeBoundaryImage(
      Buffer.from("-rom1fs-\x00\x00"),
    );
    await expect(readBoundary(shortSuperblockPath)).rejects.toMatchObject({
      reason: "truncated",
    });
  });
});
