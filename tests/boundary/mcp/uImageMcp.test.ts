import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { expect, it, onTestFinished } from "vitest";

import { artifactExtractionResultSchema } from "../../../src/domain/artifactGraph.js";
import { artifactInspectionResultSchema } from "../../../src/domain/artifactInspection.js";
import { connectLocalToolsMcp } from "../../fixtures/localToolsMcp.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { buildMultiPayload, buildUImage } from "../../fixtures/uimage.js";
import { callOk, evidenceResult } from "../../support/mcp/toolResult.js";
import { sha256 } from "../../support/sha256.js";

it("retains raw uImage name bytes and extracts the stored payload and both parts through compiled MCP", async () => {
  const root = await createTestTempDirectory("rea-uimage-mcp-");
  const path = join(root, "firmware");
  const first = Buffer.from("abc");
  const second = Buffer.from("second part");
  const payload = buildMultiPayload([first, second]);
  const bytes = buildUImage({
    arch: 22,
    os: 14,
    type: 4,
    name: "测".repeat(11),
    payload,
  });
  await writeFile(path, bytes);
  const { call } = await connectLocalToolsMcp({
    REA_MCP_TOOL_FAMILIES: "session,artifact",
    REA_MCP_INPUT_SCHEMA_PROFILE: "compact",
    REA_MCP_OUTPUT_SCHEMA_PROFILE: "compact",
  });
  const opened = await callOk(call, "open_binary", { path });
  onTestFinished(async () => {
    await callOk(call, "close_binary");
  });
  expect(opened.structuredContent).toMatchObject({
    result: { kind: "archive", format: "uimage", architecture: null },
  });

  const reply = await call("inspect_artifact", {});
  const inspection = evidenceResult(reply, artifactInspectionResultSchema);
  const inventory = inspection.substeps[0]!.evidence.normalized_result;
  expect(inventory.manifest.root_format).toBe("uimage");
  expect(inventory.coverage.status).toBe("complete");
  expect(
    inventory.occurrences.find((row) => row.logical_path === ".")
      ?.format_metadata,
  ).toMatchObject({
    kind: "uimage",
    arch: 22,
    arch_name: "arm64",
    os: 14,
    os_name: "vxworks",
    type_name: "multi",
    compression_name: "none",
    name: null,
    name_bytes_hex: bytes.subarray(32, 64).toString("hex"),
    crc_verified: true,
    sub_image_count: 2,
  });
  expect((await readFile(path)).equals(bytes)).toBe(true);

  const extracted = await call("extract_artifact", {});
  const result = evidenceResult(extracted, artifactExtractionResultSchema);
  const outputRoot = result.output_root;
  onTestFinished(() => rm(outputRoot, { recursive: true, force: true }));
  expect(result.containment_verified).toBe(true);
  expect(result.coverage.status).toBe("complete");
  expect(result.cleanup).toMatchObject({ verified: true, residual_paths: [] });

  // The 64-byte header precedes a 12-byte size table and a padded first part.
  const expected = [
    ["payload.bin", 64, payload],
    ["image-0.bin", 76, first],
    ["image-1.bin", 80, second],
  ] as const;
  expect(result.artifacts).toHaveLength(expected.length);
  for (const [name, offset, content] of expected) {
    const occurrence = inventory.occurrences.find(
      (row) => row.logical_path === name,
    );
    expect(occurrence?.source_location).toEqual({
      offset,
      length: content.length,
    });
    const digest = sha256(content);
    expect(
      inventory.nodes.find(
        (node) => node.artifact_id === occurrence?.artifact_id,
      )?.sha256,
    ).toBe(digest);
    expect(
      result.artifacts.find((row) => row.relative_path === name),
    ).toMatchObject({
      artifact_id: occurrence?.artifact_id,
      bytes_written: content.length,
      sha256: digest,
    });
    expect((await readFile(join(outputRoot, name))).equals(content)).toBe(true);
  }
  expect((await readFile(path)).equals(bytes)).toBe(true);
});
