import { access, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { expect, it } from "vitest";

import { parseMcpToolError } from "../../fixtures/mcpToolError.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import {
  scriptCaptureEvidenceFixture,
  scriptScenarioFixture,
} from "../../fixtures/webScriptCapture.js";
import { createApplicationMcpHarness } from "../../fixtures/applicationMcpHarness.js";
import { createTestBinarySession } from "../../fixtures/binarySession.js";
import { parseEvidence } from "../../../src/domain/evidence.js";
import { webScriptExportResultSchema } from "../../../src/domain/webScriptExport.js";

it("publishes script bytes and retains the returned Evidence without starting an analysis provider", async () => {
  const root = await createTestTempDirectory("rea-script-export-retained-mcp-");
  const capturePath = join(root, "capture.json");
  const outputDirectory = join(root, "export");
  const bytes = Buffer.from("export const callerValue = 'retained';\n");
  await writeFile(
    capturePath,
    JSON.stringify(
      scriptScenarioFixture([
        { url: "https://caller.test/app/main.js", bytes },
      ]),
    ),
  );
  const session = createTestBinarySession(() => {
    throw new Error("local script export must not start an analysis provider");
  });
  const { client } = await createApplicationMcpHarness({
    session,
    clientIdentity: { name: "script-export-retention", version: "1" },
  });
  const response = await client.callTool({
    name: "export_web_scripts",
    arguments: { capture_path: capturePath, output_directory: outputDirectory },
  });
  expect(response.isError).not.toBe(true);
  const evidence = parseEvidence(response.structuredContent);
  expect(evidence.operation).toBe("export_web_scripts");
  expect(session.evidenceById(evidence.evidence_id)).toEqual(evidence);
  expect(session.exportEvidenceBundle().records).toEqual([evidence]);
  const exported = webScriptExportResultSchema.parse(
    evidence.normalized_result,
  );
  expect(exported.output_directory).toBe(outputDirectory);
  expect(exported.scripts).toHaveLength(1);
  const content = exported.scripts[0]?.content;
  expect(content?.state).toBe("exported");
  if (content?.state !== "exported")
    throw new Error("script bytes were not published");
  if (exported.analysis_input === null)
    throw new Error("published script bytes have no analysis input root");
  expect(
    Buffer.compare(
      await readFile(
        join(exported.analysis_input.input_path, content.relative_path),
      ),
      bytes,
    ),
  ).toBe(0);
  expect(
    JSON.parse(await readFile(exported.manifest.path, "utf8")),
  ).toMatchObject({
    capture_path: capturePath,
    output_directory: outputDirectory,
    scripts: exported.scripts,
  });
});

it("exports a capture selected by retained reference or by its retained summary", async () => {
  const root = await createTestTempDirectory("rea-script-export-reference-");
  const session = createTestBinarySession(() => {
    throw new Error("local script export must not start an analysis provider");
  });
  const { client } = await createApplicationMcpHarness({
    session,
    clientIdentity: { name: "script-export-reference", version: "1" },
  });
  const capture = scriptCaptureEvidenceFixture();
  expect(session.recordEvidence(capture).ok).toBe(true);
  const summaryResponse = await client.callTool({
    name: "inspect_analysis_view",
    arguments: {
      source: { kind: "retained-evidence", evidence_id: capture.evidence_id },
      view: { kind: "summary" },
    },
  });
  expect(summaryResponse.isError).not.toBe(true);
  const summary = parseEvidence(summaryResponse.structuredContent);
  expect(summary.operation).toBe("inspect_analysis_view");
  for (const [name, evidenceId] of [
    ["reference", capture.evidence_id],
    ["summary", summary.evidence_id],
  ] as const) {
    const outputDirectory = join(root, name);
    const response = await client.callTool({
      name: "export_web_scripts",
      arguments: {
        capture: { kind: "retained-evidence", evidence_id: evidenceId },
        output_directory: outputDirectory,
      },
    });
    expect(response.isError, JSON.stringify(response)).not.toBe(true);
    const evidence = parseEvidence(response.structuredContent);
    expect(evidence.evidence_links).toEqual([capture.evidence_id]);
    expect(evidence.parameters).toEqual({
      capture: { kind: "retained-evidence", evidence_id: capture.evidence_id },
      output_directory: outputDirectory,
    });
    const exported = webScriptExportResultSchema.parse(
      evidence.normalized_result,
    );
    expect(exported).toMatchObject({
      capture_path: null,
      capture_sha256: null,
      capture_kind: "browser-scenario",
      source_evidence_id: capture.evidence_id,
      output_directory: outputDirectory,
    });
    expect(exported.scripts.map(({ content }) => content.state)).toEqual([
      "exported",
    ]);
  }
  const missingId = `ev_${"0".repeat(64)}`;
  const missing = await client.callTool({
    name: "export_web_scripts",
    arguments: {
      capture: { kind: "retained-evidence", evidence_id: missingId },
      output_directory: join(root, "missing"),
    },
  });
  expect(parseMcpToolError(missing).error).toMatchObject({
    details: { evidence_id: missingId, reason: "missing" },
  });
  const ambiguous = await client.callTool({
    name: "export_web_scripts",
    arguments: {
      capture_path: join(root, "capture.json"),
      capture: { kind: "retained-evidence", evidence_id: capture.evidence_id },
      output_directory: join(root, "ambiguous"),
    },
  });
  expect(parseMcpToolError(ambiguous).error).toMatchObject({
    code: "invalid_request",
    details: {
      issues: [
        expect.objectContaining({
          path: ["capture"],
          message: "Supply exactly one of capture_path or capture",
        }),
      ],
    },
  });
  for (const directory of ["missing", "ambiguous"])
    await expect(access(join(root, directory))).rejects.toMatchObject({
      code: "ENOENT",
    });
});
