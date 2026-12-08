import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { expect, it } from "vitest";
import { z } from "zod";

import { artifactInventoryResultSchema } from "../../../src/domain/artifactGraph.js";
import { artifactInspectionResultSchema } from "../../../src/domain/artifactInspection.js";
import { parseEvidence } from "../../../src/domain/evidence.js";
import { sha256Hex } from "../../../src/kernel/sha256Hex.js";
import {
  androidSuperFixture,
  largeAndroidSuperFixture,
} from "../../fixtures/androidSuperImage.js";
import {
  connectLocalToolsMcp,
  fileLocalToolsMcp,
} from "../../fixtures/localToolsMcp.js";
import { parseMcpToolError } from "../../fixtures/mcpToolError.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";

const mcp = fileLocalToolsMcp({
  REA_MCP_TOOL_FAMILIES: "session,artifact,application",
  REA_MCP_INPUT_SCHEMA_PROFILE: "compact",
  REA_MCP_OUTPUT_SCHEMA_PROFILE: "compact",
});

it("keeps the Android super record-limit error inline when the verified slot exceeds a default MCP frame", async () => {
  const root = await createTestTempDirectory("rea-android-super-large-mcp-");
  const path = join(root, "super.img");
  await writeFile(path, largeAndroidSuperFixture());
  const { call } = await connectLocalToolsMcp(
    { REA_MCP_TOOL_FAMILIES: "session,artifact,application" },
    undefined,
    {},
    undefined,
    "budgeted",
  );
  try {
    expect((await call("open_binary", { path })).isError).not.toBe(true);
    const limited = await call("inspect_artifact", {
      artifact_limits: {
        android_super_image: {
          metadata_bytes: 8 * 1024 * 1024,
          record_count: 28_002,
        },
      },
    });
    const error = parseMcpToolError(limited).error;
    expect(error).toMatchObject({
      code: "resource_constraint",
      retryable: false,
      details: {
        reader_limit: {
          parameter: "artifact_limits.android_super_image.record_count",
          effective_value: 28_002,
          required_value: 28_204,
          can_increase: true,
        },
        partial_observation_delivery: {
          kind: "agent-budget-summary",
          evidence_id: expect.stringMatching(/^ev_/u),
          retained: "session",
        },
      },
    });
    const { evidence_id, complete_bytes } = z
      .object({ evidence_id: z.string(), complete_bytes: z.number() })
      .parse(error.details?.partial_observation_delivery);
    expect(complete_bytes).toBeGreaterThan(10 * 1024 * 1024);
    expect(
      parseEvidence(error.details?.partial_observation).normalized_result,
    ).toMatchObject({
      parent_evidence_id: evidence_id,
      summary: {
        available_counts: { occurrences: 14_001 },
        source_coverage: { scope: "container-entries", status: "unknown" },
      },
    });
    const page = await call("inspect_analysis_view", {
      source: { kind: "retained-evidence", evidence_id },
      view: {
        kind: "inventory",
        collection: "occurrences",
        logical_paths: [".", "slot-0/partition_013999_for_delivery"],
      },
    });
    expect(page.isError, JSON.stringify(page)).not.toBe(true);
    expect(
      parseEvidence(page.structuredContent).normalized_result,
    ).toMatchObject({
      items: [
        {
          logical_path: ".",
          format_metadata: { copies: [{ slot: 0, copy: "primary" }] },
        },
        {
          logical_path: "slot-0/partition_013999_for_delivery",
          format_metadata: {
            extents: [{ kind: "zero", length_bytes: "4096" }],
          },
        },
      ],
    });
    const explicit = await call("inspect_artifact", {
      detail: "complete",
      artifact_limits: {
        android_super_image: {
          metadata_bytes: 8 * 1024 * 1024,
          record_count: 28_002,
        },
      },
    });
    expect(parseMcpToolError(explicit).error).toMatchObject({
      code: "resource_constraint",
      retryable: false,
      details: {
        partial_observation: { kind: "retained-evidence", evidence_id },
      },
    });
  } finally {
    await call("close_binary", {});
  }
});

it("opens backup geometry, then retains Android super partition provenance through compiled MCP", async () => {
  const root = await createTestTempDirectory("rea-android-super-mcp-");
  const path = join(root, "super.img");
  const bytes = androidSuperFixture("raw");
  bytes.fill(0, 4096, 4100);
  bytes[12288 + 12] = bytes[12288 + 12]! ^ 1;
  await writeFile(path, bytes);
  const { call } = mcp;
  try {
    const opened = await call("open_binary", { path });
    expect(opened.isError, JSON.stringify(opened)).not.toBe(true);
    expect(opened.structuredContent).toMatchObject({
      result: {
        format: "android-super-image",
        kind: "archive",
        architecture: null,
      },
    });
    const limited = await call("inspect_artifact", {
      artifact_limits: {
        android_super_image: { record_count: 11 },
      },
    });
    const error = parseMcpToolError(limited).error;
    expect(error).toMatchObject({
      code: "resource_constraint",
      retryable: false,
      details: {
        reader_limit: {
          parameter: "artifact_limits.android_super_image.record_count",
          effective_value: 11,
          required_value: 12,
          can_increase: true,
        },
      },
    });
    const source = z
      .object({ kind: z.literal("retained-evidence"), evidence_id: z.string() })
      .parse(error.details?.partial_observation);
    const page = await call("inspect_analysis_view", {
      source,
      view: { kind: "evidence-json", offset: 0 },
    });
    expect(page.isError, JSON.stringify(page)).not.toBe(true);
    const { text } = z
      .object({
        text: z.string(),
        coverage: z.object({ next_offset: z.null() }),
      })
      .parse(parseEvidence(page.structuredContent).normalized_result);
    const partial = parseEvidence(JSON.parse(text));
    expect(partial).toMatchObject({
      operation: "inventory_artifact",
      parameters: {
        artifact_limits: { android_super_image: { record_count: 11 } },
      },
    });
    expect(
      artifactInventoryResultSchema.parse(partial.normalized_result),
    ).toMatchObject({
      manifest: { root_sha256: sha256Hex(bytes) },
      coverage: { scope: "container-entries", status: "unknown" },
      effective_limits: { android_super_image: { record_count: 11 } },
      occurrences: [
        {
          logical_path: ".",
          format_metadata: {
            copies: [{ slot: 0, copy: "backup", metadata_offset: 20480 }],
            failed_copies: [
              { slot: 0, copy: "primary", metadata_offset: 12288 },
            ],
          },
        },
        {
          logical_path: "slot-0/system_a",
          source_location: { offset: 20608, length: 52 },
        },
        { logical_path: "slot-0/vendor_a" },
      ],
    });
    const inspected = await call("inspect_artifact", {
      artifact_limits: {
        android_super_image: { record_count: 12 },
      },
    });
    expect(inspected.isError, JSON.stringify(inspected)).not.toBe(true);
    const inspection = artifactInspectionResultSchema.parse(
      parseEvidence(inspected.structuredContent).normalized_result,
    );
    const inventory = inspection.substeps[0]!.evidence.normalized_result;
    expect(inventory.effective_limits?.android_super_image?.record_count).toBe(
      12,
    );
    expect(inventory.manifest.root_sha256).toBe(sha256Hex(bytes));
    expect(inventory.coverage).toMatchObject({ status: "complete" });
    expect(
      inventory.occurrences.find((row) => row.logical_path === ".")
        ?.format_metadata,
    ).toMatchObject({
      kind: "android-super-image",
      geometry_offset: 8192,
      copies: [
        { slot: 0, copy: "backup", metadata_offset: 20480 },
        { slot: 1, copy: "primary", metadata_offset: 16384 },
      ],
    });
    expect(
      inventory.occurrences.find(
        (row) => row.logical_path === "slot-0/system_a",
      ),
    ).toMatchObject({
      source_location: { offset: 20608, length: 52 },
      artifact_id: null,
      format_metadata: {
        extents: [{ record_offset: 20712, image_offset: 32768 }],
      },
    });
    expect(
      parseMcpToolError(await call("extract_artifact", {})).error,
    ).toMatchObject({
      code: "unsupported_target",
    });
    expect((await readFile(path)).equals(bytes)).toBe(true);
  } finally {
    await call("close_binary", {});
  }
});

it("retains verified Android super slots and typed copy failures through compiled MCP", async () => {
  const root = await createTestTempDirectory("rea-android-super-partial-mcp-");
  const path = join(root, "super.img");
  const bytes = androidSuperFixture("raw");
  for (const copy of [16384, 24576]) bytes.fill(0, copy, copy + 4);
  await writeFile(path, bytes);
  const { call } = mcp;
  try {
    const opened = await call("open_binary", { path });
    expect(opened.isError, JSON.stringify(opened)).not.toBe(true);
    const inspected = await call("inspect_artifact", {});
    expect(inspected.isError, JSON.stringify(inspected)).not.toBe(true);
    const inventory = artifactInspectionResultSchema.parse(
      parseEvidence(inspected.structuredContent).normalized_result,
    ).substeps[0]!.evidence.normalized_result;
    expect(inventory.manifest.root_sha256).toBe(sha256Hex(bytes));
    expect(inventory.coverage).toEqual({
      scope: "container-entries",
      status: "unknown",
    });
    expect(inventory.occurrences.map((row) => row.logical_path)).toEqual([
      ".",
      "slot-0/system_a",
      "slot-0/vendor_a",
    ]);
    expect(
      inventory.occurrences.find((row) => row.logical_path === ".")
        ?.format_metadata,
    ).toMatchObject({
      copies: [{ slot: 0, copy: "primary" }],
      failed_copies: [
        {
          slot: 1,
          copy: "primary",
          metadata_offset: 16384,
          failure: { kind: "malformed" },
        },
        {
          slot: 1,
          copy: "backup",
          metadata_offset: 24576,
          failure: { kind: "malformed" },
        },
      ],
    });
  } finally {
    await call("close_binary", {});
  }
});
