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
import { summarizeIntelIfd } from "../domain/analysisView/intelIfdSummary.js";
import {
  buildIntelIfdImage,
  buildSyntheticCorebootBiosPayload,
  buildSyntheticIntelMePayload,
  buildSyntheticUefiFvPayload,
} from "../domain/firmware/intelIfd.fixture.js";
import { ArtifactResourceScope } from "../resources/ArtifactResourceScope.js";
import { admitUefiFlashImage } from "../uefi/UefiFormatProbe.js";
import { extractArtifact } from "./extraction/ArtifactExtraction.js";
import { scanCanonicalArtifactInventory } from "../../tests/fixtures/artifactInventory.js";
import {
  createTestTempDirectory,
  createTestTempFile,
} from "../../tests/fixtures/temporaryDirectory.js";

const writeImage = (name: string, bytes: Buffer): Promise<string> =>
  createTestTempFile("rea-ifd-", name, bytes);

const inventoryEvidence = async (path: string) => {
  const inventory = await scanCanonicalArtifactInventory(path);
  return createEvidence(
    {
      kind: "archive",
      path,
      sha256: inventory.manifest.root_sha256,
      format: "intel-ifd",
    },
    { id: "native", name: "Native", version: "1" },
    {
      operation: "inventory_artifact",
      parameters: {},
      result: inventory,
    },
  );
};

describe("IntelIfdArtifactReader", () => {
  it("inventories IFD v2 SPI flash regions, extracts UEFI BIOS, and hands off cleanly to UEFI admission", async () => {
    const uefiBios = buildSyntheticUefiFvPayload(0x2000);
    const intelMe = buildSyntheticIntelMePayload(0x2000);
    const spiImage = buildIntelIfdImage({
      version: "v2",
      regions: [
        { index: 0, base: 0x0000, limit: 0x0fff },
        { index: 2, base: 0x1000, limit: 0x2fff, bytes: intelMe },
        { index: 1, base: 0x3000, limit: 0x4fff, bytes: uefiBios },
      ],
    });
    const path = await writeImage("spi_uefi.bin", spiImage);

    const snapshot = await scanCanonicalArtifactInventory(path);
    expect(snapshot.manifest.root_format).toBe("intel-ifd");
    expect(snapshot.coverage).toMatchObject({
      scope: "container-entries",
      status: "complete",
    });

    const rootOcc = snapshot.occurrences.find((o) => o.logical_path === ".");
    expect(rootOcc?.format_metadata).toMatchObject({
      kind: "intel-ifd",
      ifd_version: "v2",
      exposed_region_count: 3,
      security: {
        descriptor_locked: true,
        me_region_host_readable: false,
        bios_region_payload_hint: "uefi",
        me_fpt_signature_present: true,
      },
    });

    if (rootOcc?.format_metadata?.kind === "intel-ifd") {
      const summary = summarizeIntelIfd(rootOcc.format_metadata);
      expect(summary.kind).toBe("intel-ifd-summary");
      expect(summary.bios_region_payload_hint).toBe("uefi");
      expect(summary.descriptor_locked).toBe(true);
    }

    const biosOcc = snapshot.occurrences.find(
      (o) => o.logical_path === "regions/01_bios.bin",
    );
    const meOcc = snapshot.occurrences.find(
      (o) => o.logical_path === "regions/02_me.bin",
    );
    expect(biosOcc).toBeDefined();
    expect(meOcc).toBeDefined();

    // Extract regions/01_bios.bin and regions/02_me.bin and verify byte-exact equality + UEFI admission!
    const outDir = await createTestTempDirectory("rea-ifd-extract-");
    const resourceScope = new ArtifactResourceScope();
    try {
      const extracted = await extractArtifact({
        inputPath: path,
        inputFormat: "intel-ifd",
        outputRoot: join(outDir, "out"),
        occurrenceIds: [biosOcc!.occurrence_id, meOcc!.occurrence_id],
        environment: process.env,
        integrityPolicy: "fail",
        resourceScope,
      });
      expect(extracted.artifacts).toHaveLength(2);
      const biosOut = extracted.artifacts.find((a) =>
        a.relative_path.endsWith("01_bios.bin"),
      )!;
      const meOut = extracted.artifacts.find((a) =>
        a.relative_path.endsWith("02_me.bin"),
      )!;
      const biosBytes = await readFile(
        join(extracted.output_root, biosOut.relative_path),
      );
      const meBytes = await readFile(
        join(extracted.output_root, meOut.relative_path),
      );
      expect(biosBytes.equals(uefiBios)).toBe(true);
      expect(meBytes.equals(intelMe)).toBe(true);
      expect(admitUefiFlashImage(biosBytes)).toBe(true);
    } finally {
      await resourceScope.close();
    }
  });

  it("diffs FLMSTR permission unlock and region payload changes semantically via compare_artifacts", async () => {
    const corebootBios = buildSyntheticCorebootBiosPayload(0x2000);
    const lockedPath = await writeImage(
      "locked.bin",
      buildIntelIfdImage({
        version: "v2",
        masters: [0x0020_0300, 0x0040_0500, 0x0080_0800],
        regions: [
          { index: 0, base: 0x0000, limit: 0x0fff },
          { index: 1, base: 0x1000, limit: 0x2fff, bytes: corebootBios },
        ],
      }),
    );
    const unlockedPath = await writeImage(
      "unlocked.bin",
      buildIntelIfdImage({
        version: "v2",
        masters: [0xfff0_ff00, 0x0040_0500, 0x0080_0800], // Host unlocked for FD + ME + BIOS
        regions: [
          { index: 0, base: 0x0000, limit: 0x0fff },
          { index: 1, base: 0x1000, limit: 0x2fff, bytes: corebootBios },
        ],
      }),
    );

    const cmp = compareArtifacts(
      await inventoryEvidence(lockedPath),
      await inventoryEvidence(unlockedPath),
    );
    expect(cmp.status).toBe("changed");
    const biosDiff = cmp.changes.find(
      (c) => c.logical_path === "regions/01_bios.bin",
    );
    // BIOS bytes are identical, so only the descriptor entry metadata changed (unchanged content!).
    expect(biosDiff).toBeUndefined();
    const fdDiff = cmp.changes.find(
      (c) => c.logical_path === "regions/00_descriptor.bin",
    );
    expect(fdDiff?.classification).toBe("changed");
    expect(fdDiff?.dimensions).toContain("metadata");
  });

  it("rejects bogus _FVH BIOS headers using the shared UEFI admission owner and includes hash counts in summary views", async () => {
    // Construct a BIOS payload with aligned "_FVH" and HeaderLength = 0x38 (< 0x48 minimum).
    const bogusUefi = buildSyntheticUefiFvPayload(0x2000);
    bogusUefi.writeUInt16LE(0x38, 0x30);
    expect(admitUefiFlashImage(bogusUefi)).toBe(false);

    const spiPath = await writeImage(
      "spi_bogus_fvh.bin",
      buildIntelIfdImage({
        version: "v2",
        masters: [0xffff_ffff, 0x0000_0000, 0x0080_0800],
        regions: [
          { index: 0, base: 0x0000, limit: 0x0fff },
          { index: 1, base: 0x1000, limit: 0x2fff, bytes: bogusUefi },
        ],
      }),
    );

    const snapshot = await scanCanonicalArtifactInventory(spiPath);
    const evidence = createEvidence(
      {
        kind: "archive",
        path: spiPath,
        sha256: snapshot.manifest.root_sha256,
        format: "intel-ifd",
      },
      { id: "native", name: "Native", version: "1" },
      {
        operation: "inventory_artifact",
        parameters: {},
        result: snapshot,
      },
    );
    const inspection = createArtifactInspection(evidence);
    const rootOcc = snapshot.occurrences.find((o) => o.logical_path === ".");
    expect(rootOcc?.format_metadata).toMatchObject({
      kind: "intel-ifd",
      security: {
        descriptor_locked: false,
        me_region_host_readable: true,
        me_region_host_writable: true,
        me_can_write_bios: false,
        bios_region_payload_hint: "unknown",
      },
    });
    const biosOcc = snapshot.occurrences.find(
      (o) => o.logical_path === "regions/01_bios.bin",
    );
    expect(biosOcc?.format_metadata).toMatchObject({
      kind: "intel-ifd-entry",
      host_readable: true,
      host_writable: true,
      me_readable: false,
      me_writable: false,
      payload_hint: "unknown",
    });
    expect(
      inspection.next_probes.some(
        (p) => p.operation === "inspect_uefi_firmware",
      ),
    ).toBe(false);

    // Summary analysis view must include available_hash_status_counts and intel-ifd-summary.
    const summaryView = projectArtifactInventoryView(
      {
        predicateType: evidence.predicate_type,
        evidenceId: evidence.evidence_id,
        operation: "inventory_artifact",
        subject: evidence.subject,
        artifact: { path: spiPath, sha256: snapshot.manifest.root_sha256 },
        normalizedResult: snapshot,
        limitations: [],
        sealedResult: false,
      },
      { kind: "summary" },
    );
    expect(summaryView.ok).toBe(true);
    if (!summaryView.ok || summaryView.value.kind !== "summary") return;
    const summary = artifactInventorySummarySchema.parse(
      summaryView.value.summary,
    );
    expect(summary.root_format_metadata).toMatchObject({
      kind: "intel-ifd-summary",
      descriptor_locked: false,
      bios_region_payload_hint: "unknown",
    });
    expect(summary.available_hash_status_counts).toBeDefined();
    const hashCounts = summary.available_hash_status_counts!;
    expect(
      hashCounts["not-hashed"] +
        hashCounts.verified +
        hashCounts.unavailable +
        hashCounts.mismatched,
    ).toBeGreaterThan(0);

    // UEFI BIOS region larger than the 1 MiB prefix exercises probeUefiFlashRegion's
    // single-allocation extension path at a non-zero region offset.
    const largeBiosSize = 0x11_0000; // 1 MiB + 64 KiB
    const largeUefi = buildSyntheticUefiFvPayload(largeBiosSize);
    const largePath = await writeImage(
      "spi_large_uefi.bin",
      buildIntelIfdImage({
        version: "v2",
        regions: [
          { index: 0, base: 0x0000, limit: 0x0fff },
          {
            index: 1,
            base: 0x1000,
            limit: 0x1000 + largeBiosSize - 1,
            bytes: largeUefi,
          },
        ],
      }),
    );
    const largeSnap = await scanCanonicalArtifactInventory(largePath);
    const largeRoot = largeSnap.occurrences.find((o) => o.logical_path === ".");
    expect(largeRoot?.format_metadata).toMatchObject({
      kind: "intel-ifd",
      security: { bios_region_payload_hint: "uefi" },
    });
  });
});
