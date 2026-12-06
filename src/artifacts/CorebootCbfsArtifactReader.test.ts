import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { compareArtifacts } from "../domain/artifactComparison.js";
import { createEvidence } from "../domain/evidence.js";
import { summarizeCorebootCbfs } from "../domain/analysisView/corebootCbfsSummary.js";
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
});
