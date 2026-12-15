import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect } from "vitest";
import { parseEvidence } from "../../../src/domain/evidence.js";
import { evidenceBundleSchema } from "../../../src/domain/evidenceBundle.js";
import { javascriptApplicationAnalysisResultSchema } from "../../../src/domain/javascript/javascriptApplicationAnalysis.js";
import { JAVASCRIPT_ANALYSIS_TRANSFER_RECORD_BYTES } from "../../../src/domain/javascript/javascriptAnalysisResourceControls.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { cliTest } from "../../support/cli/cliFixture.js";

cliTest(
  "retains a partial call-site record when its arguments exceed transfer capacity",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-call-transfer-input-");
    const output = await createTestTempDirectory("rea-call-transfer-output-");
    const source = `rpc(${Array.from({ length: 64 }, () => JSON.stringify("x".repeat(140_000))).join(",")});`;
    await writeFile(join(root, "large.js"), source);
    const bundlePath = join(output, "evidence.json");
    const response = await cli.run({
      arguments: [
        "analyze-javascript-application",
        root,
        "--artifact-format",
        "directory",
        "--max-heap-mb",
        "1024",
        "--analysis-timeout-ms",
        "30000",
        "--detail",
        "summary",
        "--evidence_output",
        bundlePath,
        "--json",
      ],
    });
    expect(response.exitCode).toBe(0);
    const bundle = evidenceBundleSchema.parse(
      JSON.parse(await readFile(bundlePath, "utf8")),
    );
    const evidence = bundle.records.find(
      (record) => record.operation === "analyze_javascript_application",
    );
    if (evidence === undefined)
      throw new Error("Expected application Evidence");
    const result = javascriptApplicationAnalysisResultSchema.parse(
      evidence.normalized_result,
    );
    const graph = result.semantic_graph;
    const call = graph.nodes.find((node) => node.kind === "call-site");
    expect(call?.properties.arguments).toEqual(expect.any(Array));
    expect(graph.unknowns).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          node_id: call?.node_id,
          reason: "resource-limit",
          detail: expect.stringMatching(/worker transfer record ceiling/u),
        }),
      ]),
    );
  },
);

cliTest(
  "reports the fixed record ceiling when one module fact exceeds it",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-record-transfer-");
    const name = "a".repeat(9 * 1024 * 1024);
    await writeFile(join(root, "large.js"), `function f(){let ${name}=1;}`);
    const response = await cli.run({
      arguments: [
        "analyze-javascript-application",
        root,
        "--analysis-timeout-ms",
        "30000",
        "--json",
      ],
    });
    expect(response.exitCode, `${response.stdout}\n${response.stderr}`).toBe(0);
    const result = javascriptApplicationAnalysisResultSchema.parse(
      parseEvidence(response.json).normalized_result,
    );
    const failures = result.graph.nodes.flatMap(({ observations }) =>
      observations.flatMap(({ properties }) =>
        properties.analysis_failure === undefined
          ? []
          : [properties.analysis_failure],
      ),
    );
    expect(failures).toEqual([
      expect.objectContaining({
        code: "resource_constraint",
        retry_class: "never",
        remediation: { action: expect.not.stringContaining("NODE_OPTIONS") },
        details: expect.objectContaining({
          refusal: expect.objectContaining({
            kind: "fixed_ceiling",
            allowance: "The JavaScript transfer record allowance",
            limit: JAVASCRIPT_ANALYSIS_TRANSFER_RECORD_BYTES,
            unit: "bytes",
          }),
        }),
      }),
    ]);
  },
);
