import { lstat, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { buffer } from "node:stream/consumers";
import { describe, expect, it } from "vitest";

import { buildRomfsImage } from "../domain/firmware/romfs.fixture.js";
import {
  ArtifactResourceScope,
  type ArtifactEntry,
  type ArtifactReader,
  type ArtifactReaderTraversal,
  type ArtifactTraversalOmission,
  type ArtifactTraversalOptions,
} from "../resources/index.js";
import { createTestTempDirectory } from "../../tests/fixtures/temporaryDirectory.js";
import { RomfsArtifactReader } from "./RomfsArtifactReader.js";
import { extractArtifact } from "./extraction/ArtifactExtraction.js";

const collectWithOptions = async (
  reader: ArtifactReader,
  options?: ArtifactTraversalOptions,
): Promise<ArtifactEntry[]> => {
  const entries: ArtifactEntry[] = [];
  for await (const entry of reader.entries(undefined, options)) {
    entries.push(entry);
  }
  return entries;
};

const writeFixture = async (name: string, bytes: Buffer): Promise<string> => {
  const dir = await createTestTempDirectory("rea-romfs-reader-");
  const path = join(dir, name);
  await writeFile(path, bytes);
  return path;
};

describe("RomfsArtifactReader", () => {
  it("retains later files while malformed hardlink targets make coverage unknown", async () => {
    const built = buildRomfsImage({
      entries: [
        { kind: "hardlink", name: "alias", targetOffset: 0 },
        { kind: "file", name: "later", content: "kept" },
      ],
    });
    const path = await writeFixture("bad-hardlink.romfs", built.bytes);
    const reader = new RomfsArtifactReader(path);
    let coverage: ArtifactReaderTraversal | undefined;
    try {
      const entries = await collectWithOptions(reader, {
        onCoverage: (value) => {
          coverage = value;
        },
      });
      expect(coverage?.status).toBe("unknown");
      expect(
        coverage?.limitations.some((line) =>
          line.includes("invalid hardlink target"),
        ),
      ).toBe(true);
      const later = entries.find((entry) => entry.path === "later");
      if (later === undefined) throw new Error("Expected the later file");
      expect((await buffer(await reader.open(later))).toString()).toBe("kept");
    } finally {
      await reader.close();
    }
  });

  it("reports complete coverage and exact bytes for a padded carrier", async () => {
    const compact = buildRomfsImage({
      entries: [{ kind: "file", name: "a", content: "x" }],
    });
    const bytes = Buffer.concat([
      compact.bytes,
      Buffer.alloc((1024 - (compact.fullSize % 1024)) % 1024),
    ]);
    const path = await writeFixture("padded.romfs", bytes);
    const reader = new RomfsArtifactReader(path);
    let coverage: ArtifactReaderTraversal | undefined;
    try {
      const entries = await collectWithOptions(reader, {
        onCoverage: (value) => {
          coverage = value;
        },
      });
      expect(coverage).toEqual({ status: "complete", limitations: [] });
      expect(reader.formatMetadata()).toMatchObject({
        full_size: compact.fullSize,
        file_size: bytes.length,
        trailing_bytes: bytes.length - compact.fullSize,
      });
      const entry = entries.find((item) => item.path === "a");
      if (entry === undefined) throw new Error("Expected the stored file");
      expect((await buffer(await reader.open(entry))).toString()).toBe("x");
    } finally {
      await reader.close();
    }
  });

  it("inventories directories, files, symlinks, hardlinks, omits special nodes, and extracts exact bytes", async () => {
    const built = buildRomfsImage({
      volumeName: "firmware-rootfs",
      entries: [
        {
          kind: "directory",
          name: "sbin",
          children: [
            {
              kind: "file",
              name: "init",
              content: Buffer.from("ELF-like-init-binary-bytes"),
              executable: true,
            },
            {
              kind: "symlink",
              name: "reboot",
              target: "/sbin/init",
            },
          ],
        },
        {
          kind: "file",
          name: "version.txt",
          content: "v1.2.3\n",
          executable: false,
        },
        {
          kind: "hardlink",
          name: "version.alias",
          targetPath: "version.txt",
        },
        { kind: "character-device", name: "null", major: 1, minor: 3 },
        { kind: "block-device", name: "mtd0", major: 31, minor: 0 },
        { kind: "socket", name: "ctrl.sock" },
        { kind: "fifo", name: "events.fifo" },
      ],
    });

    const path = await writeFixture("rootfs.romfs", built.bytes);
    const reader = new RomfsArtifactReader(path);
    const omissions: ArtifactTraversalOmission[] = [];
    let coverage: ArtifactReaderTraversal | undefined;

    try {
      expect(reader.formatMetadata()).toBeUndefined();
      const entries = await collectWithOptions(reader, {
        onOmission: (item) => omissions.push(item),
        onCoverage: (value) => {
          coverage = value;
        },
      });

      expect(coverage).toEqual({ status: "complete", limitations: [] });
      expect(omissions).toEqual([
        { path: "null", kind: "character-device" },
        { path: "mtd0", kind: "block-device" },
        { path: "ctrl.sock", kind: "socket" },
        { path: "events.fifo", kind: "fifo" },
      ]);

      const metadata = reader.formatMetadata();
      expect(metadata).toMatchObject({
        kind: "romfs",
        volume_name: "firmware-rootfs",
        full_size: built.fullSize,
        file_size: built.bytes.length,
        trailing_bytes: 0,
        superblock_checksum: { computed_sum: 0, valid: true },
        directory_count: 1,
        file_count: 2,
        symlink_count: 1,
        hardlink_count: 1,
        special_node_count: 4,
        invalid_header_checksum_count: 0,
      });

      const byPath = new Map(entries.map((e) => [e.path, e]));
      const initEntry = byPath.get("sbin/init")!;
      const versionEntry = byPath.get("version.txt")!;
      const symlinkEntry = byPath.get("sbin/reboot")!;
      const hardlinkEntry = byPath.get("version.alias")!;
      const dirEntry = byPath.get("sbin")!;

      expect(initEntry.executable).toBe(true);
      expect(versionEntry.executable).toBe(false);
      expect(symlinkEntry.linkTarget).toEqual({
        text: "/sbin/init",
        hex: Buffer.from("/sbin/init").toString("hex"),
      });

      const initBytes = await buffer(await reader.open(initEntry));
      expect(initBytes.toString("utf8")).toBe("ELF-like-init-binary-bytes");

      const versionBytes = await buffer(await reader.open(versionEntry));
      expect(versionBytes.toString("utf8")).toBe("v1.2.3\n");

      await expect(reader.open(dirEntry)).rejects.toMatchObject({
        reason: "path",
      });
      await expect(reader.open(symlinkEntry)).rejects.toMatchObject({
        reason: "path",
      });
      await expect(reader.open(hardlinkEntry)).rejects.toMatchObject({
        reason: "path",
      });
    } finally {
      await reader.close();
    }
    expect(reader.formatMetadata()).toBeUndefined();
  });

  it("drops coverage to unknown on checksum mismatches and refuses open on truncated files", async () => {
    const badChecksum = buildRomfsImage({
      corruptSuperblockChecksum: true,
      entries: [{ kind: "file", name: "readme.txt", content: "hello" }],
    });
    const badPath = await writeFixture("bad-checksum.img", badChecksum.bytes);
    const badReader = new RomfsArtifactReader(badPath);
    let badCoverage: ArtifactReaderTraversal | undefined;
    try {
      const entries = await collectWithOptions(badReader, {
        onCoverage: (c) => {
          badCoverage = c;
        },
      });
      expect(entries).toHaveLength(1);
      expect(badCoverage?.status).toBe("unknown");
      expect(badReader.formatMetadata()?.superblock_checksum.valid).toBe(false);
    } finally {
      await badReader.close();
    }

    const full = buildRomfsImage({
      entries: [
        { kind: "file", name: "good.txt", content: "abcd" },
        { kind: "file", name: "cut.bin", content: "0123456789abcdef" },
      ],
    });
    const truncatedBytes = Buffer.from(
      full.bytes.subarray(0, full.bytes.length - 8),
    );
    const truncPath = await writeFixture("truncated.img", truncatedBytes);
    const truncReader = new RomfsArtifactReader(truncPath);
    let truncCoverage: ArtifactReaderTraversal | undefined;
    try {
      const entries = await collectWithOptions(truncReader, {
        onCoverage: (c) => {
          truncCoverage = c;
        },
      });
      expect(truncCoverage?.status).toBe("unknown");
      const good = entries.find((e) => e.path === "good.txt")!;
      const cut = entries.find((e) => e.path === "cut.bin")!;
      expect(
        (await buffer(await truncReader.open(good))).toString("utf8"),
      ).toBe("abcd");
      expect(cut.limitations.length).toBeGreaterThan(0);
      const limitation = `romfs file data range [0x000000b0, 0x000000c0) is truncated past file size (${String(truncatedBytes.length)}) and cannot be read.`;
      await expect(truncReader.open(cut)).rejects.toMatchObject({
        reason: "unavailable",
        message: `romfs file cut.bin cannot be read: ${limitation}`,
        limitation,
      });
    } finally {
      await truncReader.close();
    }
  });
});

describe("romfs extraction", () => {
  it("extracts regular files through extractArtifact and leaves symlinks and special nodes off disk", async () => {
    const initContent = Buffer.concat([
      Buffer.from("ELF-like-extraction-init"),
      Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0xde, 0xad, 0xbe, 0xef]),
    ]);
    const versionContent = Buffer.from("romfs-extraction-fixture\n");
    const bytes = buildRomfsImage({
      volumeName: "extraction-rootfs",
      entries: [
        {
          kind: "directory",
          name: "sbin",
          children: [
            {
              kind: "file",
              name: "init",
              content: initContent,
              executable: true,
            },
            { kind: "symlink", name: "reboot", target: "/sbin/init" },
          ],
        },
        {
          kind: "file",
          name: "version.txt",
          content: versionContent,
          executable: false,
        },
        { kind: "character-device", name: "null", major: 1, minor: 3 },
        { kind: "block-device", name: "mtd0", major: 31, minor: 0 },
        { kind: "socket", name: "ctrl.sock" },
        { kind: "fifo", name: "events.fifo" },
      ],
    }).bytes;

    const path = await writeFixture("extract.romfs", bytes);
    const resourceScope = new ArtifactResourceScope();
    try {
      const extracted = await extractArtifact({
        inputPath: path,
        inputFormat: "romfs",
        outputRoot: join(path, "..", "out"),
        environment: process.env,
        integrityPolicy: "fail",
        resourceScope,
      });

      expect(extracted.containment_verified).toBe(true);
      expect(extracted.artifacts.map((file) => file.relative_path)).toEqual([
        "sbin/init",
        "version.txt",
      ]);
      expect(
        (await readFile(join(extracted.output_root, "sbin/init"))).equals(
          initContent,
        ),
      ).toBe(true);
      expect(
        (await readFile(join(extracted.output_root, "version.txt"))).equals(
          versionContent,
        ),
      ).toBe(true);

      for (const omitted of [
        "sbin/reboot",
        "null",
        "mtd0",
        "ctrl.sock",
        "events.fifo",
      ]) {
        await expect(
          lstat(join(extracted.output_root, omitted)),
        ).rejects.toMatchObject({ code: "ENOENT" });
      }
    } finally {
      await resourceScope.close();
    }
  });
});
