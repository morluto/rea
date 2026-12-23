import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";

import { callOk, evidenceResult } from "../../support/mcp/toolResult.js";
import { androidSparseUnsupportedMajor } from "../../../src/domain/firmware/androidSparseImage.js";
import { artifactInspectionResultSchema } from "../../../src/domain/artifactInspection.js";
import { artifactExtractionResultSchema } from "../../../src/domain/artifactGraph.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { fileLocalToolsMcp } from "../../fixtures/localToolsMcp.js";
import { parseMcpToolError } from "../../fixtures/mcpToolError.js";
import {
  MIXED_ANDROID_SPARSE_EXPANDED,
  buildAndroidSparseImage,
  mixedAndroidSparseImage,
} from "../../../src/domain/firmware/androidSparseImage.fixture.js";

const mcp = fileLocalToolsMcp({
  REA_MCP_TOOL_FAMILIES: "session,artifact",
  REA_MCP_INPUT_SCHEMA_PROFILE: "compact",
  REA_MCP_OUTPUT_SCHEMA_PROFILE: "compact",
});

it("refuses a major version 2 sparse image through compiled MCP open_binary", async () => {
  const root = await createTestTempDirectory("rea-android-sparse-mcp-v2-");
  const path = join(root, "system.img");
  await writeFile(path, buildAndroidSparseImage({ majorVersion: 2 }));
  const { call } = mcp;
  const opened = await call("open_binary", { path });
  expect(parseMcpToolError(opened).error).toMatchObject({
    code: "target_unavailable",
    category: "unsupported_target",
    details: {
      constraint: "file_format_rejected",
      reason: androidSparseUnsupportedMajor(2),
    },
  });
});

it("retries a chunk limit refusal and extracts the sparse image in the same MCP session", async () => {
  const root = await createTestTempDirectory("rea-android-sparse-mcp-chunks-");
  const path = join(root, "system.img");
  const bytes = mixedAndroidSparseImage();
  await writeFile(path, bytes);
  const { call } = mcp;
  const opened = await callOk(call, "open_binary", { path });
  onTestFinished(async () => {
    await callOk(call, "close_binary");
  });
  expect(opened.structuredContent).toMatchObject({
    result: {
      kind: "archive",
      format: "android-sparse-image",
      architecture: null,
    },
  });

  const refused = await call("inspect_artifact", {
    artifact_limits: { android_sparse_image: { chunk_count: 3 } },
  });
  expect(parseMcpToolError(refused).error).toMatchObject({
    code: "resource_constraint",
    retryable: false,
    details: {
      reader_limit: {
        parameter: "artifact_limits.android_sparse_image.chunk_count",
        effective_value: 3,
        unit: "count",
        required_value: 4,
        can_increase: true,
        update_mode: "parameter",
      },
    },
  });
  const selected = { android_sparse_image: { chunk_count: 4 } };
  const reply = await call("inspect_artifact", { artifact_limits: selected });
  const inspection = evidenceResult(reply, artifactInspectionResultSchema);
  const inventory = inspection.substeps[0]!.evidence.normalized_result;
  expect(inventory.coverage.status).toBe("complete");
  expect(inventory.effective_limits).toMatchObject(selected);
  expect(inventory.manifest.root_format).toBe("android-sparse-image");
  expect(
    inventory.occurrences.find((row) => row.logical_path === ".")
      ?.format_metadata,
  ).toMatchObject({
    kind: "android-sparse-image",
    block_size: 4,
    expanded_size: 16,
    total_chunks: 4,
    trailing_bytes: 0,
    checksums_verified: false,
    chunk_counts: { raw: 1, fill: 1, dont_care: 1, crc32: 1 },
  });
  expect((await readFile(path)).equals(bytes)).toBe(true);

  const extracted = await call("extract_artifact", {});
  const result = evidenceResult(extracted, artifactExtractionResultSchema);
  const outputRoot = result.output_root;
  onTestFinished(() => rm(outputRoot, { recursive: true, force: true }));
  expect(result.containment_verified).toBe(true);
  expect(result.coverage.status).toBe("complete");
  expect(result.cleanup).toMatchObject({ verified: true, residual_paths: [] });
  expect(
    (await readFile(join(outputRoot, "image.raw"))).equals(
      MIXED_ANDROID_SPARSE_EXPANDED,
    ),
  ).toBe(true);
  expect((await readFile(path)).equals(bytes)).toBe(true);
});
