import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { closedAfterTest } from "../../tests/support/closedAfterTest.js";

import {
  buildRomfsImage,
  type RomfsFixtureNode,
} from "../domain/firmware/romfs.fixture.js";
import { recognizeArtifactFormat } from "../domain/artifactFormatRecognition.js";
import { collectEntries } from "../../tests/fixtures/artifactEntries.js";
import { artifactReaderLifecycleCases } from "../../tests/fixtures/artifactReaderLifecycle.js";
import { createTestTempDirectory } from "../../tests/fixtures/temporaryDirectory.js";
import {
  artifactFixedLimitFailure,
  type ArtifactReaderTraversal,
} from "../resources/index.js";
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
  const reader = closedAfterTest(
    new RomfsArtifactReader(path, undefined, expandedBytes, limits),
  );
  return await collectEntries(reader);
};

const traverseBoundary = async (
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
  const paths: string[] = [];
  let coverage: ArtifactReaderTraversal | undefined;
  let failure: unknown;
  try {
    for await (const entry of reader.entries(undefined, {
      onCoverage: (declared) => {
        coverage = declared;
      },
    }))
      paths.push(entry.path);
  } catch (error) {
    failure = error;
  } finally {
    await reader.close();
  }
  return { paths, coverage, failure };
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

  it("reports the complete expanded_bytes need, not the first refused prefix", async () => {
    const path = await writeBoundaryImage(
      buildRomfsImage({
        includeRootDotEntries: false,
        entries: [
          { kind: "file", name: "a.bin", content: Buffer.alloc(64, 0x41) },
          { kind: "file", name: "b.bin", content: Buffer.alloc(64, 0x42) },
          { kind: "file", name: "c.bin", content: Buffer.alloc(64, 0x43) },
        ],
      }).bytes,
    );

    const complete = await traverseBoundary(path, 100);
    expect(complete.paths).toEqual(["a.bin"]);
    expect(complete.failure).toMatchObject({
      boundary: "capacity",
      readerLimit: {
        parameter: "artifact_limits.expanded_bytes",
        effective_value: 100,
        required_value: 192,
      },
    });
    expect(complete.failure).not.toHaveProperty("readerLimit.lower_bound");

    const admitted = await readBoundary(path, 192);
    expect(admitted).toHaveLength(3);
  });

  it("keeps entries before a cyclic pointer and rejects truncated superblocks", async () => {
    const built = buildRomfsImage({
      includeRootDotEntries: false,
      entries: [{ kind: "file", name: "loop.txt", content: "loop" }],
    });
    const loopOffset = built.headerOffsets.get("loop.txt")!;
    const cyclic = Buffer.from(built.bytes);
    cyclic.writeUInt32BE(((loopOffset & 0xfffffff0) | 0x02) >>> 0, loopOffset);
    const cyclicPath = await writeBoundaryImage(cyclic);
    const cyclicRead = await traverseBoundary(cyclicPath);
    expect(cyclicRead.failure).toBeUndefined();
    expect(cyclicRead.paths).toEqual(["loop.txt"]);
    expect(cyclicRead.coverage?.status).toBe("unknown");
    expect(cyclicRead.coverage?.limitations.join("\n")).toMatch(
      /walk stopped early: .*cycle/,
    );

    const shortSuperblockPath = await writeBoundaryImage(
      Buffer.from("-rom1fs-\x00\x00"),
    );
    await expect(readBoundary(shortSuperblockPath)).rejects.toMatchObject({
      reason: "truncated",
    });
  });

  it("claims a superblock cut after its magic and reports it as truncated", async () => {
    const shortSuperblock = Buffer.from("-rom1fs-\x00\x00");
    const recognition = (prefix: Buffer) =>
      recognizeArtifactFormat({
        prefix,
        fileSize: prefix.length,
        espFlashLayout: false,
      });
    expect(recognition(shortSuperblock)).toMatchObject({
      state: "recognized",
      format: "romfs",
    });
    expect(recognition(Buffer.from("-rom1fs-"))).toMatchObject({
      state: "recognized",
      format: "romfs",
    });
    expect(recognition(Buffer.from("-rom2fs"))).toBeUndefined();
    const path = await writeBoundaryImage(shortSuperblock);
    await expect(readBoundary(path)).rejects.toMatchObject({
      reason: "truncated",
      parseFailure: {
        kind: "truncated",
        format: "romfs",
        field: "superblock",
        extent: { availableBytes: 10, requiredBytes: 16 },
      },
    });
  });

  it("reports the measured volume-name bounds when the name runs to the end of the file", async () => {
    const bytes = Buffer.alloc(24);
    bytes.write("-rom1fs-", 0, "latin1");
    bytes.writeUInt32BE(24, 8);
    bytes.fill(0x61, 16);
    const path = await writeBoundaryImage(bytes);
    await expect(readBoundary(path)).rejects.toMatchObject({
      reason: "truncated",
      parseFailure: {
        kind: "truncated",
        format: "romfs",
        offset: 16,
        field: "volume_name",
        extent: { availableBytes: 8, requiredBytes: 9 },
      },
    });
  });
});

describe("RomfsArtifactReader partial inventories", () => {
  it("publishes the entries read before a late limit, then reports the limit", async () => {
    const path = await writeBoundaryImage(
      buildRomfsImage({
        includeRootDotEntries: false,
        entries: [
          { kind: "file", name: "a.bin", content: Buffer.alloc(64, 0x41) },
          { kind: "file", name: "b.bin", content: Buffer.alloc(64, 0x42) },
          { kind: "file", name: "c.bin", content: Buffer.alloc(64, 0x43) },
        ],
      }).bytes,
    );

    const expanded = await traverseBoundary(path, 100);
    expect(expanded.paths).toEqual(["a.bin"]);
    expect(expanded.coverage?.status).toBe("unknown");
    expect(expanded.failure).toMatchObject({
      reason: "limit",
      readerLimit: { parameter: "artifact_limits.expanded_bytes" },
    });

    const limits = { maxVisitedEntries: 2 };
    const partial = await traverseBoundary(path, 100, limits);
    expect(partial.paths).toEqual(["a.bin"]);
    expect(partial.failure).toMatchObject({
      reason: "limit",
      boundary: "capacity",
      readerLimit: {
        parameter: "artifact_limits.expanded_bytes",
        effective_value: 100,
        lower_bound: 128,
      },
    });
    expect(partial.failure).not.toHaveProperty("readerLimit.required_value");
    expect(partial.coverage?.limitations.join("\n")).toContain(
      "romfs directory walk stopped early",
    );

    const counted = await traverseBoundary(path, 128, limits);
    expect(counted.paths).toEqual(["a.bin", "b.bin"]);
    expect(counted.coverage?.status).toBe("unknown");
    expect(counted.coverage?.limitations.join("\n")).toContain(
      "romfs directory walk stopped early",
    );
    expect(counted.failure).toMatchObject({
      reason: "limit",
      fixedAllowance: { name: "The romfs entry count allowance", limit: 2 },
    });
  });

  it("reports the hardlink path limit after a cyclic walk stop", async () => {
    const built = buildRomfsImage({
      includeRootDotEntries: false,
      entries: [
        { kind: "file", name: "aa", content: "x" },
        { kind: "hardlink", name: "b", targetPath: "aa" },
        { kind: "hardlink", name: "c", targetPath: "aa" },
        {
          kind: "directory",
          name: "d",
          includeDotEntries: false,
          children: [{ kind: "file", name: "child.txt", content: "x" }],
        },
      ],
    });
    const dirHeader = built.headerOffsets.get("d")!;
    const cyclic = Buffer.from(built.bytes);
    cyclic.writeUInt32BE(dirHeader, dirHeader + 4);
    const cyclicPath = await writeBoundaryImage(cyclic);

    const read = await traverseBoundary(cyclicPath, undefined, {
      maxPathBytes: 10,
    });
    expect(read.paths).toEqual(["aa", "b", "c", "d"]);
    expect(read.coverage?.status).toBe("unknown");
    const joined = read.coverage?.limitations.join("\n") ?? "";
    expect(joined).toMatch(/walk stopped early: .*cycle/u);
    expect(joined).toMatch(/hardlink target resolution stopped early/u);
    expect(read.failure).toMatchObject({
      reason: "limit",
      message: "romfs expanded paths exceed the 10-byte path budget",
      fixedAllowance: artifactFixedLimitFailure(
        {
          name: "The romfs expanded path allowance",
          kind: "parser",
          limit: 10,
          unit: "bytes",
        },
        "path budget",
        "memory",
      ).fixedAllowance,
    });
  });
});
