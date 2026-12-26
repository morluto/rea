import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { expect, it, onTestFinished } from "vitest";

import { artifactExtractionResultSchema } from "../../../src/domain/artifactGraph.js";
import { artifactInspectionResultSchema } from "../../../src/domain/artifactInspection.js";
import {
  twoVolumeUbiImage,
  UBI_FIXTURE_KERNEL,
  ubiLebData,
  ubiImage,
  ubiLayoutPebs,
  type UbiFixturePeb,
} from "../../../src/domain/firmware/ubiImage.fixture.js";
import { inspectInventorySummary } from "../../fixtures/artifactInventoryMcp.js";
import { connectLocalToolsMcp } from "../../fixtures/localToolsMcp.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { callOk, evidenceResult } from "../../support/mcp/toolResult.js";
import { parseMcpToolError } from "../../fixtures/mcpToolError.js";
import { sha256 } from "../../support/sha256.js";

it("summarizes and extracts both UBI volumes in logical eraseblock order through compiled MCP", async () => {
  const root = await createTestTempDirectory("rea-ubi-image-mcp-");
  const path = join(root, "nand.ubi");
  const bytes = twoVolumeUbiImage();
  await writeFile(path, bytes);
  const { call } = await connectLocalToolsMcp(
    {
      TMPDIR: root,
      TMP: root,
      TEMP: root,
      REA_MCP_TOOL_FAMILIES: "session,artifact",
      REA_MCP_INPUT_SCHEMA_PROFILE: "compact",
      REA_MCP_OUTPUT_SCHEMA_PROFILE: "compact",
    },
    undefined,
    { maxBufferSize: 16 * 1024 * 1024 },
  );
  const opened = await callOk(call, "open_binary", { path });
  onTestFinished(async () => {
    await callOk(call, "close_binary");
  });
  expect(opened.structuredContent).toMatchObject({
    result: { kind: "archive", format: "ubi-image", architecture: null },
  });

  const reply = await call("inspect_artifact", {});
  const inspection = evidenceResult(reply, artifactInspectionResultSchema);
  const inventory = inspection.substeps[0]!.evidence.normalized_result;
  expect(inventory.manifest.root_format).toBe("ubi-image");
  expect(inventory.coverage.status).toBe("complete");
  expect(
    inventory.occurrences.find((row) => row.logical_path === ".")
      ?.format_metadata,
  ).toMatchObject({
    kind: "ubi-image",
    peb_size: 2048,
    stale_leb_copy_count: 1,
    volumes: [{ name: "kernel" }, { name: "rootfs" }],
  });
  expect(
    inventory.occurrences.find((row) => row.logical_path === "volumes/rootfs")
      ?.format_metadata,
  ).toMatchObject({
    kind: "ubi-volume",
    type: "dynamic",
    stale_leb_copy_count: 1,
  });
  const { summary } = await inspectInventorySummary(call);
  expect(summary.root_format_metadata).toMatchObject({
    kind: "ubi-image-summary",
    volume_count: 2,
    extractable_volume_count: 2,
  });

  const extracted = await call("extract_artifact", {});
  const result = evidenceResult(extracted, artifactExtractionResultSchema);
  const outputRoot = result.output_root;
  onTestFinished(() => rm(outputRoot, { recursive: true, force: true }));
  expect(result.containment_verified).toBe(true);
  expect(result.coverage.status).toBe("complete");
  expect(result.cleanup).toMatchObject({ verified: true, residual_paths: [] });
  expect(result.extraction_manifest.source_manifest_id).toBe(
    inventory.manifest.manifest_id,
  );

  const rootfs = Buffer.concat([
    ubiLebData(0x72, "ROOTFS-0"),
    ubiLebData(0x52, "ROOTFS-1"),
  ]);
  const expected = [
    ["volumes/kernel", UBI_FIXTURE_KERNEL],
    ["volumes/rootfs", rootfs],
  ] as const;
  expect(result.artifacts).toHaveLength(expected.length);
  for (const [name, content] of expected) {
    const id = inventory.occurrences.find(
      (row) => row.logical_path === name,
    )?.artifact_id;
    const digest = sha256(content);
    expect(
      inventory.nodes.find((node) => node.artifact_id === id)?.sha256,
    ).toBe(digest);
    expect(
      result.artifacts.find((row) => row.relative_path === name),
    ).toMatchObject({
      artifact_id: id,
      bytes_written: content.length,
      sha256: digest,
    });
    expect((await readFile(join(outputRoot, name))).equals(content), name).toBe(
      true,
    );
  }
  expect((await readFile(path)).equals(bytes)).toBe(true);

  const kept = Buffer.from("kept");
  const imageEndingWith = (tail: UbiFixturePeb) =>
    ubiImage([
      ...ubiLayoutPebs([
        { id: 0, name: "rootfs", type: "static", reservedPebs: 1 },
      ]),
      {
        kind: "leb",
        volId: 0,
        lnum: 0,
        data: kept,
        sqnum: 2n,
        volType: "static",
        usedEbs: 1,
      },
      tail,
    ]);
  const damaged = imageEndingWith({
    kind: "leb",
    volId: 7,
    lnum: 0,
    data: Buffer.from("unclassified"),
    sqnum: 3n,
    ecCrc: 0,
  });
  const writtenFree = imageEndingWith({ kind: "free" });
  writtenFree[writtenFree.length - 1] = 0x41;
  const afterPayload = imageEndingWith({ kind: "free" });
  afterPayload[2 * 2048 + 128 + kept.length] = 0x41;
  const both = Buffer.from(afterPayload);
  both[both.length - 1] = 0x41;
  for (const [image, counts] of [
    [damaged, { corrupt_peb_count: 1, free_peb_count: 0 }],
    [writtenFree, { corrupt_peb_count: 0, free_peb_count: 1 }],
    [afterPayload, { corrupt_peb_count: 0, free_peb_count: 1 }],
    [both, { corrupt_peb_count: 0, free_peb_count: 1 }],
  ] as const) {
    await callOk(call, "close_binary");
    await writeFile(path, image);
    await callOk(call, "open_binary", { path });
    const partialInspection = evidenceResult(
      await call("inspect_artifact", {}),
      artifactInspectionResultSchema,
    );
    const partialInventory =
      partialInspection.substeps[0]!.evidence.normalized_result;
    expect(partialInventory.coverage.status).toBe("unknown");
    if (image === afterPayload || image === both)
      expect(partialInventory.limitations).toContainEqual(
        expect.stringContaining("first at offset 4228"),
      );
    if (image === writtenFree || image === both)
      expect(partialInventory.limitations).toContainEqual(
        expect.stringContaining("free physical eraseblock"),
      );
    expect(partialInventory.occurrences[0]?.format_metadata).toMatchObject({
      ...counts,
      volume_table_copies_agree: true,
    });
    const partialExtraction = evidenceResult(
      await call("extract_artifact", {}),
      artifactExtractionResultSchema,
    );
    onTestFinished(() =>
      rm(partialExtraction.output_root, { recursive: true, force: true }),
    );
    expect(partialExtraction.coverage.status).toBe("unknown");
    expect(partialExtraction.artifacts).toMatchObject([
      {
        relative_path: "volumes/rootfs",
        bytes_written: 4,
        sha256: sha256(kept),
      },
    ]);
    expect(
      (
        await readFile(join(partialExtraction.output_root, "volumes/rootfs"))
      ).equals(kept),
    ).toBe(true);
  }
});

it("refuses and recovers a UBI image through artifact_limits.ubi_image on compiled MCP", async () => {
  const root = await createTestTempDirectory("rea-ubi-image-mcp-limits-");
  const path = join(root, "nand.ubi");
  const bytes = twoVolumeUbiImage();
  await writeFile(path, bytes);
  const { call } = await connectLocalToolsMcp(
    {
      TMPDIR: root,
      TMP: root,
      TEMP: root,
      REA_MCP_TOOL_FAMILIES: "session,artifact",
      REA_MCP_INPUT_SCHEMA_PROFILE: "compact",
      REA_MCP_OUTPUT_SCHEMA_PROFILE: "compact",
    },
    undefined,
    { maxBufferSize: 16 * 1024 * 1024 },
  );
  await callOk(call, "open_binary", { path });
  onTestFinished(async () => {
    await callOk(call, "close_binary");
  });
  const refused = await call("inspect_artifact", {
    artifact_limits: { ubi_image: { eraseblock_count: 1 } },
  });
  expect(refused.isError).toBe(true);
  expect(parseMcpToolError(refused)).toMatchObject({
    error: {
      code: "resource_constraint",
      details: {
        reader_limit: {
          parameter: "artifact_limits.ubi_image.eraseblock_count",
          effective_value: 1,
          required_value: bytes.length / 2048,
          can_increase: true,
        },
      },
    },
  });
  const recovered = evidenceResult(
    await call("inspect_artifact", {
      artifact_limits: { ubi_image: { eraseblock_count: bytes.length / 2048 } },
    }),
    artifactInspectionResultSchema,
  );
  expect(
    recovered.substeps[0]!.evidence.normalized_result.manifest.root_format,
  ).toBe("ubi-image");
});
