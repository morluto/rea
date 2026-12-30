import { createHash } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect } from "vitest";

import { toolContract } from "../../../src/contracts/toolContracts.js";
import { javascriptApplicationAnalysisResultSchema } from "../../../src/domain/javascript/javascriptApplicationAnalysis.js";
import { fileLocalToolsMcp } from "../../fixtures/localToolsMcp.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { cliTest } from "../../support/cli/cliFixture.js";

const mcp = fileLocalToolsMcp();

cliTest(
  "reports a configuration default over the string budget through CLI and MCP",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-literal-budget-");
    const source = `process.env.MODE ?? ${JSON.stringify("x".repeat(200_000))};\n`;
    await writeFile(join(root, "main.js"), source);
    const output = await cli.run({
      arguments: ["analyze-javascript-application", root, "--json"],
    });
    expect(output.exitCode).toBe(0);
    const response = await mcp.client.callTool({
      name: "analyze_javascript_application",
      arguments: { input_path: root },
    });
    expect(response.isError).not.toBe(true);
    const { outputSchema } = toolContract("analyze_javascript_application");
    const evidence = [output.json, response.structuredContent].map((value) =>
      outputSchema.parse(value),
    );
    expect(evidence[1]?.evidence_id).toBe(evidence[0]?.evidence_id);
    for (const { normalized_result } of evidence) {
      const { graph, semantic_graph } =
        javascriptApplicationAnalysisResultSchema.parse(normalized_result);
      expect(graph.coverage).toMatchObject({
        status: "partial",
        limits: expect.arrayContaining([
          expect.objectContaining({
            name: "javascript_semantic_primitive_bytes",
            unit: "bytes",
            value: 1_048_576,
          }),
        ]),
      });
      const node = semantic_graph.nodes.find(
        ({ kind, properties }) =>
          kind === "config-source" && properties.source_kind === "default",
      );
      expect(node?.properties).toMatchObject({
        value: null,
        value_resource_limit: "primitive-bytes",
      });
      expect(semantic_graph.unknowns).toContainEqual(
        expect.objectContaining({
          node_id: node?.node_id,
          reason: "resource-limit",
        }),
      );
      expect(
        graph.nodes.find(({ kind }) => kind === "javascript-asset")?.identity,
      ).toMatchObject({
        sha256: createHash("sha256").update(source).digest("hex"),
      });
    }
  },
);
