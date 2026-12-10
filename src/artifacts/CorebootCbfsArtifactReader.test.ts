import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { compareArtifacts } from "../domain/artifactComparison.js";
import { createArtifactInspection } from "../domain/artifactInspection.js";
import { createEvidence } from "../domain/evidence.js";
import {
  artifactInventorySummarySchema,
  projectArtifactInventoryView,
} from "../domain/analysisView/artifactInventoryView.js";
import { summarizeCorebootCbfs } from "../domain/analysisView/corebootCbfsSummary.js";
import { COREBOOT_FMAP_MAX_AREAS } from "../domain/firmware/corebootCbfs.js";
import {
  buildCorebootCbfsRom,
  buildSyntheticSelfPayload,
} from "../domain/firmware/corebootCbfs.fixture.js";
import { ArtifactResourceScope } from "../resources/ArtifactResourceScope.js";
import { extractArtifact } from "./extraction/ArtifactExtraction.js";
import { scanCanonicalArtifactInventory } from "../../tests/fixtures/artifactInventory.js";
import {
  createTestTempDirectory,
  createTestTempFile,
} from "../../tests/fixtures/temporaryDirectory.js";

const writeRom = (name: string, bytes: Buffer): Promise<string> =>
  createTestTempFile("rea-cbfs-", name, bytes);

const inventoryEvidence = async (path: string) => {
  const inventory = await scanCanonicalArtifactInventory(path);
  return createEvidence(
    {
      kind: "archive",
      path,
      sha256: inventory.manifest.root_sha256,
      format: "coreboot-cbfs",
    },
    { id: "native", name: "Native", version: "1" },
    {
      operation: "inventory_artifact",
      parameters: {},
      result: inventory,
    },
  );
};

describe("CorebootCbfsArtifactReader", () => {
  it("inventories FMAP + CBFS members, extracts uncompressed payloads byte-for-byte, and keeps compressed members stored", async () => {
    const configBytes = Buffer.from("CONFIG_MAINBOARD_DIR=emulation/qemu\n");
    const payloadBytes = buildSyntheticSelfPayload(0x0010_0000n);
    const romBytes = buildCorebootCbfsRom({
      entries: [
        {
          name: "fallback/romstage",
          type: 0x11,
          data: Buffer.from("STAGE_BODY_V1"),
          compression: "none",
          stageHeader: {
            loadAddress: 0xfffe_0000n,
            entryOffset: 0x10,
            memoryLength: 0x1000,
          },
        },
        {
          name: "fallback/payload",
          type: 0x20,
          data: payloadBytes,
          compression: "none",
        },
        {
          name: "config",
          type: 0x50,
          data: configBytes,
          compression: "none",
        },
        {
          name: "",
          type: 0xffff_ffff, // empty gap -> counted, not exposed
          data: Buffer.alloc(64, 0xff),
        },
        {
          name: "fallback/ramstage",
          type: 0x11,
          data: Buffer.from([0x5d, 0x00, 0x00, 0x80, 0x00, 0x11, 0x22]),
          compression: "lzma",
          decompressedSize: 8192,
        },
      ],
    });
    const path = await writeRom("coreboot.rom", romBytes);

    const snapshot = await scanCanonicalArtifactInventory(path);
    expect(snapshot.manifest.root_format).toBe("coreboot-cbfs");
    expect(snapshot.coverage).toMatchObject({
      scope: "container-entries",
      status: "complete",
    });

    const rootOcc = snapshot.occurrences.find((o) => o.logical_path === ".");
    expect(rootOcc?.format_metadata).toMatchObject({
      kind: "coreboot-cbfs",
      file_count: 5, // master header + 4 non-empty files
      empty_entry_count: 1,
      compressed_file_count: 1,
      stage_count: 2,
      payload_count: 1,
    });

    if (rootOcc?.format_metadata?.kind === "coreboot-cbfs") {
      const summary = summarizeCorebootCbfs(rootOcc.format_metadata);
      expect(summary.kind).toBe("coreboot-cbfs-summary");
      expect(summary.has_fmap).toBe(true);
      expect(summary.architecture).toBe("x86");
    }

    const configOcc = snapshot.occurrences.find(
      (o) => o.logical_path === "cbfs/config",
    );
    const payloadOcc = snapshot.occurrences.find(
      (o) => o.logical_path === "cbfs/fallback/payload",
    );
    const ramstageOcc = snapshot.occurrences.find(
      (o) => o.logical_path === "cbfs/fallback/ramstage",
    );
    expect(configOcc).toBeDefined();
    expect(payloadOcc?.format_metadata).toMatchObject({
      kind: "coreboot-cbfs-entry",
      cbfs_type: "self",
      payload_entry_point: "0x100000",
      payload_segment_count: 1,
    });
    expect(ramstageOcc?.format_metadata).toMatchObject({
      kind: "coreboot-cbfs-entry",
      compression: "lzma",
      decompressed_size: 8192,
    });

    const outDir = await createTestTempDirectory("rea-cbfs-extract-");
    const resourceScope = new ArtifactResourceScope();
    try {
      const extracted = await extractArtifact({
        inputPath: path,
        inputFormat: "coreboot-cbfs",
        outputRoot: join(outDir, "out"),
        occurrenceIds: [configOcc!.occurrence_id, payloadOcc!.occurrence_id],
        environment: process.env,
        integrityPolicy: "fail",
        resourceScope,
      });
      expect(extracted.artifacts).toHaveLength(2);
      const cfgOut = extracted.artifacts.find((a) =>
        a.relative_path.endsWith("config"),
      )!;
      const payOut = extracted.artifacts.find((a) =>
        a.relative_path.endsWith("payload"),
      )!;
      expect(
        (
          await readFile(join(extracted.output_root, cfgOut.relative_path))
        ).equals(configBytes),
      ).toBe(true);
      expect(
        (
          await readFile(join(extracted.output_root, payOut.relative_path))
        ).equals(payloadBytes),
      ).toBe(true);
    } finally {
      await resourceScope.close();
    }
  });

  it("semantically compares stage metadata and component changes via compare_artifacts", async () => {
    const stageData = Buffer.from("IDENTICAL_STAGE_BYTES");
    const romA = await writeRom(
      "rom_a.rom",
      buildCorebootCbfsRom({
        entries: [
          {
            name: "fallback/romstage",
            type: 0x11,
            data: stageData,
            stageHeader: {
              loadAddress: 0xfffe_0000n,
              entryOffset: 0x10,
              memoryLength: 0x1000,
            },
          },
          { name: "config", type: 0x50, data: Buffer.from("VER=1\n") },
        ],
      }),
    );
    const romB = await writeRom(
      "rom_b.rom",
      buildCorebootCbfsRom({
        entries: [
          {
            name: "fallback/romstage",
            type: 0x11,
            data: stageData,
            stageHeader: {
              loadAddress: 0xfffe_4000n, // load address shifted!
              entryOffset: 0x10,
              memoryLength: 0x1000,
            },
          },
          { name: "config", type: 0x50, data: Buffer.from("VER=1\n") },
        ],
      }),
    );

    const cmp = compareArtifacts(
      await inventoryEvidence(romA),
      await inventoryEvidence(romB),
    );
    expect(cmp.status).toBe("changed");
    expect(
      cmp.changes.find((c) => c.logical_path === "cbfs/config"),
    ).toBeUndefined();
    const stageDiff = cmp.changes.find(
      (c) => c.logical_path === "cbfs/fallback/romstage",
    );
    expect(stageDiff?.classification).toBe("changed");
    expect(stageDiff?.dimensions).toEqual(["metadata"]);
  });

  it("handles 4096-byte aligned members, discovered 128-byte alignment, flat-name conflicts, broken BCZL attributes, damaged tails, 4-byte FMAP, FMAP limit refusal, and summary hash counts", async () => {
    // 1. Discovered 128-byte alignment without EOF pointer + 4096-padded FSP + flat-name conflicts + broken BCZL!
    const fspBytes = Buffer.from("FSP_ALIGNED_4096_BYTES");
    const shortBczl = Buffer.alloc(12);
    shortBczl.write("BCZL", 0, "ascii");
    shortBczl.writeUInt32BE(12, 4);
    shortBczl.writeUInt32BE(1, 8);

    const rom = buildCorebootCbfsRom({
      includeFmap: true,
      fmapOffset: 4, // 4-byte-aligned FMAP
      cbfsStart: 0x2000, // beyond 4 KiB recognition scan window!
      includeMasterHeader: true,
      writeEofPointer: false, // force master header discovery during walk!
      alignment: 128,
      romSize: 0x8000,
      entries: [
        {
          name: "fsp.bin",
          type: 0x60,
          data: fspBytes,
          dataOffset: 4096,
        },
        { name: "a", type: 0x50, data: Buffer.from("FILE_A") },
        { name: "a/b", type: 0x50, data: Buffer.from("FILE_AB") },
        { name: "config", type: 0x50, data: Buffer.from("CFG_1") },
        { name: "config", type: 0x50, data: Buffer.from("CFG_2") },
        {
          name: "fallback/corrupt_stage",
          type: 0x11,
          data: Buffer.from("UNKNOWN_COMP_STAGE"),
          rawAttributes: shortBczl,
        },
      ],
    });
    const path = await writeRom("cbfs_edge_cases.rom", rom);
    const snapshot = await scanCanonicalArtifactInventory(path);
    expect(snapshot.manifest.root_format).toBe("coreboot-cbfs");
    expect(snapshot.coverage.status).toBe("unknown"); // broken BCZL sets unknown coverage

    const rootOcc = snapshot.occurrences.find((o) => o.logical_path === ".");
    expect(rootOcc?.format_metadata).toMatchObject({
      kind: "coreboot-cbfs",
      cbfs_alignment: 128,
      file_count: 7, // master header + 6 members (all found after 128B align & 4096 padding!)
      exposed_file_count: 7,
      omitted_file_count: 0,
    });

    const corruptStageOcc = snapshot.occurrences.find(
      (o) =>
        o.format_metadata?.kind === "coreboot-cbfs-entry" &&
        o.format_metadata.cbfs_name === "fallback/corrupt_stage",
    );
    expect(corruptStageOcc?.format_metadata).toMatchObject({
      kind: "coreboot-cbfs-entry",
      compression: "unknown",
    });

    // Extract fsp.bin, a, a/b, and both configs together to prove zero path conflicts!
    const fileOccs = snapshot.occurrences.filter(
      (o) => o.logical_path !== "." && o.entry_kind === "file",
    );
    const outDir = await createTestTempDirectory("rea-cbfs-flat-extract-");
    const resourceScope = new ArtifactResourceScope();
    try {
      const extracted = await extractArtifact({
        inputPath: path,
        inputFormat: "coreboot-cbfs",
        outputRoot: join(outDir, "out"),
        occurrenceIds: fileOccs.map((o) => o.occurrence_id),
        environment: process.env,
        integrityPolicy: "fail",
        resourceScope,
      });
      expect(extracted.artifacts).toHaveLength(fileOccs.length);
      const fspOut = extracted.artifacts.find((a) =>
        a.relative_path.endsWith("fsp.bin"),
      )!;
      expect(
        (
          await readFile(join(extracted.output_root, fspOut.relative_path))
        ).equals(fspBytes),
      ).toBe(true);
    } finally {
      await resourceScope.close();
    }

    // Broken BCZL stage must NOT cause inspect_artifact to recommend uncompressed code analysis.
    const evidence = createEvidence(
      {
        kind: "archive",
        path,
        sha256: snapshot.manifest.root_sha256,
        format: "coreboot-cbfs",
      },
      { id: "native", name: "Native", version: "1" },
      { operation: "inventory_artifact", parameters: {}, result: snapshot },
    );
    const inspection = createArtifactInspection(evidence);
    expect(
      inspection.next_probes.some(
        (p) => p.operation === "inspect_firmware_architecture_candidates",
      ),
    ).toBe(false);

    // Summary view must include available_hash_status_counts and coreboot-cbfs-summary.
    const summaryView = projectArtifactInventoryView(
      {
        predicateType: evidence.predicate_type,
        evidenceId: evidence.evidence_id,
        operation: "inventory_artifact",
        subject: evidence.subject,
        artifact: { path, sha256: snapshot.manifest.root_sha256 },
        normalizedResult: snapshot,
        limitations: [],
        sealedResult: false,
      },
      { kind: "summary" },
    );
    expect(summaryView.ok).toBe(true);
    if (summaryView.ok && summaryView.value.kind === "summary") {
      const summary = artifactInventorySummarySchema.parse(
        summaryView.value.summary,
      );
      expect(summary.root_format_metadata).toMatchObject({
        kind: "coreboot-cbfs-summary",
      });
      expect(summary.available_hash_status_counts).toBeDefined();
    }

    // 2. Non-erased damaged trailing bytes after valid entries must mark coverage unknown.
    const damagedRom = buildCorebootCbfsRom({
      entries: [{ name: "config", type: 0x50, data: Buffer.from("OK=1\n") }],
    });
    damagedRom.write("DAMAGED_NON_LARCHIVE_BYTES", 0x1000, "ascii");
    const damagedPath = await writeRom("damaged_tail.rom", damagedRom);
    const damagedSnap = await scanCanonicalArtifactInventory(damagedPath);
    expect(damagedSnap.coverage.status).toBe("unknown");
    expect(
      damagedSnap.limitations.some((l) =>
        l.includes("non-erased trailing byte(s) remain unexamined"),
      ),
    ).toBe(true);

    // 3. FMAP exceeding fixed area allowance is refused with a structured fixed-ceiling failure.
    const hugeFmap = Buffer.alloc(128, 0xff);
    hugeFmap.fill(0, 0, 56);
    hugeFmap.write("__FMAP__", 0, "ascii");
    hugeFmap[8] = 1;
    hugeFmap[9] = 1;
    hugeFmap.writeUInt32LE(hugeFmap.length, 18);
    hugeFmap.write("FLASH", 22, "ascii");
    hugeFmap.writeUInt16LE(COREBOOT_FMAP_MAX_AREAS + 1, 54);
    const hugeFmapPath = await writeRom("huge_fmap.rom", hugeFmap);
    await expect(scanCanonicalArtifactInventory(hugeFmapPath)).rejects.toThrow(
      /FMAP area allowance|representation allowance/u,
    );

    // 4. Long UTF-8 filename split across the 256-byte boundary + deeply nested key flattening.
    const splitUtf8Name = `${"a".repeat(231)}é`;
    const deepNestedName = Array.from(
      { length: 64 },
      (_, i) => `seg${String(i)}`,
    ).join("/");
    const longNameRom = buildCorebootCbfsRom({
      romSize: 0x4000,
      entries: [
        { name: splitUtf8Name, type: 0x50, data: Buffer.from("UTF8_SPLIT") },
        { name: deepNestedName, type: 0x50, data: Buffer.from("DEEP_FLAT") },
        { name: "after_long", type: 0x50, data: Buffer.from("AFTER_LONG") },
      ],
    });
    const longNamePath = await writeRom("long_utf8_and_deep.rom", longNameRom);
    const longSnap = await scanCanonicalArtifactInventory(longNamePath);
    expect(longSnap.coverage.status).toBe("complete");
    expect(
      longSnap.occurrences.some(
        (o) =>
          o.format_metadata?.kind === "coreboot-cbfs-entry" &&
          o.format_metadata.cbfs_name === splitUtf8Name,
      ),
    ).toBe(true);
    const deepOcc = longSnap.occurrences.find(
      (o) =>
        o.format_metadata?.kind === "coreboot-cbfs-entry" &&
        o.format_metadata.cbfs_name === deepNestedName,
    );
    expect(deepOcc).toBeDefined();
    // Deep key flattened directly under cbfs/ (single slash) without creating 64 nested directory nodes.
    expect(deepOcc?.logical_path.split("/")).toHaveLength(2);
    expect(
      longSnap.occurrences.some((o) => o.logical_path === "cbfs/after_long"),
    ).toBe(true);
  });
});
