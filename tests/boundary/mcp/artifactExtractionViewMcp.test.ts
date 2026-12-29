import { readFile } from "node:fs/promises";
import { receivedEvidence } from "../../fixtures/mcpClientProjection.js";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";

import { writeOrderedZip } from "../../fixtures/artifactEntryOrder.js";
import { connectLocalToolsMcp } from "../../fixtures/localToolsMcp.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { createTestBinarySession } from "../../fixtures/binarySession.js";
import { phaseArrival } from "../../support/lifecycleHarness.js";
import { ownArtifactSession } from "../../support/mcp/artifactSession.js";
import { mcpTest } from "../../support/mcp/mcpFixture.js";
import { callOk } from "../../support/mcp/toolResult.js";
import { observeToolCall } from "../../support/mcpToolCallObserver.js";
import * as evidenceInputResolver from "../../../src/application/EvidenceInputResolver.js";
import { ArtifactProvider } from "../../../src/artifacts/ArtifactProvider.js";
import * as inventoryPathGlob from "../../../src/domain/analysisView/inventoryPathGlob.js";
import { createServer } from "../../../src/server/createServer.js";
import { artifactExtractionResultSchema } from "../../../src/domain/artifactGraph.js";
import { createEvidence, parseEvidence } from "../../../src/domain/evidence.js";
import { parseMcpToolError } from "../../fixtures/mcpToolError.js";

const ENTRIES = [
  "AndroidManifest.xml",
  ...Array.from(
    { length: 400 },
    (_, index) => `res/raw/item${String(index)}.txt`,
  ),
  "lib/arm64-v8a/libapp.so",
  "lib/x86_64/libapp.so",
];

const connect = async () => {
  const root = await createTestTempDirectory("rea-extraction-view-");
  const path = join(root, "app.zip");
  await writeOrderedZip(path, ENTRIES);
  const { call } = await connectLocalToolsMcp(
    {},
    onTestFinished,
    {},
    undefined,
    "budgeted",
  );
  const opened = await call("open_binary", { path });
  expect(opened.isError, JSON.stringify(opened)).not.toBe(true);
  const evidence = async (name: string, args: Record<string, unknown>) => {
    const reply = await call(name, args);
    expect(reply.isError, JSON.stringify(reply.content)).not.toBe(true);
    return { reply, evidence: parseEvidence(receivedEvidence(reply)) };
  };
  return { root, evidence };
};

it("retains a large extraction behind its summary and pages written files", async () => {
  const { root, evidence } = await connect();
  const { reply, evidence: summary } = await evidence("extract_artifact", {
    output_root: join(root, "out"),
  });
  expect(JSON.stringify(reply.content).length).toBeLessThan(32 * 1024);
  expect(summary).toMatchObject({
    operation: "inspect_analysis_view",
    normalized_result: {
      kind: "summary",
      parent_operation: "extract_artifact",
      summary: {
        output_root: join(root, "out"),
        containment_verified: true,
        extraction_manifest: { selected_occurrences: ENTRIES.length },
        counts: {
          artifacts: ENTRIES.length,
          created: ENTRIES.length,
          bytes_written: ENTRIES.length * "evidence\n".length,
          integrity_contradictions: 0,
        },
        cleanup: { residual_paths: { items: [], omitted: 0 } },
      },
    },
  });
  expect(summary.normalized_result).not.toHaveProperty("summary.artifacts");
  expect(
    await readFile(join(root, "out", "lib/x86_64/libapp.so"), "utf8"),
  ).toBe("evidence\n");

  const source = {
    kind: "retained-evidence",
    evidence_id: summary.evidence_links[0],
  };
  const { evidence: libraries } = await evidence("inspect_analysis_view", {
    source,
    view: {
      kind: "artifact-extraction",
      collection: "artifacts",
      path_globs: ["lib/**"],
      fields: ["relative_path", "bytes_written", "limitations"],
    },
  });
  expect(libraries.normalized_result).toMatchObject({
    kind: "artifact-extraction",
    output_root: join(root, "out"),
    coverage: { total: 2, exhausted: true },
    byte_limited: false,
  });
  expect(libraries.normalized_result).toHaveProperty("items", [
    { index: 1, relative_path: "lib/arm64-v8a/libapp.so", bytes_written: 9 },
    { index: 2, relative_path: "lib/x86_64/libapp.so", bytes_written: 9 },
  ]);

  const { evidence: first } = await evidence("inspect_analysis_view", {
    source,
    view: { kind: "artifact-extraction", collection: "artifacts", limit: 2 },
  });
  expect(first.normalized_result).toMatchObject({
    items: [{ relative_path: "AndroidManifest.xml" }, { index: 1 }],
    coverage: { total: ENTRIES.length, next_offset: 2 },
  });

  const { evidence: complete } = await evidence("extract_artifact", {
    output_root: join(root, "complete"),
    detail: "complete",
  });
  expect(complete.operation).toBe("extract_artifact");
  expect(
    artifactExtractionResultSchema.parse(complete.normalized_result).artifacts,
  ).toHaveLength(ENTRIES.length);
  expect(complete.parameters).not.toHaveProperty("detail");

  const rows = artifactExtractionResultSchema.parse(
    complete.normalized_result,
  ).artifacts;
  const x86 = rows.find(
    ({ relative_path }) => relative_path === "lib/x86_64/libapp.so",
  );
  expect(x86?.occurrence_id).toMatch(/^occ_/u);
  expect(
    rows.filter(({ artifact_id }) => artifact_id === x86?.artifact_id),
  ).toHaveLength(ENTRIES.length);
  const { evidence: occurrence } = await evidence("inspect_analysis_view", {
    source,
    view: {
      kind: "artifact-extraction",
      collection: "artifacts",
      occurrence_ids: [x86?.occurrence_id],
      fields: ["relative_path", "occurrence_id"],
    },
  });
  expect(occurrence.normalized_result).toMatchObject({
    coverage: { total: 1, exhausted: true },
  });
  expect(occurrence.normalized_result).toHaveProperty("items", [
    {
      index: 2,
      relative_path: "lib/x86_64/libapp.so",
      occurrence_id: x86?.occurrence_id,
    },
  ]);
});

it("returns a small extraction inline when detail is omitted", async () => {
  const root = await createTestTempDirectory("rea-extraction-inline-");
  const path = join(root, "small.zip");
  await writeOrderedZip(path, ["a.txt", "b.txt"]);
  const { call } = await connectLocalToolsMcp(
    {},
    onTestFinished,
    {},
    undefined,
    "budgeted",
  );
  await call("open_binary", { path });
  const reply = await call("extract_artifact", {
    output_root: join(root, "out"),
  });
  expect(parseEvidence(reply.structuredContent)).toMatchObject({
    operation: "extract_artifact",
    normalized_result: {
      artifacts: [{ relative_path: "a.txt" }, { relative_path: "b.txt" }],
    },
  });
});

mcpTest.for([
  "plain",
  "filtered",
  "residual_paths",
  "integrity_contradictions",
  "summary",
] as const)(
  "stops a retained extraction %s view when MCP cancels the scan",
  async (kind, { mcp, onTestFinished }) => {
    const root = await createTestTempDirectory("rea-extraction-cancel-");
    const archive = join(root, "entries.zip");
    const scansAfterAdmission = kind === "summary" || kind === "filtered";
    const count = scansAfterAdmission ? 520 : 136;
    const paths = Array.from(
      { length: count },
      (_, index) => `res/raw/item${String(index).padStart(4, "0")}.txt`,
    );
    await writeOrderedZip(archive, ["README.txt", ...paths]);
    const session = createTestBinarySession(new ArtifactProvider(process.env));
    ownArtifactSession(session, onTestFinished);
    const client = await mcp.connect(
      createServer({ kind: "session", session }),
      {
        name: "extraction-view-cancellation",
        version: "1",
      },
    );
    await callOk(client, "open_binary", { path: archive });
    const extracted = await callOk(client, "extract_artifact", {
      output_root: join(root, "out"),
      detail: "complete",
    });
    const parent = parseEvidence(extracted.structuredContent);
    expect(parent.operation).toBe("extract_artifact");
    const source = {
      kind: "retained-evidence",
      evidence_id: parent.evidence_id,
    };
    const artifactPage = {
      kind: "artifact-extraction",
      collection: "artifacts",
      fields: ["relative_path"],
      limit: 1,
    };
    const views = {
      plain: artifactPage,
      filtered: { ...artifactPage, path_globs: ["res/raw/**"] },
      residual_paths: {
        kind: "artifact-extraction",
        collection: "residual_paths",
        limit: 1,
      },
      integrity_contradictions: {
        kind: "artifact-extraction",
        collection: "integrity_contradictions",
        limit: 1,
      },
      summary: { kind: "summary" },
    };
    const view = views[kind];
    const request = {
      name: "inspect_analysis_view",
      arguments: { source, view },
    };
    const recordIds = () =>
      session.recordsForAnalysis().map(({ evidence_id }) => evidence_id);
    const phases = scansAfterAdmission
      ? ([
          "source admission",
          kind === "summary" ? "summarizing" : "filtering",
        ] as const)
      : (["source admission"] as const);
    for (const phase of phases) {
      if (phase !== "source admission")
        await callOk(client, request.name, { source, view: artifactPage });
      const originalIds = recordIds();
      const rowValidation = vi.spyOn(
        artifactExtractionResultSchema.shape.artifacts.element,
        "safeParse",
      );
      const controller = new AbortController();
      const queued = phaseArrival();
      const dispatched = phaseArrival();
      const queueCancellation = () => {
        setImmediate(() => {
          controller.abort();
          dispatched.arrive();
        });
        queued.arrive();
      };
      let visits = 0;
      const compile = inventoryPathGlob.compileInventoryPathGlob;
      const glob = vi
        .spyOn(inventoryPathGlob, "compileInventoryPathGlob")
        .mockImplementationOnce((pattern) => {
          const matches = compile(pattern);
          return (path) => {
            visits++;
            if (phase === "filtering" && visits === 1) queueCancellation();
            return matches(path);
          };
        });
      const resolveSource = evidenceInputResolver.resolveEvidenceInput;
      const resolution = vi.spyOn(
        evidenceInputResolver,
        "resolveEvidenceInput",
      );
      if (phase !== "filtering") {
        resolution.mockImplementationOnce((...args) => {
          const result = resolveSource(...args);
          if (result.ok && result.value.evidence_id === parent.evidence_id)
            queueCancellation();
          return result;
        });
      }
      const observed = observeToolCall("inspect_analysis_view", {
        kind: "none",
      });
      try {
        const pending = client
          .callTool(request, { signal: controller.signal })
          .then(
            () => "fulfilled",
            () => "cancelled",
          );
        await queued.reached(pending, "queue extraction view cancellation");
        const waiting = new Promise<never>(() => undefined);
        await dispatched.reached(
          waiting,
          "dispatch extraction view cancellation",
        );
        const outcome = await pending;
        await observed.settled(waiting, "cancelled extraction view");
        if (phase === "source admission") {
          expect.soft(rowValidation.mock.calls.length).toBeGreaterThan(0);
          expect.soft(rowValidation.mock.calls.length).toBeLessThan(count + 1);
          expect.soft(visits).toBe(0);
        } else if (phase === "filtering") {
          expect.soft(rowValidation).not.toHaveBeenCalled();
          expect.soft(visits).toBeGreaterThan(0);
          expect.soft(visits).toBeLessThan(count);
        } else {
          expect.soft(rowValidation).not.toHaveBeenCalled();
          expect.soft(visits).toBe(0);
        }
        expect.soft(outcome, phase).toBe("cancelled");
        expect.soft(observed.replies, phase).toHaveLength(0);
        expect.soft(recordIds(), phase).toEqual(originalIds);
        expect(session.evidenceById(parent.evidence_id)?.evidence_id).toBe(
          parent.evidence_id,
        );
      } finally {
        controller.abort();
        observed.restore();
        glob.mockRestore();
        resolution.mockRestore();
        rowValidation.mockRestore();
      }
    }
    await expect(client.ping()).resolves.toEqual({});
    if (kind === "summary") {
      const reply = await callOk(client, request.name, request.arguments);
      expect(parseEvidence(reply.structuredContent)).toMatchObject({
        evidence_links: [parent.evidence_id],
        normalized_result: {
          kind: "summary",
          parent_evidence_id: parent.evidence_id,
          summary: {
            extraction_manifest: { selected_occurrences: count + 1 },
            counts: {
              artifacts: count + 1,
              created: count + 1,
              bytes_written: (count + 1) * "evidence\n".length,
              integrity_contradictions: 0,
            },
          },
        },
      });
    } else if (kind === "plain" || kind === "filtered") {
      const firstIndex = kind === "filtered" ? 1 : 0;
      const resultPaths =
        kind === "filtered" ? paths : ["README.txt", ...paths];
      for (const offset of [0, 1]) {
        const reply = await callOk(client, request.name, {
          source,
          view: { ...view, offset },
        });
        expect(
          parseEvidence(reply.structuredContent).normalized_result,
        ).toMatchObject({
          parent_evidence_id: parent.evidence_id,
          items: [
            { index: firstIndex + offset, relative_path: resultPaths[offset] },
          ],
          coverage: { total: resultPaths.length, next_offset: offset + 1 },
        });
      }
    } else {
      const reply = await callOk(client, request.name, request.arguments);
      expect(
        parseEvidence(reply.structuredContent).normalized_result,
      ).toMatchObject({
        parent_evidence_id: parent.evidence_id,
        items: [],
        coverage: { total: 0, exhausted: true },
      });
    }
    const extraction = artifactExtractionResultSchema.parse(
      parent.normalized_result,
    );
    const malformedIndex = extraction.artifacts.length - 1;
    const malformed = createEvidence(
      { path: archive, sha256: extraction.manifest.root_sha256, format: "zip" },
      parent.provider,
      {
        operation: "extract_artifact",
        parameters: parent.parameters,
        result: {
          ...extraction,
          artifacts: extraction.artifacts.map((row, index) =>
            index === malformedIndex ? { ...row, created: "invalid" } : row,
          ),
        },
      },
    );
    expect(session.recordEvidence(malformed).ok).toBe(true);
    const rejected = await client.callTool({
      name: request.name,
      arguments: {
        source: {
          kind: "retained-evidence",
          evidence_id: malformed.evidence_id,
        },
        view,
      },
    });
    expect(parseMcpToolError(rejected).error).toMatchObject({
      code: "invalid_request",
      details: {
        issues: [
          {
            path: [
              "source",
              "normalized_result",
              "artifacts",
              malformedIndex,
              "created",
            ],
          },
        ],
      },
    });
  },
);
