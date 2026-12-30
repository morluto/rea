import { readFile } from "node:fs/promises";
import { receivedEvidence } from "../../fixtures/mcpClientProjection.js";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";

import { artifactExtractionEvidence } from "../../fixtures/artifactExtraction.js";
import { closedAfterTest } from "../../support/closedAfterTest.js";
import {
  cancelledViewScan,
  watchRows,
  watchSafeParse,
} from "../../support/mcp/cancelledViewScan.js";
import { isRecord } from "../../../src/kernel/isRecord.js";
import { writeOrderedZip } from "../../fixtures/artifactEntryOrder.js";
import { connectLocalToolsMcp } from "../../fixtures/localToolsMcp.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { createTestBinarySession } from "../../fixtures/binarySession.js";
import { mcpTest } from "../../support/mcp/mcpFixture.js";
import * as inventoryPathGlob from "../../../src/domain/analysisView/inventoryPathGlob.js";
import { createServer } from "../../../src/server/createServer.js";
import { artifactExtractionResultSchema } from "../../../src/domain/artifactGraph.js";
import { parseEvidence } from "../../../src/domain/evidence.js";

const ENTRIES = [
  "AndroidManifest.xml",
  ...Array.from(
    { length: 120 },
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

mcpTest(
  "stops admitting, filtering and summarizing a retained extraction when MCP cancels",
  async ({ mcp }) => {
    const paths = Array.from(
      { length: 1_100 },
      (_, index) =>
        `${index === 0 ? "docs" : "res"}/item${String(index).padStart(4, "0")}.txt`,
    );
    const session = closedAfterTest(
      createTestBinarySession(() => {
        throw new Error("Extraction views must not start a deep provider");
      }),
    );
    const client = await mcp.connect(
      createServer({ kind: "session", session }),
    );
    const parent = artifactExtractionEvidence(paths);
    expect(session.recordEvidence(parent).ok).toBe(true);
    const page = {
      kind: "artifact-extraction",
      collection: "artifacts",
      fields: ["relative_path"],
      limit: 1,
    };
    const scan = (
      options: Pick<Parameters<typeof cancelledViewScan>[0], "watch" | "view">,
    ) =>
      cancelledViewScan({
        client,
        session,
        parent,
        total: paths.length,
        ...options,
      });
    const pathOf = (row: unknown) =>
      isRecord(row) ? row.relative_path : undefined;

    const admitted = await scan({
      view: page,
      watch: (visit) => [
        watchSafeParse(
          artifactExtractionResultSchema.shape.artifacts.element,
          pathOf,
          visit,
        ),
      ],
    });
    expect(admitted.normalized_result).toMatchObject({
      items: [{ index: 0, relative_path: paths[0] }],
      coverage: { total: paths.length, next_offset: 1 },
    });

    const compile = inventoryPathGlob.compileInventoryPathGlob;
    const filtered = await scan({
      view: { ...page, path_globs: ["res/**"], offset: 1 },
      watch: (visit) => {
        const glob = vi
          .spyOn(inventoryPathGlob, "compileInventoryPathGlob")
          .mockImplementation((pattern) => {
            const matches = compile(pattern);
            return (path) => {
              visit(path);
              return matches(path);
            };
          });
        return [() => glob.mockRestore()];
      },
    });
    expect(filtered.normalized_result).toMatchObject({
      items: [{ index: 2, relative_path: paths[2] }],
      coverage: { total: paths.length - 1, next_offset: 2 },
    });

    const { artifacts } = artifactExtractionResultSchema.parse(
      parent.normalized_result,
    );
    const summarized = await scan({
      watch: (visit) => [watchRows(artifacts, "entries", pathOf, visit)],
    });
    expect(summarized.normalized_result).toMatchObject({
      summary: {
        extraction_manifest: { selected_occurrences: paths.length },
        counts: {
          artifacts: paths.length,
          created: paths.length,
          bytes_written: paths.length * 9,
          integrity_contradictions: 0,
        },
        cleanup: {
          residual_paths: { items: ["left/a.txt", "left/b.txt"], omitted: 0 },
        },
      },
    });
  },
);
