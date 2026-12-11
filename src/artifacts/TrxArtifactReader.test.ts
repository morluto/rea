import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { buffer } from "node:stream/consumers";

import { expect, it } from "vitest";

import { TrxArtifactReader } from "./TrxArtifactReader.js";
import { extractArtifact } from "./extraction/ArtifactExtraction.js";
import { ArtifactResourceScope } from "../resources/ArtifactResourceScope.js";
import { TRX_MAGIC } from "../domain/firmware/trx.js";
import { buildTrxImage } from "../domain/firmware/trx.fixture.js";
import { classifyArtifactBytesAtPath } from "../../tests/fixtures/artifactClassification.js";
import { collectEntries } from "../../tests/fixtures/artifactEntries.js";
import { scanCanonicalArtifactInventory } from "../../tests/fixtures/artifactInventory.js";
import {
  createTestTempDirectory,
  createTestTempFile,
} from "../../tests/fixtures/temporaryDirectory.js";

const writeTrx = (name: string, bytes: Buffer): Promise<string> =>
  createTestTempFile("rea-trx-", name, bytes);

const loader = Buffer.from([0x5d, 0x00, 0x00, 0x80, 0x00, 0x01, 0x02]);
const kernel = Buffer.from("kernel-lzma-bytes");
const rootfs = Buffer.from("hsqs-rootfs-bytes");

it("classifies TRX bytes as a container by content, not by suffix", () => {
  expect(classifyArtifactBytesAtPath("firmware.bin", buildTrxImage())).toEqual({
    kind: "container",
    format: "trx",
  });
});

it("inventories and extracts each partition of a version 1 image", async () => {
  const image = buildTrxImage({
    flags: 0x2,
    partitions: [loader, kernel, rootfs],
  });
  const path = await writeTrx("router.trx", image);
  const snapshot = await scanCanonicalArtifactInventory(path);
  expect(snapshot.manifest.root_format).toBe("trx");
  expect(snapshot.coverage.status).toBe("complete");
  expect(snapshot.limitations.join(" ")).toContain("not decompressed");
  const root = snapshot.occurrences.find((row) => row.logical_path === ".");
  expect(root).toMatchObject({ artifact_kind: "container" });
  expect(root?.format_metadata).toEqual({
    kind: "trx",
    magic: TRX_MAGIC,
    version: 1,
    header_size: 28,
    declared_length: image.length,
    header_crc32: image.readUInt32LE(8),
    crc_verified: true,
    flags: 0x2,
    offsets: [28, 28 + loader.length, 28 + loader.length + kernel.length],
    partition_count: 3,
    trailing_bytes: 0,
  });
  expect(
    snapshot.occurrences
      .filter((row) => row.logical_path !== ".")
      .map((row) => [row.logical_path, row.declared_size, row.format_metadata]),
  ).toEqual([
    ["partition-0.bin", loader.length, { kind: "trx-entry", slot: 0 }],
    ["partition-1.bin", kernel.length, { kind: "trx-entry", slot: 1 }],
    ["partition-2.bin", rootfs.length, { kind: "trx-entry", slot: 2 }],
  ]);

  const outDir = await createTestTempDirectory("rea-trx-out-");
  const resourceScope = new ArtifactResourceScope();
  try {
    const extracted = await extractArtifact({
      inputPath: path,
      inputFormat: "trx",
      outputRoot: join(outDir, "out"),
      environment: process.env,
      integrityPolicy: "fail",
      resourceScope,
    });
    for (const [name, bytes] of [
      ["partition-0.bin", loader],
      ["partition-1.bin", kernel],
      ["partition-2.bin", rootfs],
    ] as const)
      expect(
        (await readFile(join(extracted.output_root, name))).equals(bytes),
      ).toBe(true);
  } finally {
    await resourceScope.close();
  }
});

it("reads the fourth partition of a version 2 image", async () => {
  const binHeader = Buffer.from("model-bin-header");
  const path = await writeTrx(
    "router-v2.trx",
    buildTrxImage({
      version: 2,
      partitions: [loader, kernel, rootfs, binHeader],
    }),
  );
  const reader = new TrxArtifactReader(path);
  try {
    const entries = await collectEntries(reader);
    expect(entries.map((entry) => entry.path)).toEqual([
      "partition-0.bin",
      "partition-1.bin",
      "partition-2.bin",
      "partition-3.bin",
    ]);
    expect(
      (await buffer(await reader.open(entries[3]!))).equals(binHeader),
    ).toBe(true);
  } finally {
    await reader.close();
  }
  const snapshot = await scanCanonicalArtifactInventory(path);
  expect(
    snapshot.occurrences.find((row) => row.logical_path === ".")
      ?.format_metadata,
  ).toMatchObject({ version: 2, header_size: 32, partition_count: 4 });
});

it("keeps the last partition's padding and leaves bytes after len unexposed", async () => {
  const appended = Buffer.from("vendor-footer");
  const image = buildTrxImage({
    partitions: [kernel, rootfs],
    offsets: [28, 28 + kernel.length, 0],
    padding: 7,
    trailingBytes: appended,
  });
  const declaredLength = image.length - appended.length;
  const path = await writeTrx("router-padded.trx", image);
  const snapshot = await scanCanonicalArtifactInventory(path);
  expect(snapshot.coverage.status).toBe("unknown");
  expect(snapshot.limitations).toContain(
    `${String(appended.length)} byte(s) after the TRX image, starting at offset ${String(declaredLength)}, were not exposed as entries.`,
  );
  expect(
    snapshot.occurrences.find((row) => row.logical_path === ".")
      ?.format_metadata,
  ).toMatchObject({ crc_verified: true, trailing_bytes: appended.length });
  expect(
    snapshot.occurrences.find((row) => row.logical_path === "partition-1.bin")
      ?.declared_size,
  ).toBe(rootfs.length + 7);
});

it("reports a gap before the first partition and an image with none", async () => {
  const gapped = await writeTrx(
    "router-gap.trx",
    buildTrxImage({ partitions: [Buffer.alloc(4), kernel], offsets: [0, 32] }),
  );
  const gappedSnapshot = await scanCanonicalArtifactInventory(gapped);
  expect(gappedSnapshot.coverage.status).toBe("unknown");
  expect(gappedSnapshot.limitations).toContain(
    "4 byte(s) between the 28-byte header and offsets[1] were not exposed as entries.",
  );

  const empty = await writeTrx(
    "router-empty.trx",
    buildTrxImage({ partitions: [], offsets: [], padding: 16 }),
  );
  const emptySnapshot = await scanCanonicalArtifactInventory(empty);
  expect(emptySnapshot.coverage.status).toBe("unknown");
  expect(emptySnapshot.limitations.join(" ")).toContain(
    "declares no partition",
  );
  expect(
    emptySnapshot.occurrences.filter((row) => row.logical_path !== "."),
  ).toEqual([]);
});

it("fails closed on a CRC mismatch and records it under record-and-continue", async () => {
  const path = await writeTrx(
    "router-bad-crc.trx",
    buildTrxImage({ corruptCrc: true }),
  );
  await expect(scanCanonicalArtifactInventory(path)).rejects.toMatchObject({
    reason: "integrity",
    integrityCheck: "declared-digest",
    details: { logicalPath: ".", algorithm: "dfu-crc32" },
  });

  const continued = await scanCanonicalArtifactInventory(path, {
    integrity: "record-and-continue",
  });
  expect(continued.manifest.root_format).toBe("trx");
  expect(
    continued.occurrences.find((row) => row.logical_path === ".")
      ?.format_metadata,
  ).toMatchObject({ kind: "trx", crc_verified: false });
  expect(continued.integrity_contradictions).toEqual([
    expect.objectContaining({ logical_path: ".", algorithm: "dfu-crc32" }),
  ]);
});

it.each([
  ["a truncated image", buildTrxImage().subarray(0, 40), /truncated/u],
  [
    "offsets out of order",
    buildTrxImage({ offsets: [28, 40, 34] }),
    /does not follow offsets\[1\]/u,
  ],
  [
    "an offset inside the header",
    buildTrxImage({ offsets: [16, 34, 40] }),
    /points inside the 28-byte header/u,
  ],
])("refuses %s", async (_label, bytes, pattern) => {
  const path = await writeTrx("router-bad.trx", bytes);
  await expect(scanCanonicalArtifactInventory(path)).rejects.toThrow(pattern);
});
