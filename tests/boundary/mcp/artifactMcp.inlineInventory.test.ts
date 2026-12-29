import { unknownTarget } from "../../../src/domain/targetIdentity.js";
import { fileSubjectDisplay } from "../../fixtures/evidenceSubject.js";
import {
  canonicalInputSchema,
  withCanonicalOutputSchema,
} from "../../fixtures/canonicalOutputSchema.js";
import { parseMcpToolError } from "../../fixtures/mcpToolError.js";
import { INLINE_EVIDENCE_MCP_ENVIRONMENT } from "../../../scripts/lib/mcp-verification-environment.mjs";
import { readFile, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";

import type { Client } from "@modelcontextprotocol/client";
import { TextReader, Uint8ArrayWriter, ZipWriter } from "@zip.js/zip.js";
import { afterAll, expect, vi } from "vitest";
import { mcpTest } from "../../support/mcp/mcpFixture.js";
import { ownArtifactSession } from "../../support/mcp/artifactSession.js";
import { createMcpSchemaValidation } from "../../fixtures/mcpSchemaValidation.js";
import { z } from "zod";
import { keyedArchiveResultSchema } from "../../../src/domain/apple/keyedArchive.js";

import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { writeOrderedZip } from "../../fixtures/artifactEntryOrder.js";
import { createTestBinarySession } from "../../fixtures/binarySession.js";
import { createDeferred } from "../../fixtures/deferred.js";
import { observeToolCall } from "../../support/mcpToolCallObserver.js";
import * as evidenceInputResolver from "../../../src/application/EvidenceInputResolver.js";
import * as byteBoundedViewRows from "../../../src/domain/analysisView/byteBoundedViewRows.js";
import * as inventoryPathGlob from "../../../src/domain/analysisView/inventoryPathGlob.js";
import * as canonicalOrdering from "../../../src/domain/canonicalOrdering.js";
import { ArtifactProvider } from "../../../src/artifacts/ArtifactProvider.js";
import { createServer } from "../../../src/server/createServer.js";
import {
  createEvidence,
  parseEvidence,
  type Evidence,
} from "../../../src/domain/evidence.js";
import { artifactInspectionResultSchema } from "../../../src/domain/artifactInspection.js";
import { artifactInventoryResultSchema } from "../../../src/domain/artifactGraph.js";
import {
  artifactGraphDigest,
  artifactManifestId,
} from "../../../src/domain/artifactIdentity.js";
import { evidenceBundleSchema } from "../../../src/domain/evidenceBundle.js";

import {
  analysisViewResultSchema,
  type AnalysisViewResult,
} from "../../../src/domain/analysisView/analysisViewResult.js";

const schemaValidation = createMcpSchemaValidation();
afterAll(() => schemaValidation.clear());

mcpTest(
  "stops retained inventory and inspection summaries when the MCP caller cancels",
  async ({ mcp, onTestFinished }) => {
    const root = await createTestTempDirectory("rea-inventory-summary-cancel-");
    const archive = join(root, "summary.zip");
    const files = 1_056;
    await writeOrderedZip(
      archive,
      Array.from({ length: files }, (_, index) => `item-${String(index)}.txt`),
    );
    const session = createTestBinarySession(new ArtifactProvider(process.env));
    ownArtifactSession(session, onTestFinished);
    const client = await mcp.connect(
      createServer(
        { kind: "session", session },
        {
          environment: {
            ...INLINE_EVIDENCE_MCP_ENVIRONMENT,
            REA_MCP_MAX_RESPONSE_BYTES: "10485760",
            REA_AGENT_RESULT_BUDGET_BYTES: "unbudgeted",
          },
        },
      ),
      { name: "inventory-summary-cancel", version: "1" },
      schemaValidation,
    );
    const opened = await client.callTool({
      name: "open_binary",
      arguments: { path: archive },
    });
    expect(opened.isError).not.toBe(true);
    const inspected = await client.callTool({
      name: "inspect_artifact",
      arguments: { detail: "complete" },
    });
    expect(inspected.isError).not.toBe(true);
    const inspection = parseEvidence(inspected.structuredContent);
    const { substeps } = artifactInspectionResultSchema.parse(
      inspection.normalized_result,
    );
    const inventory = substeps[0]?.evidence;
    if (inventory === undefined) throw new Error("Missing inventory Evidence");
    expect(session.recordEvidence(inventory).ok).toBe(true);
    const recordIds = () =>
      session.recordsForAnalysis().map(({ evidence_id }) => evidence_id);
    for (const parent of [inventory, inspection]) {
      const request = {
        name: "inspect_analysis_view",
        arguments: {
          source: {
            kind: "retained-evidence",
            evidence_id: parent.evidence_id,
          },
          view: { kind: "summary" },
        },
      };
      const originalIds = recordIds();
      const controller = new AbortController();
      const reachedCancellation = createDeferred<void>();
      const resolveSource = evidenceInputResolver.resolveEvidenceInput;
      const resolution = vi
        .spyOn(evidenceInputResolver, "resolveEvidenceInput")
        .mockImplementationOnce((...args) => {
          const result = resolveSource(...args);
          if (result.ok && result.value.evidence_id === parent.evidence_id)
            setImmediate(() => {
              controller.abort();
              reachedCancellation.resolve();
            });
          return result;
        });
      const observed = observeToolCall(request.name, { kind: "none" });
      try {
        const outcome = await client
          .callTool(request, { signal: controller.signal })
          .then(
            () => "replied",
            () => "cancelled",
          );
        expect(resolution).toHaveBeenCalledTimes(1);
        expect(resolution.mock.results[0]?.value).toMatchObject({
          ok: true,
          value: { evidence_id: parent.evidence_id },
        });
        await reachedCancellation.promise;
        await observed.settled(
          new Promise<never>(() => undefined),
          request.name,
        );
        expect.soft(outcome, parent.operation).toBe("cancelled");
        expect.soft(observed.replies, parent.operation).toHaveLength(0);
        expect.soft(recordIds(), parent.operation).toEqual(originalIds);
      } finally {
        controller.abort();
        observed.restore();
        resolution.mockRestore();
      }
      expect(session.evidenceById(parent.evidence_id)?.evidence_id).toBe(
        parent.evidence_id,
      );
      await expect(client.ping()).resolves.toEqual({});
      const retry = await client.callTool(request);
      expect(retry.isError).not.toBe(true);
      expect(parseEvidence(retry.structuredContent)).toMatchObject({
        evidence_links: [parent.evidence_id],
        normalized_result: {
          kind: "summary",
          parent_evidence_id: parent.evidence_id,
          parent_operation: parent.operation,
          summary: {
            available_counts: { occurrences: files + 1 },
            observed_entry_kind_counts: { file: files + 1 },
            inventory_evidence_ids: [inventory.evidence_id],
            source_complete: true,
          },
        },
      });
    }
  },
);

for (const rowBytes of [1_100_000, 6_000_000]) {
  mcpTest(
    `pages past an intact oversized inventory row (${rowBytes} bytes)`,
    async ({ mcp, onTestFinished }) => {
      const directory = await createTestTempDirectory(
        "rea-inventory-large-row-",
      );
      const archive = join(directory, "rows.zip");
      const paths = ["a-before.txt", "m-oversized.txt", "z-after.txt"];
      const writer = new ZipWriter(new Uint8ArrayWriter());
      for (const path of paths) await writer.add(path, new TextReader(path));
      await writeFile(archive, await writer.close());
      const session = createTestBinarySession(
        new ArtifactProvider(process.env),
      );
      ownArtifactSession(session, onTestFinished);
      const client = await mcp.connect(
        createServer(
          { kind: "session", session },
          {
            environment: {
              ...process.env,
              ...INLINE_EVIDENCE_MCP_ENVIRONMENT,
              REA_MCP_MAX_RESPONSE_BYTES: "10485760",
            },
          },
        ),
        { name: "inventory-large-row", version: "1" },
        schemaValidation,
      );
      expect(
        (
          await client.callTool({
            name: "open_binary",
            arguments: { path: archive },
          })
        ).isError,
      ).not.toBe(true);
      const inspected = await client.callTool({
        name: "inspect_artifact",
        arguments: { detail: "complete" },
      });
      expect(inspected.isError).not.toBe(true);
      const inventoryEvidence = artifactInspectionResultSchema.parse(
        parseEvidence(inspected.structuredContent).normalized_result,
      ).substeps[0]?.evidence;
      if (inventoryEvidence === undefined) throw new Error("Missing inventory");
      const graph = artifactInventoryResultSchema.parse(
        inventoryEvidence.normalized_result,
      );
      const middle = graph.occurrences.find(
        (row) => row.logical_path === paths[1],
      );
      if (middle === undefined) throw new Error("Missing middle occurrence");
      middle.source_path = "/" + "x".repeat(rowBytes);
      const digest = artifactGraphDigest({
        nodes: graph.nodes,
        occurrences: graph.occurrences,
        edges: graph.edges,
        contradictions: graph.integrity_contradictions,
      });
      graph.manifest.graph_sha256 = digest;
      graph.manifest.manifest_id = artifactManifestId(
        graph.manifest.root_artifact_id,
        digest,
      );
      const parent = createEvidence(
        { path: archive, sha256: graph.manifest.root_sha256, format: "zip" },
        inventoryEvidence.provider,
        { operation: "inventory_artifact", parameters: {}, result: graph },
      );
      expect(session.recordEvidence(parent).ok).toBe(true);
      expect(
        (await client.callTool({ name: "close_binary", arguments: {} }))
          .isError,
      ).not.toBe(true);
      await unlink(archive);
      const view = {
        kind: "inventory",
        collection: "occurrences",
        path_globs: ["*.txt"],
        fields: ["logical_path", "source_path"],
        limit: 3,
      };
      const readView = await createInventoryViewReader(client, parent);
      const first = await readView({ ...view, offset: 0 });
      expect(first.result).toMatchObject({
        byte_limited: true,
        coverage: { total: 3, examined: 1, next_offset: 1 },
      });
      const response = await client.callTool({
        name: "inspect_analysis_view",
        arguments: {
          source: {
            kind: "retained-evidence",
            evidence_id: parent.evidence_id,
          },
          view: { ...view, offset: 1 },
        },
      });
      let second: AnalysisViewResult;
      if (rowBytes === 1_100_000) {
        expect(response.isError).not.toBe(true);
        second = analysisViewResultSchema.parse(
          parseEvidence(response.structuredContent).normalized_result,
        );
      } else {
        expect(response.isError).toBe(true);
        const reference = z
          .object({
            error: z.object({
              details: z.object({
                reported_limits: z.object({
                  evidence_reference: z.object({ evidence_id: z.string() }),
                }),
              }),
            }),
          })
          .parse(parseMcpToolError(response)).error.details
          .reported_limits.evidence_reference;
        const bundlePath = join(directory, "retained.json");
        expect(
          (
            await client.callTool({
              name: "export_evidence_bundle",
              arguments: { path: bundlePath },
            })
          ).isError,
        ).not.toBe(true);
        const bundle = evidenceBundleSchema.parse(
          JSON.parse(await readFile(bundlePath, "utf8")),
        );
        const retained = bundle.records.find(
          (record) => record.evidence_id === reference.evidence_id,
        );
        expect(
          bundle.records.some(
            (record) => record.evidence_id === parent.evidence_id,
          ),
        ).toBe(true);
        if (retained === undefined) throw new Error("Missing retained page");
        second = analysisViewResultSchema.parse(retained.normalized_result);
      }
      expect(second).toMatchObject({
        parent_evidence_id: parent.evidence_id,
        coverage: { total: 3, examined: 1, next_offset: 2 },
      });
      const last = await readView({ ...view, offset: 2 });
      expect(last.result).toMatchObject({
        coverage: { total: 3, examined: 1, next_offset: null, exhausted: true },
      });
      const expected = graph.occurrences
        .filter((row) => paths.includes(row.logical_path))
        .map(
          ({
            occurrence_id,
            artifact_id,
            parent_occurrence_id,
            logical_path,
            source_path,
          }) => ({
            occurrence_id,
            artifact_id,
            parent_occurrence_id,
            logical_path,
            source_path,
          }),
        );
      const items: unknown[] = [];
      for (const page of [first.result, second, last.result]) {
        if (page.kind !== "inventory")
          throw new Error("Expected inventory page");
        items.push(...page.items);
      }
      expect(items).toEqual(expected);
    },
  );
}

const assertInventorySubjectValidation = async (
  client: Client,
  source: Evidence,
): Promise<void> => {
  const result =
    source.operation === "inspect_artifact"
      ? artifactInspectionResultSchema.parse(source.normalized_result)
          .substeps[0]?.evidence.normalized_result
      : source.normalized_result;
  const inventory = artifactInventoryResultSchema.parse(result);
  for (const target of [
    unknownTarget("not-observed"),
    {
      path: fileSubjectDisplay(source.subject).local_path,
      sha256: inventory.manifest.root_sha256,
      format: "file" as const,
    },
    {
      path: fileSubjectDisplay(source.subject).local_path,
      sha256: "f".repeat(64),
      format: inventory.manifest.root_format,
    },
  ]) {
    const inconsistent = createEvidence(target, source.provider, {
      operation: source.operation,
      parameters: source.parameters,
      result: source.normalized_result,
    });
    for (const view of [
      { kind: "summary" },
      { kind: "inventory", collection: "nodes", offset: 0, limit: 1 },
    ]) {
      const reply = await client.callTool({
        name: "inspect_analysis_view",
        arguments: { source: { kind: "inline", evidence: inconsistent }, view },
      });
      expect(parseMcpToolError(reply)).toMatchObject({
        error: {
          code: "invalid_request",
          details: {
            issues: [
              {
                path: ["source"],
                reason: "invalid_value",
                message: expect.stringContaining("subject does not match"),
              },
            ],
          },
        },
      });
    }
  }
};

mcpTest(
  "preserves keyed archive identities and rejects inconsistent inventory carrier subjects",
  async ({ mcp, onTestFinished }) => {
    const directory = await createTestTempDirectory("rea-keyed-mcp-");
    const path = join(directory, "archive.plist");
    await writeFile(
      path,
      await readFile(
        new URL(
          "../../fixtures/golden/keyed-archive/foundation.xml",
          import.meta.url,
        ),
      ),
    );
    const session = createTestBinarySession(new ArtifactProvider(process.env));
    ownArtifactSession(session, onTestFinished);
    const client = await mcp.connect(
      createServer({ kind: "session", session }),
      { name: "keyed-mcp-test", version: "1" },
      schemaValidation,
    );
    const opened = await client.callTool({
      name: "open_binary",
      arguments: { path },
    });
    expect(opened.isError).not.toBe(true);
    const called = await client.callTool({
      name: "inspect_keyed_archive",
      arguments: {},
    });
    expect(called.isError, JSON.stringify(called.structuredContent)).not.toBe(
      true,
    );
    const graph = keyedArchiveResultSchema.parse(
      z
        .object({ normalized_result: z.unknown() })
        .parse(called.structuredContent).normalized_result,
    );
    expect(graph.references).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ source: 2, target: 2, status: "resolved" }),
        expect.objectContaining({
          source: 1,
          target: 2,
          status: "resolved",
        }),
      ]),
    );
    const rejected = await client.callTool({
      name: "inspect_keyed_archive",
      arguments: { path: "other.plist" },
    });
    expect(rejected.isError).toBe(true);
    expect(parseMcpToolError(rejected)).toMatchObject({
      error: {
        code: "invalid_request",
        details: {
          issues: [
            {
              path: ["path"],
              reason: "invalid_value",
              expected: "archive.plist",
            },
          ],
        },
      },
    });
    const missingRoot = await client.callTool({
      name: "inspect_keyed_archive",
      arguments: { root: "missing" },
    });
    expect(missingRoot.isError).toBe(true);
    expect(parseMcpToolError(missingRoot)).toMatchObject({
      error: {
        code: "invalid_request",
        details: {
          issues: [
            {
              path: ["root"],
              reason: "invalid_value",
              message: expect.stringContaining("missing"),
              expected: Object.keys(graph.roots),
            },
          ],
        },
      },
    });
    const inspected = await client.callTool({
      name: "inspect_artifact",
      arguments: {},
    });
    expect(inspected.isError).not.toBe(true);
    const parent = parseEvidence(inspected.structuredContent);
    const inspection = artifactInspectionResultSchema.parse(
      parent.normalized_result,
    );
    const inventory = inspection.substeps[0]?.evidence;
    if (inventory === undefined) throw new Error("Missing inventory Evidence");
    await assertInventorySubjectValidation(client, inventory);
    await assertInventorySubjectValidation(client, parent);
  },
);

const createInventoryViewReader = async (client: Client, parent: Evidence) => {
  const advertised = (await client.listTools()).tools.find(
    (tool) => tool.name === "inspect_analysis_view",
  );
  if (advertised === undefined)
    throw new Error("Missing advertised view schemas");
  const ajv = schemaValidation.assertions;
  const inputSchema: Record<string, unknown> = advertised.inputSchema;
  const malformed = {
    source: { kind: "retained-evidence", evidence_id: parent.evidence_id },
    view: { kind: "inventory", collection: "nodes", logical_paths: [] },
  };
  expect(ajv.validate(canonicalInputSchema(advertised.name), malformed)).toBe(
    false,
  );
  const rejected = await client.callTool({
    name: "inspect_analysis_view",
    arguments: malformed,
  });
  expect(parseMcpToolError(rejected)).toMatchObject({
    error: { code: "invalid_request", category: "invalid_input" },
  });
  const readView = async (
    view: Record<string, unknown>,
    source = {
      kind: "retained-evidence",
      evidence_id: parent.evidence_id,
    },
  ) => {
    const arguments_ = { source, view };
    expect(
      ajv.validate(inputSchema, arguments_),
      JSON.stringify(ajv.errors),
    ).toBe(true);
    const reply = await client.callTool(
      { name: "inspect_analysis_view", arguments: arguments_ },
      { toolDefinition: withCanonicalOutputSchema(advertised) },
    );
    if (reply.isError)
      throw new Error(JSON.stringify(parseMcpToolError(reply)));
    const evidence = parseEvidence(reply.structuredContent);
    return {
      evidence,
      result: analysisViewResultSchema.parse(evidence.normalized_result),
    };
  };
  return readView;
};

const assertPortableRoundtrip = async (
  client: Client,
  directory: string,
  parent: Evidence,
  originalView: AnalysisViewResult,
) => {
  const saved = join(directory, "evidence.json");
  const exported = await client.callTool({
    name: "export_evidence_bundle",
    arguments: { path: saved },
  });
  if (exported.isError)
    throw new Error(JSON.stringify(parseMcpToolError(exported)));
  const closed = await client.callTool({
    name: "close_binary",
    arguments: {},
  });
  if (closed.isError)
    throw new Error(JSON.stringify(parseMcpToolError(closed)));
  const summaryRequest = {
    name: "inspect_analysis_view",
    arguments: {
      source: { kind: "retained-evidence", evidence_id: parent.evidence_id },
      view: { kind: "summary" },
    },
  } as const;
  const retained = await client.callTool(summaryRequest);
  if (retained.isError)
    throw new Error(JSON.stringify(parseMcpToolError(retained)));
  expect(parseEvidence(retained.structuredContent).normalized_result).toEqual(
    originalView,
  );
  const reset = await client.callTool({
    name: "reset_investigation",
    arguments: {},
  });
  if (reset.isError) throw new Error(JSON.stringify(parseMcpToolError(reset)));
  const missing = await client.callTool(summaryRequest);
  expect(parseMcpToolError(missing)).toMatchObject({
    error: { details: { reason: "missing" } },
  });
  const imported = await client.callTool({
    name: "import_evidence_bundle",
    arguments: { path: saved },
  });
  if (imported.isError)
    throw new Error(JSON.stringify(parseMcpToolError(imported)));
  const restored = await client.callTool(summaryRequest);
  if (restored.isError)
    throw new Error(JSON.stringify(parseMcpToolError(restored)));
  expect(parseEvidence(restored.structuredContent).normalized_result).toEqual(
    originalView,
  );
};

const assertSummaryDelivery = async (
  client: Client,
  session: ReturnType<typeof createTestBinarySession>,
  complete: Evidence,
) => {
  expect(complete.parameters).toMatchObject({ detail: "complete" });
  const reply = await client.callTool({
    name: "inspect_artifact",
    arguments: { detail: "summary" },
  });
  expect(reply.isError, JSON.stringify(reply.structuredContent)).not.toBe(true);
  const projected = parseEvidence(reply.structuredContent);
  const view = analysisViewResultSchema.parse(projected.normalized_result);
  expect(projected.operation).toBe("inspect_analysis_view");
  expect(view.kind).toBe("summary");
  const retained = session.evidenceById(view.parent_evidence_id);
  if (retained === undefined) throw new Error("Missing complete inspection");
  expect(retained.operation).toBe("inspect_artifact");
  expect(retained.parameters).toMatchObject({ detail: "summary" });
  expect(retained.normalized_result).toEqual(complete.normalized_result);
  expect(retained.evidence_id).not.toBe(projected.evidence_id);
  const inspection = artifactInspectionResultSchema.parse(
    retained.normalized_result,
  );
  expect(
    session.evidenceById(inspection.substeps[0]?.evidence_id ?? ""),
  ).toEqual(inspection.substeps[0]?.evidence);
  const explicit = await client.callTool({
    name: "inspect_artifact",
    arguments: { detail: "complete" },
  });
  expect(explicit.isError).not.toBe(true);
  expect(parseEvidence(explicit.structuredContent).normalized_result).toEqual(
    complete.normalized_result,
  );
};

const assertOccurrencePages = async (
  readView: Awaited<ReturnType<typeof createInventoryViewReader>>,
  occurrences: z.output<typeof artifactInventoryResultSchema>["occurrences"],
) => {
  const paths = ["files/0.txt", "files/519.txt", "missing.txt"];
  const matched = occurrences.filter((row) => paths.includes(row.logical_path));
  expect(matched.map((row) => row.logical_path)).toEqual(paths.slice(0, 2));
  const selected = await readView({
    kind: "inventory",
    collection: "occurrences",
    logical_paths: paths,
    offset: 0,
    limit: 1,
  });
  expect(selected.result).toMatchObject({
    kind: "inventory",
    source_complete: true,
    items: matched.slice(0, 1),
    coverage: { examined: 1, total: 2, next_offset: 1, exhausted: false },
  });
  const next = await readView({
    kind: "inventory",
    collection: "occurrences",
    logical_paths: paths,
    offset: 1,
    limit: 1,
  });
  expect(next.result).toMatchObject({
    items: matched.slice(1, 2),
    coverage: { examined: 1, next_offset: null, exhausted: true },
  });
  const none = await readView({
    kind: "inventory",
    collection: "occurrences",
    logical_paths: [],
  });
  expect(none.result).toMatchObject({
    items: [],
    coverage: { total: 0, exhausted: true },
  });
};

const assertCancelledOccurrencePages = async (
  client: Client,
  session: ReturnType<typeof createTestBinarySession>,
  parent: Evidence,
  {
    largestPath,
    largestSize,
    total,
    firstOccurrence,
  }: {
    largestPath: string;
    largestSize: number;
    total: number;
    firstOccurrence: z.output<
      typeof artifactInventoryResultSchema
    >["occurrences"][number];
  },
) => {
  const request = (filterByPath = true, ranked = true, offset = 0) => ({
    name: "inspect_analysis_view",
    arguments: {
      source: { kind: "retained-evidence", evidence_id: parent.evidence_id },
      view: {
        kind: "inventory",
        collection: "occurrences",
        ...(filterByPath ? { path_globs: ["files/**"] } : {}),
        ...(ranked
          ? { order_by: { field: "declared_size", direction: "descending" } }
          : {}),
        offset,
        limit: 1,
      },
    },
  });
  const plain = request(false, false);
  const nodes = {
    ...plain,
    arguments: {
      ...plain.arguments,
      view: { kind: "inventory", collection: "nodes", limit: 1 },
    },
  };
  const recordIds = () =>
    session.recordsForAnalysis().map(({ evidence_id }) => evidence_id);
  for (const phase of [
    "node admission",
    "plain admission",
    "filtered scan",
    "unordered filter",
    "unfiltered admission",
    "rank",
  ] as const) {
    const unfilteredAdmission =
      phase === "node admission" ||
      phase === "plain admission" ||
      phase === "unfiltered admission";
    const originalRecords = recordIds();
    const controller = new AbortController();
    const reachedCancellation = createDeferred<void>();
    const queueCancellation = () =>
      setImmediate(() => {
        controller.abort();
        reachedCancellation.resolve();
      });
    const originalResolve = evidenceInputResolver.resolveEvidenceInput;
    const originalRank = canonicalOrdering.sortedPrefix;
    const compileGlob = inventoryPathGlob.compileInventoryPathGlob;
    const resolve = vi.spyOn(evidenceInputResolver, "resolveEvidenceInput");
    const rank = vi.spyOn(canonicalOrdering, "sortedPrefix");
    const glob = vi.spyOn(inventoryPathGlob, "compileInventoryPathGlob");
    let visited = 0;
    if (phase === "filtered scan" || phase === "unordered filter") {
      glob.mockImplementationOnce((pattern) => {
        const matches = compileGlob(pattern);
        return (path) => {
          visited += 1;
          if (phase === "unordered filter" && visited === 1)
            queueCancellation();
          return matches(path);
        };
      });
    }
    if (phase === "filtered scan" || unfilteredAdmission) {
      resolve.mockImplementationOnce((...args) => {
        const result = originalResolve(...args);
        if (result.ok && result.value.evidence_id === parent.evidence_id)
          queueCancellation();
        return result;
      });
    } else if (phase === "rank") {
      rank.mockImplementationOnce((...args) => {
        queueCancellation();
        return originalRank(...args);
      });
    }
    const selectPage = vi.spyOn(
      byteBoundedViewRows,
      "selectByteBoundedViewRows",
    );
    const observed = observeToolCall("inspect_analysis_view", { kind: "none" });
    try {
      const outcome = await client
        .callTool(
          phase === "node admission"
            ? nodes
            : request(
                !unfilteredAdmission,
                phase !== "plain admission" && phase !== "unordered filter",
              ),
          { signal: controller.signal },
        )
        .then(
          () => "fulfilled",
          () => "rejected",
        );
      expect(resolve).toHaveBeenCalledTimes(1);
      expect(resolve.mock.results[0]?.value).toMatchObject({
        ok: true,
        value: { evidence_id: parent.evidence_id },
      });
      if (phase === "rank") expect(rank).toHaveBeenCalledTimes(1);
      await reachedCancellation.promise;
      await observed.settled(
        new Promise<never>(() => undefined),
        "cancelled inventory page",
      );
      if (phase === "filtered scan" || phase === "unordered filter") {
        expect.soft(visited).toBeGreaterThan(0);
        expect.soft(visited).toBeLessThan(total);
      }
      expect
        .soft(
          {
            rankings: rank.mock.calls.length,
            synchronousPages: selectPage.mock.calls.length,
            outcome,
            replyCount: observed.replies.length,
            records: recordIds(),
          },
          phase,
        )
        .toEqual({
          rankings: phase === "rank" ? 1 : 0,
          synchronousPages: 0,
          outcome: "rejected",
          replyCount: 0,
          records: originalRecords,
        });
      expect(session.evidenceById(parent.evidence_id)?.evidence_id).toBe(
        parent.evidence_id,
      );
    } finally {
      controller.abort();
      observed.restore();
      selectPage.mockRestore();
      glob.mockRestore();
      rank.mockRestore();
      resolve.mockRestore();
    }
    if (phase === "plain admission") {
      const plainControl = await client.callTool(plain);
      expect(
        parseEvidence(plainControl.structuredContent).normalized_result,
      ).toMatchObject({
        parent_evidence_id: parent.evidence_id,
        items: [firstOccurrence],
        coverage: { examined: 1, total: total + 1, next_offset: 1 },
      });
    }
  }
  await expect(client.ping()).resolves.toEqual({});
  const unorderedControl = await client.callTool(request(true, false));
  const unorderedPage = parseEvidence(unorderedControl.structuredContent);
  expect(unorderedPage.normalized_result).toMatchObject({
    parent_evidence_id: parent.evidence_id,
    items: [{ logical_path: "files/0.txt", declared_size: 6 }],
    coverage: { examined: 1, total, next_offset: 1 },
  });
  const nextUnordered = await client.callTool(request(true, false, 1));
  expect(
    parseEvidence(nextUnordered.structuredContent).normalized_result,
  ).toMatchObject({
    items: [{ logical_path: "files/1.txt", declared_size: 6 }],
    coverage: { examined: 1, total, next_offset: 2 },
  });
  const control = await client.callTool(request());
  const retainedPage = parseEvidence(control.structuredContent);
  expect(retainedPage.normalized_result).toMatchObject({
    parent_evidence_id: parent.evidence_id,
    items: [{ logical_path: largestPath, declared_size: largestSize }],
    coverage: { examined: 1, total, next_offset: 1 },
  });
  expect(session.evidenceById(retainedPage.evidence_id)?.evidence_id).toBe(
    retainedPage.evidence_id,
  );
};

mcpTest(
  "keeps complete ZIP output and reads retained inventory views after the source is removed",
  async ({ mcp, onTestFinished }) => {
    const directory = await createTestTempDirectory("rea-artifact-inline-");
    const archive = join(directory, "many.zip");
    const writer = new ZipWriter(new Uint8ArrayWriter());
    const fileCount = 520;
    const largestPath = `files/${fileCount - 1}.txt`;
    const largestText = "largest occurrence in the archive";
    for (let index = 0; index < fileCount; index += 1)
      await writer.add(
        `files/${String(index)}.txt`,
        new TextReader(
          index === fileCount - 1 ? largestText : `file-${String(index)}`,
        ),
      );
    await writeFile(archive, await writer.close());

    const session = createTestBinarySession(new ArtifactProvider(process.env));
    ownArtifactSession(session, onTestFinished);
    const client = await mcp.connect(
      createServer(
        { kind: "session", session },
        {
          environment: {
            ...process.env,
            ...INLINE_EVIDENCE_MCP_ENVIRONMENT,
            REA_MCP_INPUT_SCHEMA_PROFILE: "compact",
          },
        },
      ),
      { name: "artifact-inline-test", version: "1" },
      schemaValidation,
    );
    const opened = await client.callTool({
      name: "open_binary",
      arguments: { path: archive },
    });
    expect(opened.isError).not.toBe(true);
    const result = await client.callTool({
      name: "inspect_artifact",
      arguments: { detail: "complete" },
    });
    expect(result.isError, JSON.stringify(result.structuredContent)).not.toBe(
      true,
    );
    const parent = parseEvidence(result.structuredContent);
    await assertSummaryDelivery(client, session, parent);
    const parsedInspection = artifactInspectionResultSchema.parse(
      parent.normalized_result,
    );
    const inventoryEvidence = parsedInspection.substeps[0]?.evidence;
    if (inventoryEvidence === undefined)
      throw new Error("Missing inventory Evidence");
    const graph = artifactInventoryResultSchema.parse(
      inventoryEvidence.normalized_result,
    );
    expect(graph).toMatchObject({
      integrity_contradictions: [],
      coverage: { scope: "container-entries", status: "complete" },
    });
    expect(graph.occurrences).toHaveLength(fileCount + 1);
    await unlink(archive);
    const [firstOccurrence] = graph.occurrences;
    if (firstOccurrence === undefined)
      throw new Error("Missing root occurrence");
    await assertCancelledOccurrencePages(client, session, parent, {
      largestPath,
      largestSize: Buffer.byteLength(largestText),
      total: fileCount,
      firstOccurrence,
    });
    const readView = await createInventoryViewReader(client, parent);
    const nodes = await readView({
      kind: "inventory",
      collection: "nodes",
      limit: 1,
    });
    expect(nodes.result).toMatchObject({
      parent_evidence_id: parent.evidence_id,
      items: graph.nodes.slice(0, 1),
      coverage: { examined: 1, total: graph.nodes.length, next_offset: 1 },
    });
    const summary = await readView({ kind: "summary" });
    expect(summary.result).toMatchObject({
      kind: "summary",
      parent_evidence_id: parent.evidence_id,
      artifact: { path: archive, sha256: graph.manifest.root_sha256 },
      summary: {
        manifest: graph.manifest,
        source_complete: true,
        available_counts: { occurrences: fileCount + 1 },
        observed_entry_kind_counts: { file: fileCount + 1 },
        inventory_evidence_ids: [inventoryEvidence.evidence_id],
      },
    });
    expect(summary.evidence.evidence_links).toEqual([parent.evidence_id]);
    await assertOccurrencePages(readView, graph.occurrences);

    const partial = createEvidence(
      { path: archive, sha256: graph.manifest.root_sha256, format: "zip" },
      inventoryEvidence.provider,
      {
        operation: "inventory_artifact",
        parameters: {},
        result: {
          ...graph,
          occurrences: graph.occurrences.slice(0, 1),
        },
      },
    );
    const partialReply = await client.callTool({
      name: "inspect_analysis_view",
      arguments: {
        source: { kind: "inline", evidence: partial },
        view: {
          kind: "inventory",
          collection: "occurrences",
          logical_paths: ["missing.txt"],
        },
      },
    });
    expect(
      parseEvidence(partialReply.structuredContent).normalized_result,
    ).toMatchObject({
      source_complete: false,
      items: [],
      unknowns: expect.arrayContaining([
        expect.stringContaining("Missing matches do not establish absence"),
      ]),
    });

    await assertPortableRoundtrip(client, directory, parent, summary.result);
  },
);

mcpTest(
  "refuses summary delivery without a retained Evidence owner and preserves complete delivery",
  async ({ mcp, onTestFinished }) => {
    const directory = await createTestTempDirectory("rea-inventory-fixed-");
    const archive = join(directory, "fixture.zip");
    const writer = new ZipWriter(new Uint8ArrayWriter());
    await writer.add("main.js", new TextReader("console.log('fixed');\n"));
    await writeFile(archive, await writer.close());
    const session = createTestBinarySession(new ArtifactProvider(process.env));
    ownArtifactSession(session, onTestFinished);
    const opened = await session.open(archive);
    if (!opened.ok) throw opened.error;
    const client = await mcp.connect(
      createServer({ kind: "fixed", analysis: session }),
      { name: "artifact-fixed-test", version: "1" },
      schemaValidation,
    );
    const summary = await client.callTool({
      name: "inspect_artifact",
      arguments: { detail: "summary" },
    });
    expect(parseMcpToolError(summary)).toMatchObject({
      error: {
        code: "capability_unavailable",
        message: expect.stringContaining("does not retain Evidence"),
      },
    });
    const complete = await client.callTool({
      name: "inspect_artifact",
      arguments: {},
    });
    expect(complete.isError).not.toBe(true);
    expect(
      parseEvidence(complete.structuredContent).normalized_result,
    ).toMatchObject({
      substeps: [expect.objectContaining({ operation: "inventory_artifact" })],
    });
  },
);
