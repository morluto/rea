import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { expect, it, onTestFinished } from "vitest";

import { artifactExtractionResultSchema } from "../../../src/domain/artifactGraph.js";
import { artifactInspectionResultSchema } from "../../../src/domain/artifactInspection.js";
import {
  twoVolumeUbiImage,
  UBI_FIXTURE_KERNEL,
  ubiLebData,
} from "../../../src/domain/firmware/ubiImage.fixture.js";
import { inspectInventorySummary } from "../../fixtures/artifactInventoryMcp.js";
import { connectLocalToolsMcp } from "../../fixtures/localToolsMcp.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { callOk, evidenceResult } from "../../support/mcp/toolResult.js";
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

  // The current copy of LEB 0 follows LEB 1 on disk. Ignore the stale copy.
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
});
