import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { expect, it, onTestFinished } from "vitest";

import { buildProductArchive } from "../../../src/artifacts/macosPkg/MacosPkg.fixture.js";
import { artifactExtractionResultSchema } from "../../../src/domain/artifactGraph.js";
import { artifactInspectionResultSchema } from "../../../src/domain/artifactInspection.js";
import { connectLocalToolsMcp } from "../../fixtures/localToolsMcp.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { callOk, evidenceResult } from "../../support/mcp/toolResult.js";
import { sha256 } from "../../support/sha256.js";

it("retains macOS product metadata and extracts the inspected payload through compiled MCP", async () => {
  const root = await createTestTempDirectory("rea-macos-pkg-mcp-");
  const path = join(root, "fixture.pkg");
  const bytes = buildProductArchive({ osVersionBefore: "14.2" });
  await writeFile(path, bytes);
  const { call } = await connectLocalToolsMcp({
    TMPDIR: root,
    TMP: root,
    TEMP: root,
    REA_MCP_TOOL_FAMILIES: "session,artifact",
    REA_MCP_INPUT_SCHEMA_PROFILE: "compact",
    REA_MCP_OUTPUT_SCHEMA_PROFILE: "compact",
  });
  const opened = await callOk(call, "open_binary", { path });
  onTestFinished(async () => {
    await callOk(call, "close_binary");
  });
  expect(opened.structuredContent).toMatchObject({
    result: { kind: "archive", format: "pkg", architecture: null },
  });

  const reply = await call("inspect_artifact", {});
  const inspection = evidenceResult(reply, artifactInspectionResultSchema);
  const inventory = inspection.substeps[0]!.evidence.normalized_result;
  expect(inventory.manifest.root_format).toBe("pkg");
  expect(inventory.coverage.status).toBe("complete");
  expect(
    inventory.occurrences.find((row) => row.logical_path === ".")
      ?.format_metadata,
  ).toMatchObject({
    kind: "macos-pkg",
    archive_kind: "product",
    distribution: {
      allowed_os_versions: [{ min: "13.0", max: null, before: "14.2" }],
    },
    scripts: { preinstall: true, postinstall: true },
    signature: { verification: "not_verified" },
  });
  const member = "Component.pkg/Payload/usr/local/rea/hello.txt";
  const payload = Buffer.from("hello from payload\n");
  const digest = sha256(payload);
  const hello = inventory.occurrences.find(
    (row) => row.logical_path === member,
  );
  expect(hello).toMatchObject({
    hash_status: "verified",
    format_metadata: { kind: "macos-pkg-entry", role: "payload-member" },
  });
  expect(
    inventory.nodes.find((node) => node.artifact_id === hello?.artifact_id)
      ?.sha256,
  ).toBe(digest);

  const extracted = await call("extract_artifact", {});
  const result = evidenceResult(extracted, artifactExtractionResultSchema);
  const output = result.output_root;
  onTestFinished(() => rm(output, { recursive: true, force: true }));
  expect(result.containment_verified).toBe(true);
  expect(result.cleanup).toMatchObject({ verified: true, residual_paths: [] });
  expect(result.extraction_manifest.source_manifest_id).toBe(
    inventory.manifest.manifest_id,
  );
  expect(
    result.artifacts.find((row) => row.relative_path === member),
  ).toMatchObject({
    artifact_id: hello?.artifact_id,
    bytes_written: payload.length,
    sha256: digest,
  });
  expect((await readFile(join(output, member))).equals(payload)).toBe(true);
  expect((await readFile(path)).equals(bytes)).toBe(true);
});
