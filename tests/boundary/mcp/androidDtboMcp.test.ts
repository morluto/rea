import { createHash } from "node:crypto";
import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { artifactExtractionResultSchema } from "../../../src/domain/artifactGraph.js";
import { artifactInspectionResultSchema } from "../../../src/domain/artifactInspection.js";
import { callOk, evidenceResult } from "../../support/mcp/toolResult.js";
import { ANDROID_DTBO_MAGIC } from "../../../src/domain/firmware/androidDtboFormat.js";
import { parseMcpToolError } from "../../fixtures/mcpToolError.js";
import { fileLocalToolsMcp } from "../../fixtures/localToolsMcp.js";
import {
  sampleAndroidDtboV0,
  sampleAndroidDtboV1Mixed,
} from "../../fixtures/androidDtbo.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";

const mcp = fileLocalToolsMcp({
  REA_MCP_TOOL_FAMILIES: "session,artifact",
  REA_MCP_INPUT_SCHEMA_PROFILE: "compact",
  REA_MCP_OUTPUT_SCHEMA_PROFILE: "compact",
});

const openDtbo = async (path: string) => {
  const { call } = mcp;
  const opened = await callOk(call, "open_binary", { path });
  onTestFinished(async () => {
    await callOk(call, "close_binary");
  });
  expect(opened.structuredContent).toMatchObject({
    result: { kind: "archive", format: "android-dtbo", architecture: null },
  });
  return call;
};

it("inventories and extracts an Android DTBO image through compiled MCP", async () => {
  const root = await createTestTempDirectory("rea-android-dtbo-mcp-");
  const path = join(root, "dtbo.img");
  const fixture = sampleAndroidDtboV0();
  await writeFile(path, fixture.image);

  const call = await openDtbo(path);
  const limited = await call("inspect_artifact", {
    artifact_limits: { android_dtbo: { entry_count: 1 } },
  });
  expect(parseMcpToolError(limited).error).toMatchObject({
    code: "resource_constraint",
    details: {
      reader_limit: {
        parameter: "artifact_limits.android_dtbo.entry_count",
        effective_value: 1,
        required_value: 2,
        can_increase: true,
      },
    },
  });

  const reply = await call("inspect_artifact", {
    artifact_limits: { android_dtbo: { entry_count: 2 } },
  });
  const inspection = evidenceResult(reply, artifactInspectionResultSchema);
  const inventory = inspection.substeps[0]!.evidence.normalized_result;
  expect(inventory.effective_limits?.android_dtbo?.entry_count).toBe(2);
  expect(inventory.coverage.status).toBe("complete");
  expect(inventory.manifest.root_format).toBe("android-dtbo");
  expect(inventory.occurrences.map((row) => row.logical_path)).toEqual([
    ".",
    "dtbo-0.dtbo",
    "dtbo-1.dtbo",
  ]);
  expect(inventory.occurrences[0]?.format_metadata).toMatchObject({
    kind: "android-dtbo",
    magic: ANDROID_DTBO_MAGIC,
    total_size: fixture.image.length,
    header_size: 32,
    dt_entry_size: 32,
    dt_entry_count: 2,
    dt_entries_offset: 32,
    page_size: 2048,
    version: 0,
    emitted_entry_count: 2,
  });
  expect(inventory.occurrences[1]?.format_metadata).toMatchObject({
    kind: "android-dtbo-entry",
    index: 0,
    id: 0x00000101,
    rev: 0x00010000,
    fdt_magic_valid: true,
  });
  for (const blob of fixture.entries) {
    expect(inventory.nodes).toContainEqual(
      expect.objectContaining({
        sha256: createHash("sha256").update(blob).digest("hex"),
      }),
    );
  }
  expect(inspection.next_probes.map((p) => p.operation)).toEqual([
    "extract_artifact",
    "inspect_devicetree",
  ]);

  const extracted = await call("extract_artifact", {});
  const result = evidenceResult(extracted, artifactExtractionResultSchema);
  const outputRoot = result.output_root;
  onTestFinished(() => rm(outputRoot, { recursive: true, force: true }));
  expect(result.containment_verified).toBe(true);
  expect(result.cleanup).toMatchObject({
    verified: true,
    residual_paths: [],
  });

  for (const [index, blob] of fixture.entries.entries()) {
    expect(
      (await readFile(join(outputRoot, `dtbo-${String(index)}.dtbo`))).equals(
        blob,
      ),
    ).toBe(true);
  }
});

it("reports explicit compression and FDT-magic limitations for v1 DTBO entries via MCP", async () => {
  const root = await createTestTempDirectory("rea-android-dtbo-v1-mcp-");
  const path = join(root, "dtbo-v1.img");
  const mixed = sampleAndroidDtboV1Mixed();
  await writeFile(path, mixed.image);

  const call = await openDtbo(path);
  const reply = await call("inspect_artifact", {});
  const inspection = evidenceResult(reply, artifactInspectionResultSchema);
  const inventory = inspection.substeps[0]!.evidence.normalized_result;
  expect(inventory.coverage.status).toBe("complete");
  expect(
    inventory.occurrences.find((row) => row.logical_path === "dtbo-1.dtbo")
      ?.format_metadata,
  ).toMatchObject({
    kind: "android-dtbo-entry",
    compression: "gzip",
    flags: 2,
    fdt_magic_valid: null,
  });
  expect(
    inventory.occurrences.find((row) => row.logical_path === "dtbo-2.dtbo")
      ?.format_metadata,
  ).toMatchObject({
    kind: "android-dtbo-entry",
    compression: "none",
    fdt_magic_valid: false,
  });
  expect(inventory.limitations).toEqual(
    expect.arrayContaining([
      expect.stringContaining("gzip compression"),
      expect.stringContaining("0xd00dfeed"),
    ]),
  );
});
