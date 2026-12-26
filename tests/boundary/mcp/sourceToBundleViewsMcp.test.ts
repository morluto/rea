import { parseMcpToolError } from "../../fixtures/mcpToolError.js";
import { canonicalOutputSchema } from "../../fixtures/canonicalOutputSchema.js";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, expect, it, onTestFinished, vi } from "vitest";
import { readApplicationGraph } from "../../../src/application/javascript/JavaScriptApplicationEvidenceGraph.js";
import * as sourceToBundleReference from "../../../src/application/javascript/SourceToBundleReference.js";
import { compareSourceToBundle } from "../../../src/domain/javascript/sourceToBundleComparison.js";
import * as sourceToBundleSignals from "../../../src/domain/javascript/sourceToBundleSignals.js";
import { ToolResultDelivery } from "../../../src/server/ToolResultDelivery.js";
import { createMcpSchemaValidation } from "../../fixtures/mcpSchemaValidation.js";
import { createApplicationMcpHarness } from "../../fixtures/applicationMcpHarness.js";
import { parseEvidence } from "../../../src/domain/evidence.js";
import { sourceToBundleComparisonResultSchema } from "../../../src/domain/javascript/sourceToBundleComparisonSchemas.js";
import { analysisViewResultSchema } from "../../../src/domain/analysisView/analysisViewResult.js";
import { createTestBinarySession } from "../../fixtures/binarySession.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { writeFixtureFiles } from "../../support/workspace/writeFixtureFiles.js";
import { importReferenceSource } from "../../support/referenceSourceResourceScope.js";
import { analyzeJavaScriptApplication } from "../../support/javascriptApplicationScope.js";

const schemaValidation = createMcpSchemaValidation();
afterAll(() => schemaValidation.clear());

it.each(["compact"] as const)(
  "selects real source-map correspondence with stable identities and full parent retention (%s)",
  async (profile) => {
    const { root, path, reference, session, client, inputs, call } =
      await comparisonFixture(profile);
    const parent = await call("compare_source_to_bundle", inputs);
    const full = sourceToBundleComparisonResultSchema.parse(
      parent.normalized_result,
    );
    expect(full.summary).toMatchObject({ split: 1, unknown: 2 });
    expect(parent.confidence).toBe("inferred");
    const fileParent = await call("compare_source_to_bundle", {
      ...inputs,
      reference: { kind: "file", path },
    });
    expect(fileParent.normalized_result).toEqual(parent.normalized_result);
    expect(fileParent.parameters.reference_source).toEqual({
      kind: "file",
      path,
      requested_path: path,
    });
    expect(fileParent.evidence_id).not.toBe(parent.evidence_id);
    const secondPath = join(root, "same-graph.json");
    await writeFile(secondPath, JSON.stringify(reference.value));
    const secondParent = await call("compare_source_to_bundle", {
      ...inputs,
      reference: { kind: "file", path: secondPath },
    });
    expect(secondParent.normalized_result).toEqual(parent.normalized_result);
    expect(secondParent.evidence_id).not.toBe(fileParent.evidence_id);
    const summary = await call("compare_source_to_bundle", {
      ...inputs,
      view: { kind: "summary" },
    });
    expect(summary.confidence).toBe("inferred");
    expect(summary.normalized_result).toMatchObject({
      kind: "summary",
      parent_evidence_id: parent.evidence_id,
      summary: { summary: full.summary, source_coverage: full.coverage },
    });
    const { tools } = await client.listTools();
    const ajv = schemaValidation.assertions;
    const comparisonTool = tools.find(
      (tool) => tool.name === "compare_source_to_bundle",
    )!;
    const viewTool = tools.find(
      (tool) => tool.name === "inspect_analysis_view",
    )!;
    for (const tool of [comparisonTool, viewTool]) {
      expect(ajv.validateSchema(tool.inputSchema)).toBe(true);
      const outputSchema: Record<string, unknown> = canonicalOutputSchema(
        tool.name,
      );
      expect(ajv.validateSchema(outputSchema)).toBe(true);
    }
    const request = {
      kind: "source-to-bundle",
      collection: "mappings",
      source_paths: ["src/a.js"],
      fields: ["status", "candidate_count"],
      limit: 1,
    };
    expect(
      ajv.validate(comparisonTool.inputSchema, { ...inputs, view: request }),
    ).toBe(true);
    const selected = await call("compare_source_to_bundle", {
      ...inputs,
      reference: { kind: "file", path },
      view: request,
    });
    const outputSchema: Record<string, unknown> = canonicalOutputSchema(
      comparisonTool.name,
    );
    expect(ajv.validate(outputSchema, selected)).toBe(true);
    expect(selected.confidence).toBe("inferred");
    const page = analysisViewResultSchema.parse(selected.normalized_result);
    expect(page).toMatchObject({
      kind: "source-to-bundle",
      parent_evidence_id: fileParent.evidence_id,
      source_coverage: full.coverage,
      items: [
        {
          mapping_id: full.items[0]!.mapping_id,
          source_index: 0,
          source_path: "src/a.js",
          status: "split",
          candidate_count: 2,
        },
      ],
      coverage: { total: 1, exhausted: true },
    });
    expect(session.evidenceById(fileParent.evidence_id)).toEqual(fileParent);
    const source = {
      kind: "retained-evidence",
      evidence_id: fileParent.evidence_id,
    };
    for (const view of [{ kind: "summary" }, request])
      expect(
        (await call("inspect_analysis_view", { source, view })).confidence,
      ).toBe("inferred");
    await assertRetainedPages(call, source, request, full);
    await writeFile(
      path,
      JSON.stringify({ ...reference.value, root_sha256: "0".repeat(64) }),
    );
    await expectReferenceRefusals({
      client,
      inputs,
      root,
      path,
      source,
      request,
    });
  },
);

it("does not start comparison when cancelled after reading the saved reference", async () => {
  const { path, session, client, inputs, call } =
    await comparisonFixture("compact");
  const controller = new AbortController();
  let queuedCancellation: NodeJS.Immediate | undefined;
  const resolveReference =
    sourceToBundleReference.resolveSourceToBundleReference;
  const resolved = vi
    .spyOn(sourceToBundleReference, "resolveSourceToBundleReference")
    .mockImplementationOnce(async (...args) => {
      const result = await resolveReference(...args);
      if (result.ok)
        queuedCancellation = setImmediate(() =>
          controller.abort(new Error("cancelled after loading the reference")),
        );
      return result;
    });
  const scored = vi.spyOn(
    sourceToBundleSignals,
    "scoreSourceToBundleCandidate",
  );
  const partial = vi.spyOn(
    ToolResultDelivery.prototype,
    "toPartialErrorToolResult",
  );
  onTestFinished(() => {
    if (queuedCancellation !== undefined) clearImmediate(queuedCancellation);
    controller.abort();
    resolved.mockRestore();
    scored.mockRestore();
    partial.mockRestore();
  });
  const args = { ...inputs, reference: { kind: "file", path } };
  const outcome = await client
    .callTool(
      { name: "compare_source_to_bundle", arguments: args },
      { signal: controller.signal },
    )
    .then(
      () => "fulfilled",
      (error: unknown) => error,
    );
  expect(resolved).toHaveBeenCalledTimes(1);
  expect(scored).not.toHaveBeenCalled();
  expect(outcome).toMatchObject({
    code: "REQUEST_TIMEOUT",
    message: expect.stringContaining("cancelled after loading the reference"),
  });
  await expect
    .poll(() => partial.mock.calls[0]?.[0])
    .toMatchObject({
      _tag: "AnalysisCancelledError",
      operation: "compare_source_to_bundle",
    });
  expect(
    session.evidenceInspectionRecords("compare_source_to_bundle").records,
  ).toEqual([]);
  expect(
    session.evidenceForAnalysis(inputs.application.evidence_id),
  ).toBeDefined();

  await client.ping();
  const retry = await call("compare_source_to_bundle", args);
  expect(scored.mock.calls.length).toBeGreaterThan(0);
  expect(
    sourceToBundleComparisonResultSchema.parse(retry.normalized_result),
  ).toMatchObject({ summary: { split: 1, unknown: 2 } });
});

it("stops scoring candidates when an in-progress comparison is cancelled", async () => {
  const { session, client, inputs, call, reference } =
    await comparisonFixture("compact");
  const controller = new AbortController();
  const reason = "cancelled during source-to-bundle scoring";
  const score = sourceToBundleSignals.scoreSourceToBundleCandidate;
  const clock = vi.spyOn(performance, "now").mockReturnValue(0);
  const partial = vi.spyOn(
    ToolResultDelivery.prototype,
    "toPartialErrorToolResult",
  );
  let queuedCancellation: NodeJS.Immediate | undefined;
  const scored = vi
    .spyOn(sourceToBundleSignals, "scoreSourceToBundleCandidate")
    .mockImplementationOnce((...args) => {
      const candidate = score(...args);
      clock.mockReturnValue(100);
      queuedCancellation = setImmediate(() =>
        controller.abort(new Error(reason)),
      );
      return candidate;
    });
  onTestFinished(() => {
    if (queuedCancellation !== undefined) clearImmediate(queuedCancellation);
    controller.abort();
    clock.mockRestore();
    scored.mockRestore();
    partial.mockRestore();
  });

  const outcome = await client
    .callTool(
      { name: "compare_source_to_bundle", arguments: inputs },
      { signal: controller.signal },
    )
    .then(
      () => "fulfilled",
      (error: unknown) => error,
    );
  expect(scored).toHaveBeenCalledTimes(1);
  expect(outcome).toMatchObject({
    code: "REQUEST_TIMEOUT",
    message: expect.stringContaining(reason),
  });
  await expect
    .poll(() => partial.mock.calls[0]?.[0])
    .toMatchObject({
      _tag: "AnalysisCancelledError",
      operation: "compare_source_to_bundle",
    });
  expect(
    session.evidenceInspectionRecords("compare_source_to_bundle").records,
  ).toEqual([]);
  const source = readApplicationGraph(
    "compare_source_to_bundle",
    session.evidenceForAnalysis(inputs.application.evidence_id),
  );
  if (!source.ok) throw source.error;

  await client.ping();
  const retry = await call("compare_source_to_bundle", inputs);
  expect(scored.mock.calls.length).toBeGreaterThan(2);
  const result = sourceToBundleComparisonResultSchema.parse(
    retry.normalized_result,
  );
  expect(result).toMatchObject({ summary: { split: 1, unknown: 2 } });
  const { evidence, graph, rootArtifactSha256 } = source.value;
  expect(result).toEqual(
    compareSourceToBundle({
      reference: reference.value,
      application: {
        evidenceId: evidence.evidence_id,
        graph,
        rootArtifactSha256,
      },
    }),
  );
});

const comparisonFixture = async (profile: "compact") => {
  const root = await createTestTempDirectory("rea-source-view-");
  const previous = join(root, "previous"),
    current = join(root, "current");
  await writeFixtureFiles(previous, {
    "src/other/a.js": "export const unrelated = 3;\n",
    "src/a.js": "export const value = 1;\n",
    "src/unseen.js": "export const unseen = 1;\n",
    "src/b.js": "export const other = 1;\n",
  });
  const bundleFiles: Record<string, string> = {};
  for (const [name, source, binding] of [
    ["one", "a", "value"],
    ["two", "a", "value"],
    ["three", "b", "other"],
  ] as const) {
    bundleFiles[`dist/${name}.js`] =
      `var ${binding} = 2;\n//# sourceMappingURL=${name}.js.map\n`;
    bundleFiles[`dist/${name}.js.map`] = JSON.stringify({
      version: 3,
      file: `${name}.js`,
      sources: [`../src/${source}.js`],
      sourcesContent: [`export const ${binding} = 2;\n`],
      names: [],
      mappings: "AAAA",
    });
  }
  await writeFixtureFiles(current, bundleFiles);
  const reference = await importReferenceSource({
    root: previous,
    caller: "source-view-test",
    policy: { secretPatterns: [] },
  });
  if (!reference.ok) throw reference.error;
  const application = await analyzeJavaScriptApplication({
    input_path: current,
    max_semantic_nodes: 1,
    max_semantic_nodes_per_file: 1,
  });
  if (!application.ok) throw application.error;
  const path = join(root, "reference.json");
  await writeFile(path, JSON.stringify(reference.value));
  const session = createTestBinarySession(() => {
    throw new Error("Views must not open a native provider");
  });
  const { client } = await createApplicationMcpHarness({
    session,
    clientIdentity: { name: "source-view", version: "1" },
    schemaValidator: schemaValidation,
    serverOptions: {
      environment: { ...process.env, REA_MCP_INPUT_SCHEMA_PROFILE: profile },
    },
  });
  expect(session.recordEvidence(application.value).ok).toBe(true);
  const inputs = {
    reference: reference.value,
    application: {
      kind: "retained-evidence",
      evidence_id: application.value.evidence_id,
    },
  };
  const call = async (name: string, args: Record<string, unknown>) => {
    const reply = await client.callTool({ name, arguments: args });
    expect(reply.isError, JSON.stringify(reply)).not.toBe(true);
    return parseEvidence(reply.structuredContent);
  };
  return { root, path, reference, session, client, inputs, call };
};

const assertRetainedPages = async (
  call: Awaited<ReturnType<typeof comparisonFixture>>["call"],
  source: Record<string, unknown>,
  request: Record<string, unknown>,
  full: ReturnType<typeof sourceToBundleComparisonResultSchema.parse>,
) => {
  const view = async (value: Record<string, unknown>) =>
    analysisViewResultSchema.parse(
      (await call("inspect_analysis_view", { source, view: value }))
        .normalized_result,
    );
  for (const selector of [
    { source_paths: [] },
    { mapping_ids: [] },
    { statuses: [] },
    { source_paths: ["Src/a.js"] },
    { offset: 100 },
  ])
    expect(
      await view({
        kind: "source-to-bundle",
        collection: "mappings",
        ...selector,
      }),
    ).toMatchObject({ items: [], coverage: { exhausted: true } });
  const identity = await view({ ...request, fields: [] });
  expect(identity).toMatchObject({
    items: [
      {
        mapping_id: full.items[0]!.mapping_id,
        source_path: "src/a.js",
        source_index: 0,
      },
    ],
  });
  if (identity.kind !== "source-to-bundle") throw new Error("Expected page");
  expect(Object.keys(identity.items[0]!)).toEqual([
    "mapping_id",
    "source_path",
    "source_index",
  ]);
  for (let offset = 0; offset < 2; offset++) {
    const candidate = full.items[0]!.candidates[offset]!;
    expect(
      await view({
        kind: "source-to-bundle",
        collection: "candidates",
        mapping_ids: [full.items[0]!.mapping_id],
        fields: ["signals"],
        offset,
        limit: 1,
      }),
    ).toMatchObject({
      items: [
        {
          mapping_id: full.items[0]!.mapping_id,
          candidate_index: offset,
          current_node_id: candidate.current_node_id,
          mapped: full.items[0]!.current_node_ids.includes(
            candidate.current_node_id,
          ),
          signals: candidate.signals,
        },
      ],
      coverage: { total: 2, next_offset: offset === 0 ? 1 : null },
    });
  }
  await assertCandidateBoundaryPages(view);
  const weak = await view({
    kind: "source-to-bundle",
    collection: "candidates",
    source_paths: ["src/other/a.js"],
    fields: ["confidence"],
  });
  expect(weak).toMatchObject({
    items: [
      { source_path: "src/other/a.js", mapped: false, confidence: "low" },
      { source_path: "src/other/a.js", mapped: false, confidence: "low" },
    ],
    coverage: { total: 2, exhausted: true },
  });
  expect(await view({ kind: "summary" })).toMatchObject({
    summary: {
      summary: full.summary,
      source_coverage: full.coverage,
      unmapped_current_node_count: full.unmapped_current_node_ids.length,
    },
  });
};

const assertCandidateBoundaryPages = async (
  view: (
    value: Record<string, unknown>,
  ) => Promise<ReturnType<typeof analysisViewResultSchema.parse>>,
) => {
  const boundary = await view({
    kind: "source-to-bundle",
    collection: "candidates",
    fields: [],
    offset: 1,
    limit: 3,
  });
  expect(boundary).toMatchObject({
    items: [
      {
        source_path: "src/a.js",
        source_index: 0,
        candidate_index: 1,
        mapped: true,
      },
      {
        source_path: "src/b.js",
        source_index: 1,
        candidate_index: 0,
        mapped: true,
      },
      {
        source_path: "src/other/a.js",
        source_index: 2,
        candidate_index: 0,
        mapped: false,
      },
    ],
    coverage: { total: 5, next_offset: 4, exhausted: false },
  });
  expect(
    await view({
      kind: "source-to-bundle",
      collection: "candidates",
      source_paths: ["src/a.js", "src/b.js"],
      fields: [],
      offset: 1,
      limit: 2,
    }),
  ).toMatchObject({
    items: [
      { source_path: "src/a.js", source_index: 0, candidate_index: 1 },
      { source_path: "src/b.js", source_index: 1, candidate_index: 0 },
    ],
    coverage: { total: 3, next_offset: null, exhausted: true },
  });
};

const expectReferenceRefusals = async ({
  client,
  inputs,
  root,
  path,
  source,
  request,
}: Pick<
  Awaited<ReturnType<typeof comparisonFixture>>,
  "client" | "inputs" | "root" | "path"
> & {
  readonly source: Readonly<Record<string, unknown>>;
  readonly request: Readonly<Record<string, unknown>>;
}) => {
  const refusal = async (name: string, arguments_: Record<string, unknown>) =>
    parseMcpToolError(await client.callTool({ name, arguments: arguments_ }))
      .error;
  expect(
    await refusal("compare_source_to_bundle", {
      ...inputs,
      reference: { kind: "file", path },
    }),
  ).toMatchObject({
    code: "evidence_integrity_mismatch",
    category: "integrity_mismatch",
    retry_class: "never",
    message:
      "The selected historical source graph's entries do not match its root_sha256 commitment.",
    details: {
      reason: `Historical source graph ${path} does not match its root_sha256 commitment.`,
    },
  });
  expect(
    await refusal("compare_source_to_bundle", {
      ...inputs,
      reference: { kind: "file", path: "relative.json" },
    }),
  ).toMatchObject({
    code: "invalid_request",
    details: {
      issues: [{ path: ["reference", "path"], reason: "invalid_format" }],
    },
  });
  for (const [selected, reason] of [
    [root, "not-file"],
    [join(root, "missing.json"), "missing"],
  ] as const)
    expect(
      await refusal("compare_source_to_bundle", {
        ...inputs,
        reference: { kind: "file", path: selected },
      }),
    ).toMatchObject({
      code: "invalid_request",
      details: { operation: "read", reason, path: selected },
    });
  expect(
    await refusal("inspect_analysis_view", {
      source,
      view: { ...request, fields: ["not_a_field"] },
    }),
  ).toMatchObject({
    code: "invalid_request",
    details: {
      issues: [{ path: ["view", "fields", 0], reason: "invalid_value" }],
    },
  });
};
