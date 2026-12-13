import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { parseBinaryTarget } from "../application/BinaryTargetResolver.js";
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
import { buildIso9660Image } from "../domain/iso9660/iso9660.fixture.js";
import { ArtifactResourceScope } from "../resources/ArtifactResourceScope.js";
import { extractArtifact } from "./extraction/ArtifactExtraction.js";
import { scanCanonicalArtifactInventory } from "../../tests/fixtures/artifactInventory.js";
import {
  createTestTempDirectory,
  createTestTempFile,
} from "../../tests/fixtures/temporaryDirectory.js";
import { buildFfsFile, buildFv } from "../../tests/fixtures/uefiImage.js";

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

    // 5. Legacy ROM without FMAP whose first CBFS record lies past 8 KiB is
    // admitted via EOF-4 ORBC pointer through both BinaryTargetResolver and inventory.
    const legacyRom = buildCorebootCbfsRom({
      includeFmap: false,
      cbfsStart: 0x3000,
      romSize: 0x8000,
      includeMasterHeader: true,
      writeEofPointer: true,
      entries: [
        { name: "config", type: 0x50, data: Buffer.from("LEGACY_EOF4=1\n") },
      ],
    });
    const legacyPath = await writeRom("legacy_eof4.rom", legacyRom);
    const resolvedLegacy = await parseBinaryTarget(legacyPath);
    expect(resolvedLegacy.ok).toBe(true);
    if (resolvedLegacy.ok) {
      expect(resolvedLegacy.value.kind).toBe("archive");
      expect(resolvedLegacy.value.format).toBe("coreboot-cbfs");
    }
    const legacySnap = await scanCanonicalArtifactInventory(legacyPath);
    expect(legacySnap.manifest.root_format).toBe("coreboot-cbfs");
    expect(legacySnap.coverage.status).toBe("complete");
    expect(
      legacySnap.occurrences.some((o) => o.logical_path === "cbfs/config"),
    ).toBe(true);

    // An ISO 9660 image whose trailing file is a sector-aligned legacy Coreboot
    // ROM must keep its ISO 9660 classification in both resolver and inventory.
    const isoWithTrailingRom = buildIso9660Image({
      files: [{ path: "firmware/legacy.rom", bytes: legacyRom }],
    }).bytes;
    const isoPath = await writeRom("with_coreboot.iso", isoWithTrailingRom);
    const resolvedIso = await parseBinaryTarget(isoPath);
    expect(resolvedIso.ok).toBe(true);
    if (resolvedIso.ok) {
      expect(resolvedIso.value.format).toBe("iso9660");
    }
    const isoSnap = await scanCanonicalArtifactInventory(isoPath);
    expect(isoSnap.manifest.root_format).toBe("iso9660");
    expect(
      isoSnap.occurrences.some(
        (o) => o.logical_path.toLowerCase() === "firmware/legacy.rom",
      ),
    ).toBe(true);

    // A >1 MiB legacy no-FMAP Coreboot ROM (first LARCHIVE past 4 KiB, valid
    // EOF-4 ORBC pointer) embedding an uncompressed 16-byte-aligned UEFI volume
    // inside its first MiB must still be admitted as coreboot-cbfs in both routes.
    const embeddedFv = buildFv({
      files: [
        buildFfsFile({
          guid: "11111111-2222-3333-4444-555555555555",
          typeCode: 0x07,
          payload: Buffer.from("EMBEDDED_UEFI_PAYLOAD"),
        }),
      ],
    }).buffer;
    const legacyWithUefiRom = buildCorebootCbfsRom({
      includeFmap: false,
      cbfsStart: 0x3000,
      romSize: 0x11_0000, // > 1 MiB UEFI scan probe window
      includeMasterHeader: true,
      writeEofPointer: true,
      entries: [
        {
          name: "fallback/uefi_fv",
          type: 0x50,
          data: embeddedFv,
          dataOffset: 64, // 16-byte aligned inside first MiB
        },
        { name: "config", type: 0x50, data: Buffer.from("COREBOOT_UEFI=1\n") },
      ],
    });
    const legacyUefiPath = await writeRom(
      "legacy_cbfs_with_uefi.rom",
      legacyWithUefiRom,
    );
    const resolvedLegacyUefi = await parseBinaryTarget(legacyUefiPath);
    expect(resolvedLegacyUefi.ok).toBe(true);
    if (resolvedLegacyUefi.ok) {
      expect(resolvedLegacyUefi.value.format).toBe("coreboot-cbfs");
    }
    const legacyUefiSnap = await scanCanonicalArtifactInventory(legacyUefiPath);
    expect(legacyUefiSnap.manifest.root_format).toBe("coreboot-cbfs");
    expect(
      legacyUefiSnap.occurrences.some((o) => o.logical_path === "cbfs/config"),
    ).toBe(true);

    // 6. Short SELF tables without ENTR or with an unknown segment tag mark
    // coverage unknown with explicit limitations and unreadable payload fields.
    const missingEntrSelf = Buffer.alloc(28, 0);
    missingEntrSelf.write("CODE", 0, "ascii");
    const badTagSelf = Buffer.alloc(56, 0);
    badTagSelf.write("CODE", 0, "ascii");
    badTagSelf.write("BOGS", 28, "ascii");
    const badSelfRom = buildCorebootCbfsRom({
      romSize: 0x4000,
      entries: [
        { name: "fallback/missing_entr", type: 0x20, data: missingEntrSelf },
        { name: "fallback/unknown_tag", type: 0x20, data: badTagSelf },
      ],
    });
    const badSelfPath = await writeRom("bad_self.rom", badSelfRom);
    const badSelfSnap = await scanCanonicalArtifactInventory(badSelfPath);
    expect(badSelfSnap.coverage.status).toBe("unknown");
    expect(
      badSelfSnap.limitations.some((l) =>
        l.includes("ended after 1 segment(s) without an ENTR terminator"),
      ),
    ).toBe(true);
    expect(
      badSelfSnap.limitations.some((l) =>
        l.includes("encountered unknown segment tag 0x424f4753"),
      ),
    ).toBe(true);
    for (const selfPath of [
      "cbfs/fallback/missing_entr",
      "cbfs/fallback/unknown_tag",
    ]) {
      const occ = badSelfSnap.occurrences.find(
        (o) => o.logical_path === selfPath,
      );
      expect(occ?.format_metadata).toMatchObject({
        kind: "coreboot-cbfs-entry",
        payload_entry_point: null,
        payload_segment_count: null,
        payload_segments_compressed: null,
        unreadable_fields: [
          "payload_entry_point",
          "payload_segment_count",
          "payload_segments_compressed",
        ],
      });
    }

    // 7. Unreadable StgH attributes carry per-field unreadability into compare_artifacts:
    // unreadable vs valid and unreadable vs unreadable both report unknown (never definite
    // changed or equal), while genuinely absent vs present StgH still reports definite change.
    const stageBody = Buffer.from("SAME_STAGE_PAYLOAD");
    const shortStgh = Buffer.alloc(16, 0);
    shortStgh.write("StgH", 0, "ascii");
    shortStgh.writeUInt32BE(16, 4);

    const romBadStghA = await writeRom(
      "bad_stgh_a.rom",
      buildCorebootCbfsRom({
        entries: [
          {
            name: "fallback/romstage",
            type: 0x11,
            data: stageBody,
            rawAttributes: shortStgh,
          },
        ],
      }),
    );
    const romBadStghB = await writeRom(
      "bad_stgh_b.rom",
      buildCorebootCbfsRom({
        entries: [
          {
            name: "fallback/romstage",
            type: 0x11,
            data: stageBody,
            rawAttributes: shortStgh,
          },
        ],
      }),
    );
    const romValidStgh = await writeRom(
      "valid_stgh.rom",
      buildCorebootCbfsRom({
        entries: [
          {
            name: "fallback/romstage",
            type: 0x11,
            data: stageBody,
            stageHeader: {
              loadAddress: 0xfffe_0000n,
              entryOffset: 0x10,
              memoryLength: 0x1000,
            },
          },
        ],
      }),
    );
    const romAbsentStgh = await writeRom(
      "absent_stgh.rom",
      buildCorebootCbfsRom({
        entries: [
          {
            name: "fallback/romstage",
            type: 0x11,
            data: stageBody,
          },
        ],
      }),
    );

    const badStghEvA = await inventoryEvidence(romBadStghA);
    const badStghEvB = await inventoryEvidence(romBadStghB);
    const validStghEv = await inventoryEvidence(romValidStgh);
    const absentStghEv = await inventoryEvidence(romAbsentStgh);

    const cmpBadVsValid = compareArtifacts(badStghEvA, validStghEv);
    const badVsValidEntry = cmpBadVsValid.changes.find(
      (c) => c.logical_path === "cbfs/fallback/romstage",
    );
    expect(badVsValidEntry?.classification).toBe("unknown");

    const cmpBadVsBad = compareArtifacts(badStghEvA, badStghEvB);
    const badVsBadEntry = cmpBadVsBad.changes.find(
      (c) => c.logical_path === "cbfs/fallback/romstage",
    );
    expect(badVsBadEntry?.classification).toBe("unknown");

    const cmpAbsentVsValid = compareArtifacts(absentStghEv, validStghEv);
    const absentVsValidEntry = cmpAbsentVsValid.changes.find(
      (c) => c.logical_path === "cbfs/fallback/romstage",
    );
    expect(absentVsValidEntry?.classification).toBe("changed");
    expect(absentVsValidEntry?.dimensions).toEqual(["metadata"]);

    // 8. Truncated FMAP ROM whose declared COREBOOT area extends past EOF must
    // report unknown coverage with an explicit limitation even if surviving
    // prefix LARCHIVE entries end in erased flash.
    const fullFmapRom = buildCorebootCbfsRom({
      romSize: 0x4000,
      entries: [{ name: "config", type: 0x50, data: Buffer.from("TRUNC=1\n") }],
    });
    const truncatedFmapPath = await writeRom(
      "truncated_fmap.rom",
      fullFmapRom.subarray(0, 0x1000),
    );
    const truncSnap = await scanCanonicalArtifactInventory(truncatedFmapPath);
    expect(truncSnap.manifest.root_format).toBe("coreboot-cbfs");
    expect(truncSnap.coverage.status).toBe("unknown");
    expect(
      truncSnap.limitations.some(
        (l) =>
          l.includes('Coreboot FMAP area "COREBOOT"') &&
          l.includes("extends past carrier file size"),
      ),
    ).toBe(true);

    // 9. SELF payload with outer compression "none" but LZMA-compressed CODE
    // segment must NOT trigger the uncompressed code-analysis recommendation.
    const compressedSelf = buildSyntheticSelfPayload(0x0010_0000n);
    compressedSelf.writeUInt32BE(1, 4); // CODE segment compression = LZMA
    const compressedSelfRom = buildCorebootCbfsRom({
      entries: [
        {
          name: "fallback/payload",
          type: 0x20,
          data: compressedSelf,
          compression: "none",
        },
      ],
    });
    const compressedSelfPath = await writeRom(
      "compressed_self.rom",
      compressedSelfRom,
    );
    const compressedSelfSnap =
      await scanCanonicalArtifactInventory(compressedSelfPath);
    const compressedSelfOcc = compressedSelfSnap.occurrences.find(
      (o) => o.logical_path === "cbfs/fallback/payload",
    );
    expect(compressedSelfOcc?.format_metadata).toMatchObject({
      kind: "coreboot-cbfs-entry",
      compression: "none",
      payload_segments_compressed: true,
      unreadable_fields: [],
    });
    const compressedSelfEv = createEvidence(
      {
        kind: "archive",
        path: compressedSelfPath,
        sha256: compressedSelfSnap.manifest.root_sha256,
        format: "coreboot-cbfs",
      },
      { id: "native", name: "Native", version: "1" },
      {
        operation: "inventory_artifact",
        parameters: {},
        result: compressedSelfSnap,
      },
    );
    const compressedSelfInsp = createArtifactInspection(compressedSelfEv);
    expect(
      compressedSelfInsp.next_probes.some(
        (p) => p.operation === "inspect_firmware_architecture_candidates",
      ),
    ).toBe(false);

    // 10. Repeated malformed attributes across many members stay bounded in
    // both per-entry warnings and root coverage limitations.
    const floodAttrs = Buffer.alloc(100 * 8);
    for (let i = 0; i < 100; i++) {
      floodAttrs.write("StgH", i * 8, "ascii");
      floodAttrs.writeUInt32BE(8, i * 8 + 4);
    }
    const floodRom = buildCorebootCbfsRom({
      romSize: 0x2_0000,
      entries: Array.from({ length: 80 }, (_, idx) => ({
        name: `s_${String(idx)}`,
        type: 0x11,
        data: Buffer.alloc(0),
        rawAttributes: floodAttrs,
      })),
    });
    const floodPath = await writeRom("warning_flood.rom", floodRom);
    const floodSnap = await scanCanonicalArtifactInventory(floodPath);
    expect(floodSnap.coverage.status).toBe("unknown");
    expect(floodSnap.limitations.length).toBeLessThanOrEqual(36);
    expect(
      floodSnap.limitations.some((l) =>
        l.includes("additional CBFS per-entry metadata limitation(s) omitted"),
      ),
    ).toBe(true);

    // 11. A zero-length in-bounds COREBOOT area before a populated FW_MAIN_A
    // area is skipped cleanly without a false truncation warning, while a
    // zero-length area placed past EOF still marks coverage unknown.
    const emptyCorebootRom = buildCorebootCbfsRom({
      fmapOffset: 0,
      cbfsStart: 0x400,
      romSize: 0x4000,
      entries: [{ name: "config", type: 0x50, data: Buffer.from("FW_A=1\n") }],
    });
    emptyCorebootRom.writeUInt16LE(4, 54);
    // Area 2 ("COREBOOT"): keep offset 0x400 in bounds, set size = 0.
    emptyCorebootRom.writeUInt32LE(0, 56 + 2 * 42 + 4);
    // Area 3 ("FW_MAIN_A"): holds the actual CBFS region 0x400..0x4000.
    const area3Off = 56 + 3 * 42;
    emptyCorebootRom.fill(0, area3Off, area3Off + 42);
    emptyCorebootRom.writeUInt32LE(0x400, area3Off);
    emptyCorebootRom.writeUInt32LE(0x3c00, area3Off + 4);
    emptyCorebootRom.write("FW_MAIN_A", area3Off + 8, "ascii");
    emptyCorebootRom.writeUInt16LE(0x01, area3Off + 40);
    const emptyCorebootPath = await writeRom(
      "empty_coreboot_then_fw_main_a.rom",
      emptyCorebootRom,
    );
    const emptyCorebootSnap =
      await scanCanonicalArtifactInventory(emptyCorebootPath);
    expect(emptyCorebootSnap.coverage.status).toBe("complete");
    expect(
      emptyCorebootSnap.occurrences.some(
        (o) => o.logical_path === "cbfs/config",
      ),
    ).toBe(true);
    expect(
      emptyCorebootSnap.limitations.some((l) =>
        l.includes("extends past carrier file size"),
      ),
    ).toBe(false);
  });
});
