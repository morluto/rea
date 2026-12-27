import { copyFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { TextReader, Uint8ArrayWriter, ZipWriter } from "@zip.js/zip.js";
import { expect, it, onTestFinished, vi } from "vitest";
import { z } from "zod";
import { ARTIFACT_COMPARISON_EXAMPLE } from "../../../src/contracts/artifactComparisonExample.js";
import { toolContract } from "../../../src/contracts/toolContracts.js";
import { agentBudgetDeliverySchema } from "../../../src/domain/agentResultBudget.js";
import { MINIMUM_AGENT_RESULT_BUDGET_BYTES } from "../../../src/domain/analysisResourceLimits.js";
import { artifactInventoryResultSchema } from "../../../src/domain/artifactGraph.js";
import { artifactFamilyClusteringResultSchema } from "../../../src/domain/artifactFamilyClustering.js";
import { artifactFamilyClusteringSummaryViewResultSchema } from "../../../src/domain/analysisView/summarySchemas/artifactFamilyClusteringSummarySchema.js";
import {
  createEvidence,
  evidenceSubjectTarget,
  parseEvidence,
  rebindEvidenceToTargetPath,
  type Evidence,
} from "../../../src/domain/evidence.js";
import { evidenceRecordSelectionSchema } from "../../../src/domain/evidenceRecordSummary.js";
import { createApplicationMcpHarness } from "../../fixtures/applicationMcpHarness.js";
import { inventoryEvidence } from "../../fixtures/inspectionInventoryEvidence.js";
import {
  connectLocalToolsMcp,
  lazyLocalToolsMcp,
} from "../../fixtures/localToolsMcp.js";
import { clientProjections } from "../../fixtures/mcpClientProjection.js";
import { parseMcpToolError } from "../../fixtures/mcpToolError.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { phaseArrival, settledCause } from "../../support/lifecycleHarness.js";
import { observeToolCall } from "../../support/mcpToolCallObserver.js";
import {
  evidenceResult,
  structuredEvidence,
} from "../../support/mcp/toolResult.js";

const sharedMcp = lazyLocalToolsMcp();

type Call = Awaited<ReturnType<typeof connectLocalToolsMcp>>["call"];
const writeArchive = async (
  path: string,
  entries: readonly (readonly [string, string])[],
) => {
  const writer = new ZipWriter(new Uint8ArrayWriter());
  for (const [name, content] of entries)
    await writer.add(name, new TextReader(content));
  await writeFile(path, await writer.close());
};
const inspect = async (call: Call, path: string) => {
  const opened = await call("open_binary", { path });
  expect(opened.isError, JSON.stringify(opened)).not.toBe(true);
  return structuredEvidence(
    await call("inspect_artifact", { detail: "complete" }),
  );
};
const retained = (evidence: Evidence) => ({
  kind: "retained-evidence",
  evidence_id: evidence.evidence_id,
});
const retainedRecord = async (call: Call, evidenceId: string) => {
  const reply = await call("get_evidence_bundle", {
    detail: "records",
    filters: { evidence_id: evidenceId },
    limit: 1,
  });
  expect(reply.isError, JSON.stringify(reply)).not.toBe(true);
  const output = toolContract("get_evidence_bundle").outputSchema.parse(
    reply.structuredContent,
  );
  const selection = evidenceRecordSelectionSchema.parse(output.result);
  expect(selection.matching_records).toBe(1);
  expect(selection.records).toHaveLength(1);
  expect(selection.next_offset).toBeNull();
  expect(selection.missing_evidence_links).toEqual([]);
  const record = selection.records[0]!;
  expect(record.evidence_id).toBe(evidenceId);
  return record;
};
const assertRetainedClosure = async (call: Call, root: Evidence) => {
  const pending = [root.evidence_id];
  const visited = new Set<string>();
  for (const id of pending) {
    if (visited.has(id)) continue;
    visited.add(id);
    const record = await retainedRecord(call, id);
    pending.push(...record.evidence_links);
  }
  expect(visited.size).toBeGreaterThan(1);
};

it.each([
  ["retained member selection", 1, 0],
  ["a short source collection", 3, 0],
  ["a long source collection", 3, 320],
] as const)(
  "stops artifact clustering when the MCP caller cancels during %s",
  async (_phase, cancelAtLookup, provenanceCount) => {
    const { client, session } = await createApplicationMcpHarness();
    const { left, right } = ARTIFACT_COMPARISON_EXAMPLE;
    const target = evidenceSubjectTarget(left.subject);
    if (target === undefined) throw new Error("Expected an inventory target");
    const provenance = Array.from({ length: provenanceCount }, (_, index) =>
      createEvidence(target, left.provider, {
        operation: "fixture_observation",
        parameters: { index },
        result: { index },
      }),
    );
    const provenanceIds = provenance.map(({ evidence_id }) => evidence_id);
    const linkedInventory = createEvidence(target, left.provider, {
      operation: left.operation,
      parameters: left.parameters,
      result: left.normalized_result,
      confidence: left.confidence,
      authority: left.authority,
      evidenceLinks: [right.evidence_id, ...provenanceIds],
    });
    for (const source of [linkedInventory, right, ...provenance])
      expect(session.recordEvidence(source)).toEqual({
        ok: true,
        value: "added",
      });
    const request = {
      name: "cluster_artifacts",
      arguments: {
        members: [
          { label: "left", evidence: retained(linkedInventory) },
          { label: "right", evidence: retained(right) },
        ],
      },
    };
    const controller = new AbortController();
    const reason = new Error("stop resolving the inventories");
    const originalLookup = session.evidenceForAnalysis.bind(session);
    const lookups = vi.spyOn(session, "evidenceForAnalysis");
    const expectedLookups = [
      linkedInventory.evidence_id,
      right.evidence_id,
      right.evidence_id,
      ...provenanceIds,
    ];
    let lookupCount = 0;
    lookups.mockImplementation((id) => {
      const inventory = originalLookup(id);
      lookupCount += 1;
      if (lookupCount === cancelAtLookup)
        setImmediate(() => controller.abort(reason));
      return inventory;
    });
    const clustered = vi.spyOn(
      await import("../../../src/domain/artifactFamilyClustering.js"),
      "clusterArtifactFamilySteps",
    );
    const observed = observeToolCall(request.name, { kind: "none" });
    onTestFinished(() => {
      lookups.mockRestore();
      clustered.mockRestore();
      observed.restore();
    });

    await expect(
      client.callTool(request, { signal: controller.signal }),
    ).rejects.toMatchObject({
      code: "REQUEST_TIMEOUT",
      message: expect.stringContaining(reason.message),
    });
    const serverSide = new Promise<never>(() => undefined);
    await observed.cancelled(serverSide, request.name);
    await observed.settled(serverSide, request.name);
    const visited = lookups.mock.calls.flat();
    expect(visited.length).toBeGreaterThanOrEqual(cancelAtLookup);
    expect(visited).toEqual(expectedLookups.slice(0, visited.length));
    if (provenanceCount > 0)
      expect(visited.length).toBeLessThan(expectedLookups.length);
    else expect(visited).toHaveLength(cancelAtLookup);
    expect({
      clusterings: clustered.mock.calls.length,
      retained: session.evidenceInspectionRecords(request.name).records.length,
      replies: observed.replies.length,
    }).toEqual({
      clusterings: 0,
      retained: 0,
      replies: 0,
    });

    await expect(client.ping()).resolves.toEqual({});
    lookups.mockClear();
    const retried = structuredEvidence(await client.callTool(request));
    expect(retried.evidence_links).toEqual([
      linkedInventory.evidence_id,
      right.evidence_id,
    ]);
    const result = artifactFamilyClusteringResultSchema.parse(
      retried.normalized_result,
    );
    expect(result.summary.members_examined).toBe(2);
    expect(lookups.mock.calls.flat()).toEqual(expectedLookups);
    expect(clustered).toHaveBeenCalledTimes(1);
    expect(
      session
        .evidenceInspectionRecords(request.name)
        .records.map(({ evidence_id }) => evidence_id),
    ).toEqual([retried.evidence_id]);
  },
);

it("stops building the member index when the MCP caller cancels", async () => {
  const root = await createTestTempDirectory("rea-cluster-cancel-index-");
  const first = join(root, "first.zip");
  const second = join(root, "second.zip");
  const count = 320;
  const entries = Array.from(
    { length: count },
    (_, index) => [`entry-${index}.txt`, `content-${index}`] as const,
  );
  await writeArchive(first, entries);
  await writeArchive(second, [...entries].reverse());
  const { call } = await sharedMcp();
  const sources = [
    inventoryEvidence(await inspect(call, first)),
    inventoryEvidence(await inspect(call, second)),
  ] as const;
  const { client, session } = await createApplicationMcpHarness();
  for (const source of sources)
    expect(session.recordEvidence(source)).toEqual({
      ok: true,
      value: "added",
    });
  const keys = new Set(
    artifactInventoryResultSchema
      .parse(sources[0].normalized_result)
      .nodes.map(({ artifact_id }) => artifact_id),
  );
  expect(keys.size).toBe(count + 1);
  const request = {
    name: "cluster_artifacts",
    arguments: {
      members: sources.map((source, index) => ({
        label: String(index),
        evidence: retained(source),
      })),
      detail: "complete",
    },
  };
  const controller = new AbortController();
  const reason = new Error("cancel artifact member indexing");
  const queued = phaseArrival();
  const observed = observeToolCall(request.name, { kind: "none" });
  const set = Map.prototype.set;
  let inserted = 0;
  const indexed = vi.spyOn(Map.prototype, "set").mockImplementation(function (
    this: Map<unknown, unknown>,
    key: unknown,
    value: unknown,
  ) {
    if (
      typeof key === "string" &&
      keys.has(key) &&
      typeof value === "object" &&
      value !== null &&
      "observations" in value &&
      Array.isArray(value.observations) &&
      ++inserted === 1
    ) {
      setImmediate(() => controller.abort(reason));
      queued.arrive();
    }
    return set.call(this, key, value);
  });
  onTestFinished(() => {
    controller.abort();
    indexed.mockRestore();
    observed.restore();
  });

  const pending = settledCause(
    client.callTool(request, { signal: controller.signal }),
  );
  await queued.reached(pending, reason.message);
  expect(await pending).toMatchObject({
    code: "REQUEST_TIMEOUT",
    message: expect.stringContaining(reason.message),
  });
  await observed.settled(new Promise<never>(() => undefined), request.name);
  indexed.mockRestore();
  expect.soft(inserted).toBeLessThan(keys.size);
  expect(observed.replies).toEqual([]);
  expect(session.evidenceInspectionRecords(request.name).records).toHaveLength(
    0,
  );
  for (const source of sources)
    expect(session.evidenceForAnalysis(source.evidence_id)).toEqual(source);

  await expect(client.ping()).resolves.toEqual({});
  const retry = evidenceResult(
    await client.callTool(request),
    artifactFamilyClusteringResultSchema,
  );
  expect(retry.summary.shared_member_groups).toBe(count);
  const shared = retry.shared_members.map(({ artifact_id }) => artifact_id);
  expect(shared).toEqual([...shared].sort());
});

it("clusters retained, aliased summary and inline sources after their files are removed", async () => {
  const root = await createTestTempDirectory("rea-cluster-sources-");
  const paths = ["alpha.zip", "beta.zip", "gamma.zip"].map((name) =>
    join(root, name),
  );
  await writeArchive(paths[0]!, [
    ["common.txt", "shared"],
    ["alpha.txt", "alpha"],
  ]);
  await writeArchive(paths[1]!, [
    ["common.txt", "shared"],
    ["beta.txt", "beta"],
  ]);
  await copyFile(paths[0]!, paths[2]!);
  const { call } = await sharedMcp();
  const sources: Evidence[] = [];
  for (const path of paths) sources.push(await inspect(call, path));
  const [alpha, beta, gamma] = sources as [Evidence, Evidence, Evidence];
  const betaInventory = inventoryEvidence(beta);
  const target = evidenceSubjectTarget(betaInventory.subject);
  if (target === undefined) throw new Error("Inventory fixture omitted target");
  const alias = rebindEvidenceToTargetPath(betaInventory, {
    ...target,
    path: join(root, "alias.zip"),
  });
  const summary = structuredEvidence(
    await call("inspect_analysis_view", {
      source: { kind: "inline", evidence: alias },
      view: { kind: "summary" },
    }),
  );
  await Promise.all(paths.map((path) => rm(path)));
  const mixed = structuredEvidence(
    await call("cluster_artifacts", {
      members: [
        { label: "alpha", evidence: retained(alpha) },
        { label: "beta", evidence: summary },
        { label: "gamma", evidence: gamma },
      ],
    }),
  );
  const result = artifactFamilyClusteringResultSchema.parse(
    mixed.normalized_result,
  );
  const baseline = evidenceResult(
    await call("cluster_artifacts", {
      members: [
        { label: "alpha", evidence: retained(alpha) },
        { label: "beta", evidence: retained(betaInventory) },
        { label: "gamma", evidence: retained(gamma) },
      ],
    }),
    artifactFamilyClusteringResultSchema,
  );
  expect(result).toEqual(baseline);
  expect(result.summary.members_examined).toBe(3);
  expect(result.families).toHaveLength(1);
  expect(result.families[0]!.members.map((member) => member.label)).toEqual([
    "alpha",
    "gamma",
  ]);
  expect(result.shared_members.some((row) => row.member_count === 3)).toBe(
    true,
  );
  expect(mixed.parameters.members).toEqual([
    { label: "alpha", evidence_id: alpha.evidence_id },
    { label: "beta", evidence_id: betaInventory.evidence_id },
    { label: "gamma", evidence_id: gamma.evidence_id },
  ]);
  const inline = evidenceResult(
    await call("cluster_artifacts", {
      members: [
        { label: "alpha", evidence: alpha },
        { label: "gamma", evidence: gamma },
      ],
    }),
    artifactFamilyClusteringResultSchema,
  );
  expect(inline.families[0]!.members.map((member) => member.label)).toEqual([
    "alpha",
    "gamma",
  ]);
  await assertRetainedClosure(call, mixed);
});

it("attributes a missing summary parent and an invalid source to their selected member", async () => {
  const { call } = await sharedMcp();
  const left = ARTIFACT_COMPARISON_EXAMPLE.left;
  const summary = structuredEvidence(
    await call("inspect_analysis_view", {
      source: { kind: "inline", evidence: left },
      view: { kind: "summary" },
    }),
  );
  const fresh = await connectLocalToolsMcp();
  expect(
    parseMcpToolError(
      await fresh.call("cluster_artifacts", {
        members: [
          { label: "other", evidence: ARTIFACT_COMPARISON_EXAMPLE.right },
          { label: "missing", evidence: summary },
        ],
      }),
    ),
  ).toMatchObject({
    error: {
      details: {
        evidence_id: left.evidence_id,
        reason: "missing",
        diagnostics: { input_path: ["members", 1, "evidence"] },
      },
    },
  });
  const invalid = createEvidence(
    evidenceSubjectTarget(left.subject)!,
    left.provider,
    {
      operation: "disassemble_function",
      parameters: {},
      result: {},
      confidence: "observed",
      authority: "shipped-artifact",
    },
  );
  expect(
    parseMcpToolError(
      await fresh.call("cluster_artifacts", {
        members: [
          { label: "invalid", evidence: invalid },
          { label: "valid", evidence: left },
        ],
      }),
    ),
  ).toMatchObject({
    error: {
      code: "invalid_request",
      details: { diagnostics: { input_path: ["members", 0, "evidence"] } },
    },
  });
});

it("retains the complete member index when automatic delivery selects a summary", async () => {
  const root = await createTestTempDirectory("rea-cluster-budget-");
  const first = join(root, "first.zip");
  const second = join(root, "second.zip");
  await writeArchive(
    first,
    Array.from(
      { length: 40 },
      (_, index) => [`entry-${index}.txt`, `content-${index}`] as const,
    ),
  );
  await copyFile(first, second);
  const budget = MINIMUM_AGENT_RESULT_BUDGET_BYTES * 2;
  const { call } = await connectLocalToolsMcp(
    { REA_AGENT_RESULT_BUDGET_BYTES: String(budget) },
    undefined,
    {},
    undefined,
    "budgeted",
  );
  const sources = [await inspect(call, first), await inspect(call, second)];
  const members = sources.map((evidence, index) => ({
    label: String(index),
    evidence: retained(evidence),
  }));
  const reply = await call("cluster_artifacts", { members });
  expect(reply.isError, JSON.stringify(reply)).not.toBe(true);
  const delivered = z
    .object({ summary: z.unknown(), delivery: agentBudgetDeliverySchema })
    .parse(clientProjections(reply));
  expect(delivered.delivery).toMatchObject({
    kind: "agent-budget-summary",
    retained: "session",
    budget_bytes: budget,
  });
  const summary = artifactFamilyClusteringSummaryViewResultSchema.parse(
    parseEvidence(delivered.summary).normalized_result,
  );
  const complete = await retainedRecord(call, delivered.delivery.evidence_id);
  const report = artifactFamilyClusteringResultSchema.parse(
    complete.normalized_result,
  );
  expect(report.shared_members).toHaveLength(41);
  expect(summary.summary.counts).toEqual(report.summary);
  expect(summary.summary.source_coverage).toEqual(report.coverage);
  expect(
    structuredEvidence(
      await call("cluster_artifacts", { members, detail: "complete" }),
    ),
  ).toEqual(complete);
  await assertRetainedClosure(call, complete);
});

it("reports each per-call processing limit and succeeds when the caller raises it", async () => {
  const { call } = await sharedMcp();
  const members = ["a", "b", "c"].map((label) => ({
    label,
    evidence: ARTIFACT_COMPARISON_EXAMPLE.left,
  }));
  for (const [parameter, value] of [
    ["max_members", 2],
    ["max_index_nodes", 2],
    ["max_working_bytes", 1],
  ] as const) {
    const failure = parseMcpToolError(
      await call("cluster_artifacts", { members, [parameter]: value }),
    );
    expect(failure.error.code).toBe("resource_constraint");
    expect(JSON.stringify(failure.error)).toContain(parameter);
  }
  const report = evidenceResult(
    await call("cluster_artifacts", {
      members,
      max_members: 3,
      max_index_nodes: 3,
      max_working_bytes: 1024 * 1024,
    }),
    artifactFamilyClusteringResultSchema,
  );
  expect(report.summary.members_examined).toBe(3);
  expect(report.families[0]!.members).toHaveLength(3);
});

it("summarizes zero families without hiding unplaced inventory observations", async () => {
  const { call } = await sharedMcp();
  const source = ARTIFACT_COMPARISON_EXAMPLE.right;
  const graph = artifactInventoryResultSchema.parse(source.normalized_result);
  const partial = createEvidence(
    evidenceSubjectTarget(source.subject)!,
    source.provider,
    {
      operation: "inventory_artifact",
      parameters: {},
      result: { ...graph, coverage: { ...graph.coverage, status: "unknown" } },
      confidence: "observed",
      authority: "shipped-artifact",
    },
  );
  const summaryEvidence = structuredEvidence(
    await call("cluster_artifacts", {
      members: [
        { label: "complete", evidence: ARTIFACT_COMPARISON_EXAMPLE.left },
        { label: "partial", evidence: partial },
      ],
      detail: "summary",
    }),
  );
  const summary = artifactFamilyClusteringSummaryViewResultSchema.parse(
    summaryEvidence.normalized_result,
  );
  expect(summary.summary.counts.families).toBe(0);
  expect(summary.summary.counts.families_returned).toBe(0);
  expect(summary.summary.counts.unique_members).toBeNull();
  expect(summary.summary.source_coverage.members_with_unknown_inventory).toBe(
    1,
  );
  const parent = await retainedRecord(call, summary.parent_evidence_id);
  const complete = artifactFamilyClusteringResultSchema.parse(
    parent.normalized_result,
  );
  expect(complete.families).toEqual([]);
  expect(
    complete.unplaced_members.map((member) => [member.label, member.reason]),
  ).toEqual([["partial", "incomplete-inventory"]]);
});

it("keeps the selected member path on malformed graph failures", async () => {
  const { call } = await sharedMcp();
  const source = ARTIFACT_COMPARISON_EXAMPLE.left;
  const graph = artifactInventoryResultSchema.parse(source.normalized_result);
  const bad = createEvidence(
    evidenceSubjectTarget(source.subject)!,
    source.provider,
    {
      operation: "inventory_artifact",
      parameters: {},
      result: {
        ...graph,
        nodes: graph.nodes.map((node) => ({ ...node, sha256: "f".repeat(64) })),
      },
      confidence: "observed",
      authority: "shipped-artifact",
    },
  );
  expect(
    parseMcpToolError(
      await call("cluster_artifacts", {
        members: [
          { label: "valid", evidence: source },
          { label: "invalid", evidence: bad },
        ],
      }),
    ),
  ).toMatchObject({
    error: {
      code: "evidence_integrity_mismatch",
      details: {
        diagnostics: { input_path: ["members", 1, "evidence"] },
      },
    },
  });
});
