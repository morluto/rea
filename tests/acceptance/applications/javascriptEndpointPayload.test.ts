import { Client } from "@modelcontextprotocol/client";
import { createHash } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect } from "vitest";

import { contractNamed } from "../../../src/cli/contractCliDescription.js";
import { APPLICATION_TOOL_CONTRACTS } from "../../../src/contracts/applicationToolContracts.js";
import { JAVASCRIPT_APPLICATION_CONTRACT } from "../../../src/contracts/javascript/javascriptApplicationContract.js";
import { javascriptApplicationAnalysisResultSchema } from "../../../src/domain/javascript/javascriptApplicationAnalysis.js";
import { applicationVersionComparisonResultSchema } from "../../../src/domain/javascript/javascriptApplicationVersionComparisonSchemas.js";
import { applicationFeatureTraceResultSchema } from "../../../src/domain/javascript/javascriptFeatureTraceSchemas.js";
import { javaScriptSemanticTraceResultSchema } from "../../../src/domain/javascript/javascriptSemanticTraceSchemas.js";
import { analyzeJavaScriptDirectoryWithMcpEvidence } from "../../support/cli/javascriptApplication.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { cliTest } from "../../support/cli/cliFixture.js";

cliTest(
  "keeps full endpoint evidence usable without copying large values into metadata",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-endpoint-payload-");
    const endpoint = `https://example.invalid/${"part/ğ".repeat(160_000)}`;
    const digestLookalike = `value-sha256:${createHash("sha256").update(JSON.stringify(endpoint)).digest("hex")}`;
    const surrogate = "\ud800".repeat(100);
    const replacement = "\ufffd".repeat(100);
    const values = [
      endpoint,
      digestLookalike,
      "/ok",
      "/ok",
      surrogate,
      replacement,
    ];
    const requests = values
      .map((value) => `fetch(${JSON.stringify(value)});`)
      .join("\n");
    const source = `${requests}\nexport const oversized = ${JSON.stringify(endpoint)};`;
    const sourcePath = join(root, "main.js");
    await writeFile(sourcePath, source);
    const { client, evidence } =
      await analyzeJavaScriptDirectoryWithMcpEvidence(cli, root);
    const result = javascriptApplicationAnalysisResultSchema.parse(
      evidence.normalized_result,
    );
    expect(result.graph.coverage.limits).toContainEqual(
      expect.objectContaining({
        name: "javascript_semantic_primitive_bytes",
      }),
    );
    expect(
      result.semantic_graph.nodes.some(
        ({ kind, properties }) =>
          kind === "literal" && properties.value === endpoint,
      ),
    ).toBe(false);
    const endpoints = result.graph.nodes.filter(
      (node) => node.kind === "endpoint",
    );
    const nodeFor = (value: string) => {
      const node = endpoints.find((candidate) =>
        candidate.observations.some(
          ({ properties }) => properties.value === value,
        ),
      );
      if (node === undefined) throw new Error("Complete endpoint was lost");
      return node;
    };
    const endpointNode = nodeFor(endpoint);
    expect(
      new Set(
        [endpoint, digestLookalike, surrogate, replacement].map(
          (value) => nodeFor(value).node_id,
        ),
      ).size,
    ).toBe(4);
    const repeatedNode = nodeFor("/ok");
    expect(
      endpoints.filter((node) =>
        node.observations.some(({ properties }) => properties.value === "/ok"),
      ),
    ).toHaveLength(1);
    expect(repeatedNode.observations).toHaveLength(2);
    expect(repeatedNode.identity).toMatchObject({
      key: JSON.stringify(["literal", "/ok"]),
    });
    expect(
      repeatedNode.observations.every(({ label }) => label === "/ok"),
    ).toBe(true);
    expect(endpointNode.identity).toMatchObject({
      artifact_sha256: createHash("sha256").update(source).digest("hex"),
    });
    expect(endpointNode.observations[0]?.evidence.location).toMatchObject({
      available: true,
      value: { kind: "source-range", source: "main.js" },
    });
    const requestNodes = result.semantic_graph.nodes.filter(
      (node) =>
        node.kind === "request" && node.properties.endpoint === endpoint,
    );
    expect(requestNodes).toHaveLength(1);

    await verifyEndpointWorkflows({
      client,
      evidenceId: evidence.evidence_id,
      endpoint,
      endpointNodeId: endpointNode.node_id,
      requestNodeIds: requestNodes.map(({ node_id }) => node_id),
      root,
      source,
      sourcePath,
    });
    await client.ping();
  },
);

interface EndpointWorkflowInput {
  readonly client: Client;
  readonly evidenceId: string;
  readonly endpoint: string;
  readonly endpointNodeId: string;
  readonly requestNodeIds: readonly string[];
  readonly root: string;
  readonly source: string;
  readonly sourcePath: string;
}

const verifyEndpointWorkflows = async ({
  client,
  evidenceId,
  endpoint,
  endpointNodeId,
  requestNodeIds,
  root,
  source,
  sourcePath,
}: EndpointWorkflowInput): Promise<void> => {
  const application = {
    kind: "retained-evidence",
    evidence_id: evidenceId,
  };
  const featureResponse = await client.callTool({
    name: "trace_application_feature",
    arguments: {
      application,
      seed: {
        kind: "string",
        value: endpoint,
        match: "exact",
        case_sensitive: true,
      },
    },
  });
  expect(featureResponse.isError).not.toBe(true);
  const featureEvidence = contractNamed(
    APPLICATION_TOOL_CONTRACTS,
    "trace_application_feature",
  ).outputSchema.parse(featureResponse.structuredContent);
  const feature = applicationFeatureTraceResultSchema.parse(
    featureEvidence.normalized_result,
  );
  expect(feature.seed_matches.map(({ node_id }) => node_id)).toContain(
    endpointNodeId,
  );

  const traceResponse = await client.callTool({
    name: "trace_javascript_semantics",
    arguments: {
      application,
      query: {
        seed: { kind: "endpoint", value: endpoint },
        direction: "backward-provenance",
      },
    },
  });
  expect(traceResponse.isError).not.toBe(true);
  const traceEvidence = contractNamed(
    APPLICATION_TOOL_CONTRACTS,
    "trace_javascript_semantics",
  ).outputSchema.parse(traceResponse.structuredContent);
  const trace = javaScriptSemanticTraceResultSchema.parse(
    traceEvidence.normalized_result,
  );
  expect(trace.seed_node_ids).toEqual(requestNodeIds);
  expect(
    trace.nodes.some((node) => node.properties.endpoint === endpoint),
  ).toBe(true);

  await writeFile(sourcePath, `// next artifact version\n${source}`);
  const nextResponse = await client.callTool({
    name: "analyze_javascript_application",
    arguments: { input_path: root, format: "directory" },
  });
  expect(nextResponse.isError).not.toBe(true);
  const nextEvidence = JAVASCRIPT_APPLICATION_CONTRACT.outputSchema.parse(
    nextResponse.structuredContent,
  );
  const next = javascriptApplicationAnalysisResultSchema.parse(
    nextEvidence.normalized_result,
  );
  const nextEndpoint = next.graph.nodes.find(
    (node) =>
      node.kind === "endpoint" &&
      node.observations.some(({ properties }) => properties.value === endpoint),
  );
  if (nextEndpoint === undefined) throw new Error("Next endpoint was lost");
  const comparisonResponse = await client.callTool({
    name: "compare_application_versions",
    arguments: {
      left: application,
      right: {
        kind: "retained-evidence",
        evidence_id: nextEvidence.evidence_id,
      },
    },
  });
  expect(comparisonResponse.isError).not.toBe(true);
  const comparisonEvidence = contractNamed(
    APPLICATION_TOOL_CONTRACTS,
    "compare_application_versions",
  ).outputSchema.parse(comparisonResponse.structuredContent);
  const comparison = applicationVersionComparisonResultSchema.parse(
    comparisonEvidence.normalized_result,
  );
  expect(comparison.items).toContainEqual(
    expect.objectContaining({
      node_kind: "endpoint",
      left_node_id: endpointNodeId,
      right_node_id: nextEndpoint.node_id,
      match: expect.objectContaining({
        status: "matched",
        basis: "semantic-key",
      }),
    }),
  );
};
