import { createHash } from "node:crypto";
import { lstat, readFile, readlink } from "node:fs/promises";
import { join } from "node:path";
import { buffer } from "node:stream/consumers";

import { expect, it } from "vitest";

import { SquashfsImageArtifactReader } from "./SquashfsImageArtifactReader.js";
import { compareArtifacts } from "../domain/artifactComparison.js";
import { artifactInventoryResultSchema } from "../domain/artifactGraph.js";
import { ArtifactResourceScope } from "../resources/ArtifactResourceScope.js";
import type { ArtifactTraversalOmission } from "../resources/ArtifactReader.js";
import { extractArtifact } from "./extraction/ArtifactExtraction.js";
import {
  buildSquashfsImage,
  sampleSquashfsTree,
  squashfsSampleBinary,
  withSquashfsCompressorId,
} from "../domain/firmware/squashfsImage.fixture.js";
import {
  SQUASHFS_IMAGE_LIMITATIONS,
  SQUASHFS_INODE_COUNT_LIMIT,
  SQUASHFS_MAX_INODES,
  squashfsCompressorLimitation,
} from "../domain/firmware/squashfsImage.js";
import { zipArchive } from "../domain/desktop/zipArchive.fixture.js";
import { classifyArtifactBytesAtPath } from "../../tests/fixtures/artifactClassification.js";
import { createTestTempFile } from "../../tests/fixtures/temporaryDirectory.js";
import { scanCanonicalArtifactInventory } from "../../tests/fixtures/artifactInventory.js";
import { observedFileInventoryEvidence } from "../../tests/fixtures/artifactComparisonInventory.js";

const writeCarrier = (name: string, bytes: Buffer): Promise<string> =>
  createTestTempFile("rea-squashfs-image-", name, bytes);

const sha256 = (bytes: Buffer): string =>
  createHash("sha256").update(bytes).digest("hex");

it("classifies SquashFS images as containers by their superblock, not by suffix", async () => {
  const bytes = buildSquashfsImage(sampleSquashfsTree());
  expect(classifyArtifactBytesAtPath("rootfs.bin", bytes)).toEqual({
    kind: "container",
    format: "squashfs",
  });
  const archive = zipArchive([{ name: "rootfs.sqfs", data: bytes, method: 0 }]);
  const snapshot = await scanCanonicalArtifactInventory(
    await writeCarrier("firmware.zip", archive),
  );
  expect(
    snapshot.occurrences.find((row) => row.logical_path === "rootfs.sqfs"),
  ).toMatchObject({ artifact_format: "squashfs", artifact_kind: "container" });
});

it("inventories superblock facts, files, directories and symlinks", async () => {
  const tree = sampleSquashfsTree().filter((node) => node.name !== "dev");
  const snapshot = await scanCanonicalArtifactInventory(
    await writeCarrier("rootfs.sqfs", buildSquashfsImage(tree)),
  );
  expect(snapshot.manifest.root_format).toBe("squashfs");
  expect(snapshot.coverage.status).toBe("complete");
  expect(snapshot.limitations).toContain(
    SQUASHFS_IMAGE_LIMITATIONS.inventoryScope,
  );
  expect(
    snapshot.occurrences.find((row) => row.logical_path === ".")
      ?.format_metadata,
  ).toMatchObject({
    kind: "squashfs-image",
    magic: "hsqs",
    version: "4.0",
    compressor: "gzip",
    block_size: 4096,
    inode_count: 10,
    inventory: "available",
    file_count: 5,
    directory_count: 4,
    symlink_count: 1,
    special_count: 0,
  });
  const busybox = snapshot.occurrences.find(
    (row) => row.logical_path === "bin/busybox",
  );
  expect(busybox).toMatchObject({
    format_metadata: {
      kind: "squashfs-entry",
      mode: 0o755,
      link_count: 2,
      data_block_count: 3,
      sparse_block_count: 1,
      fragment_tail_bytes: 24,
    },
  });
  expect(busybox?.format_metadata).not.toHaveProperty("stored_path_hex");
  expect(
    snapshot.occurrences.find((row) => row.logical_path === "etc")
      ?.format_metadata,
  ).toMatchObject({ kind: "squashfs-entry", link_count: 3 });
  const init = snapshot.occurrences.find(
    (row) => row.logical_path === "sbin/init",
  );
  expect(
    snapshot.nodes.find((node) => node.artifact_id === init?.artifact_id)
      ?.sha256,
  ).toBe(sha256(squashfsSampleBinary()));
});

it("streams regular files and reports device nodes and fifos as omissions", async () => {
  const path = await writeCarrier(
    "rootfs.sqfs",
    buildSquashfsImage(sampleSquashfsTree(), { compressor: "zstd" }),
  );
  const reader = new SquashfsImageArtifactReader(path);
  try {
    const omissions: ArtifactTraversalOmission[] = [];
    const entries = [];
    for await (const entry of reader.entries(undefined, {
      onOmission: (value) => omissions.push(value),
    }))
      entries.push(entry);
    expect(omissions).toEqual([
      { path: "dev/console", kind: "character-device" },
      { path: "dev/initctl", kind: "fifo" },
    ]);
    expect(entries.find((entry) => entry.path === "bin/sh")).toMatchObject({
      kind: "symlink",
      linkTarget: { text: "busybox" },
      declaredSize: null,
    });
    expect(entries.find((entry) => entry.path === "etc")).toMatchObject({
      kind: "directory",
    });
    const busybox = entries.find((entry) => entry.path === "bin/busybox")!;
    expect(busybox).toMatchObject({ executable: true, declaredSize: 12312 });
    expect("inode" in busybox).toBe(false);
    expect(sha256(await buffer(await reader.open(busybox)))).toBe(
      sha256(squashfsSampleBinary()),
    );
  } finally {
    await reader.close();
  }
});

it("extracts files and symlinks without following them", async () => {
  const path = await writeCarrier(
    "rootfs.sqfs",
    buildSquashfsImage(sampleSquashfsTree(), { compressor: "lz4" }),
  );
  const resourceScope = new ArtifactResourceScope();
  try {
    const extracted = await extractArtifact({
      inputPath: path,
      inputFormat: "squashfs",
      outputRoot: join(path, "..", "out"),
      environment: process.env,
      integrityPolicy: "fail",
      resourceScope,
    });
    expect(extracted.containment_verified).toBe(true);
    expect(
      sha256(await readFile(join(extracted.output_root, "bin/busybox"))),
    ).toBe(sha256(squashfsSampleBinary()));
    expect(
      await readFile(join(extracted.output_root, "etc/config/network"), "utf8"),
    ).toBe("config interface 'lan'\n");
    const link = join(extracted.output_root, "bin/sh");
    if ((await lstat(link).catch(() => undefined))?.isSymbolicLink())
      expect(await readlink(link)).toBe("busybox");
  } finally {
    await resourceScope.close();
  }
});

it("reports an xz image's superblock with a named limitation instead of failing", async () => {
  const snapshot = await scanCanonicalArtifactInventory(
    await writeCarrier(
      "rootfs.sqfs",
      withSquashfsCompressorId(buildSquashfsImage(sampleSquashfsTree()), 4),
    ),
  );
  expect(snapshot.manifest.root_format).toBe("squashfs");
  expect(snapshot.coverage.status).toBe("unknown");
  expect(snapshot.limitations).toContain(squashfsCompressorLimitation("xz"));
  expect(
    snapshot.occurrences.find((row) => row.logical_path === ".")
      ?.format_metadata,
  ).toMatchObject({
    kind: "squashfs-image",
    compressor: "xz",
    compressor_id: 4,
    inventory: "unavailable",
  });
  expect(snapshot.occurrences.map((row) => row.logical_path)).toEqual(["."]);
});

it("refuses an inode count above the allowance with typed limit facts", async () => {
  const bytes = buildSquashfsImage(sampleSquashfsTree());
  bytes.writeUInt32LE(SQUASHFS_MAX_INODES + 1, 4);
  const reader = new SquashfsImageArtifactReader(
    await writeCarrier("huge.sqfs", bytes),
  );
  try {
    await expect(
      (async () => {
        for await (const _entry of reader.entries()) void _entry;
      })(),
    ).rejects.toMatchObject({
      reason: "limit",
      boundary: "capacity",
      parserLimit: {
        name: SQUASHFS_INODE_COUNT_LIMIT,
        maximum: SQUASHFS_MAX_INODES,
      },
      fixedAllowance: {
        kind: "parser",
        name: `The ${SQUASHFS_INODE_COUNT_LIMIT} allowance`,
        limit: SQUASHFS_MAX_INODES,
        unit: "inodes",
      },
    });
  } finally {
    await reader.close();
  }
});

it("refuses a corrupt data block when the file is read", async () => {
  const bytes = buildSquashfsImage(sampleSquashfsTree());
  bytes.fill(0xee, 96, 140);
  const reader = new SquashfsImageArtifactReader(
    await writeCarrier("corrupt.sqfs", bytes),
  );
  try {
    const entries = [];
    for await (const entry of reader.entries()) entries.push(entry);
    const busybox = entries.find((entry) => entry.path === "bin/busybox")!;
    await expect(buffer(await reader.open(busybox))).rejects.toMatchObject({
      reason: "malformed",
    });
  } finally {
    await reader.close();
  }
});

it("refuses colliding display paths before writing and can select either stored name", async () => {
  const path = await writeCarrier(
    "names.sqfs",
    buildSquashfsImage([
      { kind: "file", name: Buffer.from([0xff]), data: Buffer.from("latin") },
      {
        kind: "file",
        name: Buffer.from([0xc3, 0xbf]),
        data: Buffer.from("utf"),
      },
    ]),
  );
  const snapshot = await scanCanonicalArtifactInventory(path);
  const entries = snapshot.occurrences.filter(
    (entry) => entry.logical_path === "ÿ",
  );
  expect(entries).toHaveLength(2);
  const nodes = new Map(snapshot.nodes.map((node) => [node.artifact_id, node]));
  const outputRoot = join(path, "..", "collision");
  const resourceScope = new ArtifactResourceScope();
  try {
    await expect(
      extractArtifact({
        inputPath: path,
        inputFormat: "squashfs",
        outputRoot,
        environment: process.env,
        integrityPolicy: "fail",
        resourceScope,
      }),
    ).rejects.toThrow("path collision");
    await expect(lstat(outputRoot)).rejects.toMatchObject({ code: "ENOENT" });
    for (const [index, entry] of entries.entries()) {
      const extracted = await extractArtifact({
        inputPath: path,
        inputFormat: "squashfs",
        outputRoot: join(path, "..", "selected-" + String(index)),
        occurrenceIds: [entry.occurrence_id],
        environment: process.env,
        integrityPolicy: "fail",
        resourceScope,
      });
      expect(sha256(await readFile(join(extracted.output_root, "ÿ")))).toBe(
        nodes.get(entry.artifact_id!)!.sha256,
      );
    }
  } finally {
    await resourceScope.close();
  }
});

it("inventories a Windows-absolute root directory under a safe logical path", async () => {
  const snapshot = await scanCanonicalArtifactInventory(
    await writeCarrier(
      "drive.sqfs",
      buildSquashfsImage([
        {
          kind: "directory",
          name: "C:",
          children: [{ kind: "file", name: "a", data: Buffer.from("payload") }],
        },
      ]),
    ),
  );
  expect(snapshot.coverage.status).toBe("complete");
  expect(
    snapshot.occurrences.find((row) => row.logical_path === "entry-0")
      ?.format_metadata,
  ).toMatchObject({
    kind: "squashfs-entry",
    stored_path_hex: "433a",
  });
  expect(
    snapshot.occurrences.find((row) => row.logical_path === "entry-0/a")
      ?.format_metadata,
  ).toMatchObject({
    kind: "squashfs-entry",
    stored_path_hex: "433a2f61",
  });
  expect(
    snapshot.occurrences.some((row) => row.logical_path.startsWith("C:")),
  ).toBe(false);
});

it("inventories a file and a directory whose names normalize to one path", async () => {
  const snapshot = await scanCanonicalArtifactInventory(
    await writeCarrier(
      "unicode.sqfs",
      buildSquashfsImage([
        {
          kind: "directory",
          name: "e\u0301",
          children: [{ kind: "file", name: "a", data: Buffer.from("inner") }],
        },
        { kind: "file", name: "\u00e9", data: Buffer.from("outer") },
      ]),
    ),
  );
  expect(snapshot.coverage.status).toBe("complete");
  expect(snapshot.occurrences.map((row) => row.logical_path)).toEqual(
    expect.arrayContaining(["\u00e9", "\u00e9/a", "\u00e9-1"]),
  );
  expect(
    snapshot.occurrences.find((row) => row.logical_path === "\u00e9-1")
      ?.format_metadata,
  ).toMatchObject({ kind: "squashfs-entry", stored_path_hex: "c3a9" });
});

it("distinguishes non-UTF-8 ff from UTF-8 c3bf in compare_artifacts with identical bytes and permissions", async () => {
  const data = Buffer.from("same payload bytes");
  const mode = 0o644;
  const inventoryFor = async (
    filename: string,
    nodes: Parameters<typeof buildSquashfsImage>[0],
  ) => {
    const path = await writeCarrier(filename, buildSquashfsImage(nodes));
    const inventory = artifactInventoryResultSchema.parse(
      await scanCanonicalArtifactInventory(path),
    );
    return {
      inventory,
      evidence: observedFileInventoryEvidence(inventory, filename, "squashfs"),
    };
  };

  const latin1 = await inventoryFor("latin1.sqfs", [
    { kind: "file", name: Buffer.from([0xff]), data, mode },
  ]);
  const utf8 = await inventoryFor("utf8.sqfs", [
    { kind: "file", name: Buffer.from([0xc3, 0xbf]), data, mode },
  ]);

  const latin1Entry = latin1.inventory.occurrences.find(
    (entry) => entry.logical_path === "\u00ff",
  );
  const utf8Entry = utf8.inventory.occurrences.find(
    (entry) => entry.logical_path === "\u00ff",
  );
  expect(latin1Entry?.format_metadata).toMatchObject({
    kind: "squashfs-entry",
    mode,
    stored_path_hex: "ff",
  });
  expect(utf8Entry?.format_metadata).toMatchObject({
    kind: "squashfs-entry",
    mode,
  });
  expect(utf8Entry?.format_metadata).not.toHaveProperty("stored_path_hex");

  const diff = compareArtifacts(latin1.evidence, utf8.evidence);
  expect(diff.status).toBe("changed");
  expect(
    diff.changes.find((change) => change.logical_path === "\u00ff"),
  ).toMatchObject({
    classification: "changed",
    dimensions: ["metadata"],
  });

  const sameLatin1 = await inventoryFor("latin1-copy.sqfs", [
    { kind: "file", name: Buffer.from([0xff]), data, mode },
  ]);
  expect(compareArtifacts(latin1.evidence, sameLatin1.evidence)).toMatchObject({
    status: "unchanged",
    changes: [],
  });

  const sameUtf8 = await inventoryFor("utf8-copy.sqfs", [
    { kind: "file", name: Buffer.from([0xc3, 0xbf]), data, mode },
  ]);
  expect(compareArtifacts(utf8.evidence, sameUtf8.evidence)).toMatchObject({
    status: "unchanged",
    changes: [],
  });

  const nestedLatin1 = await inventoryFor("nested-latin1.sqfs", [
    {
      kind: "directory",
      name: "d",
      children: [{ kind: "file", name: Buffer.from([0xff]), data, mode }],
    },
  ]);
  const nestedUtf8 = await inventoryFor("nested-utf8.sqfs", [
    {
      kind: "directory",
      name: "d",
      children: [{ kind: "file", name: Buffer.from([0xc3, 0xbf]), data, mode }],
    },
  ]);
  expect(
    nestedLatin1.inventory.occurrences.find(
      (entry) => entry.logical_path === "d/\u00ff",
    )?.format_metadata,
  ).toMatchObject({
    kind: "squashfs-entry",
    mode,
    stored_path_hex: "642fff",
  });
  expect(
    nestedUtf8.inventory.occurrences.find(
      (entry) => entry.logical_path === "d/\u00ff",
    )?.format_metadata,
  ).not.toHaveProperty("stored_path_hex");
  expect(
    compareArtifacts(nestedLatin1.evidence, nestedUtf8.evidence).changes.find(
      (change) => change.logical_path === "d/\u00ff",
    ),
  ).toMatchObject({
    classification: "changed",
    dimensions: ["metadata"],
  });
});
