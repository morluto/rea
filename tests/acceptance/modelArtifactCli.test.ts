import { fileIdentity } from "../fixtures/evidenceSubject.js";
import { unknownTarget } from "../../src/domain/targetIdentity.js";
import { createHash } from "node:crypto";
import { readFile, writeFile, unlink } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, expect, it, vi } from "vitest";
import { INSPECT_MODEL_ARTIFACT_CONTRACT } from "../../src/contracts/model/modelToolContracts.js";
import {
  modelArtifactPartialSchema,
  modelArtifactSchema,
  type ModelArtifact,
} from "../../src/domain/model/modelArtifact.js";
import { AnalysisCancelledError } from "../../src/domain/analysisErrorCore.js";
import * as jsonPointer from "../../src/domain/jsonPointer.js";
import { analysisViewResultSchema } from "../../src/domain/analysisView/analysisViewResult.js";
import { modelArtifactSummaryViewResultSchema } from "../../src/domain/analysisView/summarySchemas/modelArtifactSummarySchemas.js";
import { createEvidence, parseEvidence } from "../../src/domain/evidence.js";
import { ToolResultDelivery } from "../../src/server/ToolResultDelivery.js";
import { ModelHeaderReader } from "../../src/model/ModelHeaderReader.js";
import { evidenceResult } from "../support/mcp/toolResult.js";
import { readEvidenceBundle } from "../../src/application/EvidenceBundleFiles.js";
import { connectLocalToolsMcp } from "../fixtures/localToolsMcp.js";
import { parseMcpToolError } from "../fixtures/mcpToolError.js";
import { ggufFixture, safetensorsFixture } from "../fixtures/model/model.js";
import { createTestTempDirectory } from "../fixtures/temporaryDirectory.js";
import {
  SAMPLE_TENSORS,
  stateDictPickle,
  storedZip,
} from "../fixtures/model/pytorch.js";
import { cliTest, createSharedMcpSession } from "../support/cli/cliFixture.js";
import { settledCause } from "../support/lifecycleHarness.js";
import { fileInspectionTest } from "../support/mcp/fileInspection.js";
import { observeToolCall } from "../support/mcpToolCallObserver.js";

const MALFORMED_MODEL = {
  code: "unsupported_target",
  category: "unsupported_target",
  details: {
    operation: "inspect_model_artifact",
    failure_kind: expect.stringMatching(/^(?:malformed|truncated)$/u),
  },
} as const;

const modelMcp = createSharedMcpSession(async (registerCleanup) => {
  const { call } = await connectLocalToolsMcp({}, registerCleanup);
  return call;
});
afterAll(() => modelMcp.close());

const completeModelArguments = (
  path: string,
  ...options: [] | [flag: "--hash" | "--max-report-bytes", value: string]
) => [
  "inspect-model-artifact",
  path,
  "--detail",
  "complete",
  ...options,
  "--json",
];

cliTest(
  "reads a shard index and pages retained mappings without shard files",
  async ({ cli }) => {
    const path = join(
      await createTestTempDirectory("rea-index-"),
      "model.safetensors.index.json",
    );
    const bytes = Buffer.from(
      JSON.stringify({
        metadata: { total_parameters: 8, total_size: 32 },
        weight_map: {
          "a.weight": "one.safetensors",
          "a.bias": "one.safetensors",
          "b.weight": "two.safetensors",
        },
      }),
    );
    await writeFile(path, bytes);
    const result = await cli.run({
      arguments: completeModelArguments(path, "--hash", "full"),
    });
    expect(result.exitCode, result.stderr).toBe(0);
    const report = modelArtifactSchema.parse(
      INSPECT_MODEL_ARTIFACT_CONTRACT.outputSchema.parse(result.json)
        .normalized_result,
    );
    const facts = {
      tensor_count: 3,
      shard_count: 2,
      declared_total_size: "32",
      declared_total_parameters: "8",
    };
    expect(report).toMatchObject({
      format: "safetensors-index",
      shard_index: facts,
      artifact: {
        sha256: createHash("sha256").update(bytes).digest("hex"),
        header_length: bytes.length,
      },
      totals: { parameter_count: null, tensor_bytes: null, by_type: [] },
      tensors: [],
      coverage: { storage_sizes: "partial", tensor_ranges: "partial" },
    });
    expect(report.metadata.slice(3)).toMatchObject([
      { key: "shard_counts.one.safetensors", value: 2, json_pointer: null },
      { key: "shard_counts.two.safetensors", value: 1, json_pointer: null },
    ]);
    const call = await modelMcp.session.call();
    const summary = evidenceResult(
      await call("inspect_model_artifact", { path }),
      modelArtifactSummaryViewResultSchema,
    );
    expect(summary.summary.shard_index).toEqual(facts);
    expect((await readFile(path)).equals(bytes)).toBe(true);
    await unlink(path);
    const page = parseModelView(
      await call("inspect_analysis_view", {
        source: {
          kind: "retained-evidence",
          evidence_id: summary.parent_evidence_id,
        },
        view: {
          kind: "model-artifact",
          collection: "metadata",
          keys: ["weight_map.a.bias"],
          fields: ["key", "value"],
        },
      }),
      "Incorrect model view",
    );
    expect(page.items).toMatchObject([
      { key: "weight_map.a.bias", value: "one.safetensors" },
    ]);
  },
);

fileInspectionTest(
  "stops reading safetensors index mappings when the MCP request is cancelled",
  async ({ client }) => {
    const path = join(
      await createTestTempDirectory("rea-index-cancellation-"),
      "model.safetensors.index.json",
    );
    const prefix = "fixture_tensor_";
    const names = Array.from(
      { length: 768 },
      (_, index) => `${prefix}${index}`,
    );
    const weightMap = Object.fromEntries(
      names.map((name, index) => [name, `shard-${index % 3}.safetensors`]),
    );
    await writeFile(path, JSON.stringify({ weight_map: weightMap }));
    const request = {
      name: "inspect_model_artifact",
      arguments: { path, detail: "complete" },
    };
    const controller = new AbortController();
    const reason = new Error("stop while projecting shard mappings");
    const serverSide = new Promise<never>(() => undefined);
    const { escapeJsonPointerToken } = jsonPointer;
    let visited = 0;
    const projectPointer = vi
      .spyOn(jsonPointer, "escapeJsonPointerToken")
      .mockImplementation((token) => {
        if (token.startsWith(prefix) && ++visited === 1)
          queueMicrotask(() => controller.abort(reason));
        return escapeJsonPointerToken(token);
      });
    const delivery = vi.spyOn(
      ToolResultDelivery.prototype,
      "toPartialErrorToolResult",
    );
    const observed = observeToolCall(request.name, { kind: "none" });
    try {
      const cancelled = settledCause(
        client.callTool(request, { signal: controller.signal }),
      );
      await observed.cancelled(serverSide, request.name);
      expect(await cancelled).toMatchObject({
        code: "REQUEST_TIMEOUT",
        message: expect.stringContaining(reason.message),
      });
      await observed.settled(serverSide, request.name);
      expect(observed.replies).toEqual([]);
      expect(visited).toBeGreaterThan(0);
      expect(visited).toBeLessThan(names.length);
      const failure = delivery.mock.calls[0]?.[0];
      expect(failure).toBeInstanceOf(AnalysisCancelledError);
      const partial = modelArtifactPartialSchema.parse(
        parseEvidence(failure?.partialObservation).normalized_result,
      );
      expect(partial).toMatchObject({
        format: "safetensors-index",
        artifact: { path, file_identity: "unverified" },
        coverage: { metadata: "partial" },
      });
      expect(partial.metadata.map(({ key, value }) => [key, value])).toEqual(
        names
          .slice(0, visited)
          .map((name) => [`weight_map.${name}`, weightMap[name]]),
      );

      const retried = await client.callTool(request);
      const report = evidenceResult(retried, modelArtifactSchema);
      expect(report.shard_index).toMatchObject({
        tensor_count: names.length,
        shard_count: 3,
      });
    } finally {
      controller.abort();
      observed.restore();
      delivery.mockRestore();
      projectPointer.mockRestore();
    }
  },
);

fileInspectionTest(
  "stops projecting safetensors declarations when the MCP request is cancelled",
  async ({ client }) => {
    const path = join(
      await createTestTempDirectory("rea-header-cancellation-"),
      "model.safetensors",
    );
    const names = Array.from(
      { length: 768 },
      (_, index) => `fixture_tensor_${String(index).padStart(3, "0")}`,
    );
    const offsets = (index: number) => names.length - 1 - index;
    const { bytes, dataOffset } = safetensorsFixture(
      JSON.stringify({
        __metadata__: { fixture: "declaration projection" },
        ...Object.fromEntries(
          names.map((name, index) => [
            name,
            {
              dtype: "U8",
              shape: [1],
              data_offsets: [offsets(index), offsets(index) + 1],
            },
          ]),
        ),
      }),
      Buffer.alloc(names.length),
    );
    await writeFile(path, bytes);
    const request = {
      name: "inspect_model_artifact",
      arguments: { path, detail: "complete" },
    };
    const controller = new AbortController();
    const reason = new Error("stop while projecting tensor declarations");
    const serverSide = new Promise<never>(() => undefined);
    const { requireFileExtent } = ModelHeaderReader.prototype;
    let visited = 0;
    const checkExtent = vi
      .spyOn(ModelHeaderReader.prototype, "requireFileExtent")
      .mockImplementation(function (
        this: ModelHeaderReader,
        offset,
        length,
        site,
      ) {
        requireFileExtent.call(this, offset, length, site);
        if (
          site?.field.startsWith("tensors.fixture_tensor_") &&
          ++visited === 1
        )
          queueMicrotask(() => controller.abort(reason));
      });
    const delivery = vi.spyOn(
      ToolResultDelivery.prototype,
      "toPartialErrorToolResult",
    );
    const observed = observeToolCall(request.name, { kind: "none" });
    try {
      const cancelled = settledCause(
        client.callTool(request, { signal: controller.signal }),
      );
      await observed.cancelled(serverSide, request.name);
      expect(await cancelled).toMatchObject({
        code: "REQUEST_TIMEOUT",
        message: expect.stringContaining(reason.message),
      });
      await observed.settled(serverSide, request.name);
      expect(observed.replies).toEqual([]);
      expect(visited).toBeGreaterThan(0);
      expect(visited).toBeLessThan(names.length);
      const failure = delivery.mock.calls[0]?.[0];
      expect(failure).toBeInstanceOf(AnalysisCancelledError);
      const partial = modelArtifactPartialSchema.parse(
        parseEvidence(failure?.partialObservation).normalized_result,
      );
      expect(partial).toMatchObject({
        format: "safetensors",
        artifact: {
          path,
          file_identity: "unverified",
          sha256: null,
          header_sha256: null,
        },
        coverage: {
          header: "partial",
          metadata: "complete",
          tensors: "partial",
        },
        declared_tensor_count: names.length,
        metadata: [{ key: "fixture", value: "declaration projection" }],
        tensors: [],
      });
      const facts = names.map((name, index) => ({
        name,
        file_offset: dataOffset + offsets(index),
      }));
      expect(
        partial.tensor_declarations.map(
          ({ name, file_offset, storage_validation }) => ({
            name,
            file_offset,
            storage_validation,
          }),
        ),
      ).toEqual(
        facts.slice(0, visited).map((row) => ({
          ...row,
          storage_validation: "not-established",
        })),
      );

      const report = evidenceResult(
        await client.callTool(request),
        modelArtifactSchema,
      );
      expect(
        report.tensors.map(({ name, file_offset, storage_validation }) => ({
          name,
          file_offset,
          storage_validation,
        })),
      ).toEqual(
        facts.map((row) => ({ ...row, storage_validation: "consistent" })),
      );
    } finally {
      controller.abort();
      observed.restore();
      delivery.mockRestore();
      checkExtent.mockRestore();
    }
  },
);

const parseModelView = (
  response: {
    readonly isError?: boolean | undefined;
    readonly structuredContent?: unknown;
  },
  failureMessage: string,
) => {
  expect(response.isError, JSON.stringify(response)).not.toBe(true);
  const view = analysisViewResultSchema.parse(
    parseEvidence(response.structuredContent).normalized_result,
  );
  if (view.kind !== "model-artifact") throw new Error(failureMessage);
  return view;
};

cliTest(
  "names max_report_bytes when declarations exceed it and accepts a larger value",
  async ({ cli }) => {
    const path = join(
      await createTestTempDirectory("rea-index-budget-"),
      "model.safetensors.index.json",
    );
    await writeFile(path, '{"weight_map":{"a.weight":"one.safetensors"}}');
    const expected = {
      code: "resource_constraint",
      details: {
        limit: {
          control_kind: "parameter",
          parameter: "max_report_bytes",
          effective_value: 64,
        },
      },
    };
    const refused = await cli.run({
      arguments: completeModelArguments(path, "--max-report-bytes", "64"),
    });
    expect(refused.exitCode, refused.stderr).toBe(1);
    expect(refused.json).toMatchObject(expected);
    const call = await modelMcp.session.call();
    expect(
      parseMcpToolError(
        await call("inspect_model_artifact", {
          path,
          max_report_bytes: 64,
        }),
      ).error,
    ).toMatchObject(expected);
    const admitted = await cli.run({
      arguments: completeModelArguments(path, "--max-report-bytes", "65536"),
    });
    expect(admitted.exitCode, admitted.stderr).toBe(0);
    expect(admitted.json).toMatchObject({
      parameters: { max_report_bytes: 65536 },
      normalized_result: { shard_index: { tensor_count: 1 } },
    });
  },
);

cliTest(
  "reports Git LFS pointer recovery on both model adapters",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-model-lfs-");
    const path = join(root, "weights.safetensors");
    const oid = `sha256:${"b".repeat(64)}`;
    await writeFile(
      path,
      `version https://git-lfs.github.com/spec/v1\noid ${oid}\nsize 4294967296\n`,
    );
    const expected = {
      code: "unsupported_target",
      details: {
        operation: "inspect_model_artifact",
        failure_kind: "unsupported",
        reason: `Git LFS pointer for ${oid} (4294967296 bytes). Materialize the model file and retry.`,
      },
    };
    const result = await cli.run({
      arguments: ["inspect-model-artifact", path, "--hash", "full", "--json"],
    });
    expect(result.exitCode, result.stderr).toBe(1);
    expect(result.json).toMatchObject(expected);
    const call = await modelMcp.session.call();
    expect(
      parseMcpToolError(await call("inspect_model_artifact", { path })).error,
    ).toMatchObject(expected);
  },
);

cliTest(
  "reports a file that is not a model as unrecognized on both adapters",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-model-unrecognized-");
    const path = join(root, "notes.txt");
    await writeFile(path, "plain text notes, not model weights\n");
    const expected = {
      code: "unsupported_target",
      details: {
        operation: "inspect_model_artifact",
        failure_kind: "unrecognized",
        reason: "File does not contain a GGUF or safetensors header",
      },
    };
    const result = await cli.run({
      arguments: ["inspect-model-artifact", path, "--json"],
    });
    expect(result.exitCode, result.stderr).toBe(1);
    expect(result.json).toMatchObject(expected);
    const call = await modelMcp.session.call();
    expect(
      parseMcpToolError(await call("inspect_model_artifact", { path })).error,
    ).toMatchObject(expected);
  },
);

it.each(["named", "default", "inventory-only"] as const)(
  "reports actual chat-template presence in summaries and page context (%s)",
  async (kind) => {
    const root = await createTestTempDirectory("rea-model-templates-");
    const path = join(root, "model.gguf");
    const { text, u32, u64 } = ggufFixture();
    const names = {
      key: "tokenizer.chat_templates",
      type: 9,
      value: Buffer.concat([u32(8), u64(1n), text("tool_use")]),
    };
    const template = {
      key:
        kind === "default"
          ? "tokenizer.chat_template"
          : "tokenizer.chat_template.tool_use",
      type: 8,
      value: text("{{ messages }}"),
    };
    const metadata =
      kind === "named"
        ? [names, template]
        : kind === "default"
          ? [template]
          : [names];
    await writeFile(path, ggufFixture({ metadata }).bytes);
    const call = await modelMcp.session.call();
    const response = await call("inspect_model_artifact", { path });
    const summary = evidenceResult(
      response,
      modelArtifactSummaryViewResultSchema,
    );
    const present = kind === "named" || kind === "default";
    expect(summary.summary.chat_template_present).toBe(present);
    const pageResponse = await call("inspect_analysis_view", {
      source: {
        kind: "retained-evidence",
        evidence_id: summary.parent_evidence_id,
      },
      view: {
        kind: "model-artifact",
        collection: "metadata",
        fields: ["key", "value"],
      },
    });
    const page = parseModelView(pageResponse, "Incorrect model view");
    expect(page.model.chat_template_present).toBe(present);
    expect(
      page.items.map((row) => ("key" in row ? row.key : undefined)),
    ).toEqual(metadata.map((row) => row.key));
  },
);

it("keeps generated headline keys and imported compound metadata out of compact summaries", async () => {
  const root = await createTestTempDirectory("rea-model-headlines-");
  const path = join(root, "model");
  const architecture = "a".repeat(12000);
  const { text, u32 } = ggufFixture();
  await writeFile(
    path,
    ggufFixture({
      tensors: [],
      metadata: [
        { key: "general.architecture", type: 8, value: text(architecture) },
        { key: `${architecture}.context_length`, type: 4, value: u32(2048) },
      ],
    }).bytes,
  );
  const call = await modelMcp.session.call();
  const compact = await call("inspect_model_artifact", { path });
  const summary = evidenceResult(compact, modelArtifactSummaryViewResultSchema);
  expect(summary.summary.headlines).toEqual([]);
  const full = parseEvidence(
    (await call("inspect_model_artifact", { path, detail: "complete" }))
      .structuredContent,
  );
  const report = modelArtifactSchema.parse(full.normalized_result);
  expect(report.metadata.map(({ key, value }) => ({ key, value }))).toEqual([
    { key: "general.architecture", value: architecture },
    { key: `${architecture}.context_length`, value: 2048 },
  ]);
  report.metadata[0]!.value = { future: architecture };
  const imported = createEvidence(
    unknownTarget("not-observed"),
    full.provider,
    {
      operation: "inspect_model_artifact",
      parameters: full.parameters,
      result: report,
    },
  );
  const page = await call("inspect_analysis_view", {
    source: { kind: "inline", evidence: imported },
    view: { kind: "summary" },
  });
  const importedSummary = evidenceResult(
    page,
    modelArtifactSummaryViewResultSchema,
  );
  expect(importedSummary.summary.headlines).toEqual([]);
});

it("rejects noncanonical imported model indexes and duplicate identities through public MCP", async () => {
  const root = await createTestTempDirectory("rea-model-import-");
  const path = join(root, "model");
  await writeFile(path, ggufFixture().bytes);
  const call = await modelMcp.session.call();
  const response = await call("inspect_model_artifact", {
    path,
    detail: "complete",
  });
  const complete = parseEvidence(response.structuredContent);
  const report = modelArtifactSchema.parse(complete.normalized_result);
  const corruptions: ((value: ModelArtifact) => void)[] = [
    (value) => {
      value.tensors[0]!.index = 7;
    },
    (value) => {
      value.metadata[0]!.index = 7;
    },
    (value) => {
      value.tensors[1]!.name = value.tensors[0]!.name;
    },
    (value) => {
      value.metadata[1]!.key = value.metadata[0]!.key;
    },
    (value) => {
      value.totals.by_type[1]!.type = value.totals.by_type[0]!.type;
    },
  ];
  for (const corrupt of corruptions) {
    const result = structuredClone(report);
    corrupt(result);
    const evidence = createEvidence(
      unknownTarget("not-observed"),
      complete.provider,
      {
        operation: "inspect_model_artifact",
        parameters: complete.parameters,
        result,
      },
    );
    const failure = parseMcpToolError(
      await call("inspect_analysis_view", {
        source: { kind: "inline", evidence },
        view: {
          kind: "model-artifact",
          collection: "tensors",
          names: ["weight"],
        },
      }),
    );
    expect(failure.error).toMatchObject({ code: "invalid_request" });
  }
  await assertHistoricalModelPages(call, complete.evidence_id, report);
});

it("bounds compact model warnings and omits unselected long labels while retaining complete Evidence", async () => {
  const root = await createTestTempDirectory("rea-model-long-labels-");
  const path = join(root, "model");
  const name = "tensor".repeat(4000);
  const type = "FUTURE".repeat(4000);
  const key = "metadata".repeat(3000);
  await writeFile(
    path,
    safetensorsFixture(
      JSON.stringify({
        __metadata__: { [key]: "kept" },
        [name]: { dtype: type, shape: [0], data_offsets: [0, 0] },
      }),
      Buffer.alloc(0),
    ).bytes,
  );
  const call = await modelMcp.session.call();
  const response = await call("inspect_model_artifact", { path });
  expect(response.isError, JSON.stringify(response)).not.toBe(true);
  expect(JSON.stringify(response).length).toBeLessThan(16_000);
  const summary = modelArtifactSummaryViewResultSchema.parse(
    parseEvidence(response.structuredContent).normalized_result,
  );
  expect(summary.summary.coverage.storage_sizes).toBe("partial");
  expect(summary.summary.limitations.join(" ")).toContain(
    summary.parent_evidence_id,
  );
  const source = {
    kind: "retained-evidence",
    evidence_id: summary.parent_evidence_id,
  };
  for (const collection of ["tensors", "metadata", "types"] as const) {
    const page = await call("inspect_analysis_view", {
      source,
      view: { kind: "model-artifact", collection, fields: [], limit: 1 },
    });
    expect(page.isError, JSON.stringify(page)).not.toBe(true);
    expect(JSON.stringify(page).length).toBeLessThan(16_000);
    const view = analysisViewResultSchema.parse(
      parseEvidence(page.structuredContent).normalized_result,
    );
    if (view.kind !== "model-artifact") throw new Error("Incorrect view");
    expect(view.items).toEqual([{ index: 0 }]);
    expect(view.source_coverage.storage_sizes).toBe("partial");
    expect(view.limitations.join(" ")).toContain(summary.parent_evidence_id);
  }
  const full = await call("inspect_model_artifact", {
    path,
    detail: "complete",
  });
  const report = evidenceResult(full, modelArtifactSchema);
  expect(report.tensors[0]).toMatchObject({ name, type });
  expect(report.metadata[0]).toMatchObject({ key, value: "kept" });
  expect(report.limitations.join(" ")).toContain(type);
});

const assertHistoricalModelPages = async (
  call: Awaited<ReturnType<typeof connectLocalToolsMcp>>["call"],
  parentEvidenceId: string,
  report: ModelArtifact,
): Promise<void> => {
  const pages = [];
  for (let offset = 0; offset < report.tensors.length; offset++) {
    const page = await call("inspect_analysis_view", {
      source: {
        kind: "retained-evidence",
        evidence_id: parentEvidenceId,
      },
      view: {
        kind: "model-artifact",
        collection: "tensors",
        offset,
        limit: 1,
        fields: ["name", "type", "shape", "file_offset"],
      },
    });
    const selected = parseModelView(page, "Incorrect view");
    expect(selected.source.header_sha256).toBe(report.artifact.header_sha256);
    expect(selected.source.sha256).toBeNull();
    pages.push(...selected.items);
  }
  expect(pages).toEqual(
    report.tensors.map(({ index, name, type, shape, file_offset }) => ({
      index,
      name,
      type,
      shape,
      file_offset,
    })),
  );
  const selected = await call("inspect_analysis_view", {
    source: {
      kind: "retained-evidence",
      evidence_id: parentEvidenceId,
    },
    view: {
      kind: "model-artifact",
      collection: "tensors",
      names: ["weight", "absent"],
      indices: [0, 1],
      fields: [],
    },
  });
  const selectedView = analysisViewResultSchema.parse(
    parseEvidence(selected.structuredContent).normalized_result,
  );
  if (selectedView.kind !== "model-artifact") throw new Error("Incorrect view");
  expect(selectedView.items).toEqual(
    report.tensors
      .filter((row) => row.name === "weight")
      .map(({ index }) => ({ index })),
  );
  const empty = await call("inspect_analysis_view", {
    source: {
      kind: "retained-evidence",
      evidence_id: parentEvidenceId,
    },
    view: {
      kind: "model-artifact",
      collection: "metadata",
      keys: [],
      offset: 100,
    },
  });
  const emptyView = evidenceResult(empty, analysisViewResultSchema);
  expect(emptyView.coverage).toMatchObject({ total: 0, exhausted: true });
  const unverified = await call("inspect_analysis_view", {
    source: {
      kind: "retained-evidence",
      evidence_id: parentEvidenceId,
    },
    view: {
      kind: "model-artifact",
      collection: "tensors",
      storage_validation: ["unknown"],
      fields: ["name", "storage_validation", "byte_length"],
    },
  });
  const unverifiedView = parseModelView(
    unverified,
    "Incorrect storage selection",
  );
  expect(unverifiedView.items).toEqual(
    report.tensors
      .filter((row) => row.storage_validation === "unknown")
      .map(({ index, name, storage_validation, byte_length }) => ({
        index,
        name,
        storage_validation,
        byte_length,
      })),
  );
  const histogram = await call("inspect_analysis_view", {
    source: {
      kind: "retained-evidence",
      evidence_id: parentEvidenceId,
    },
    view: {
      kind: "model-artifact",
      collection: "types",
      types: ["F32"],
      fields: ["type", "tensors", "parameter_count", "bytes"],
    },
  });
  const histogramView = parseModelView(histogram, "Incorrect histogram view");
  expect(histogramView.items).toEqual(
    report.totals.by_type.flatMap((row, index) =>
      row.type === "F32" ? [{ index, ...row }] : [],
    ),
  );
};

cliTest(
  "shares scoped model facts through real CLI/MCP and pages retained metadata after source removal",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-model-cli-");
    const call = await modelMcp.session.call();
    for (const [format, fixture] of [
      ["gguf", ggufFixture()],
      ["safetensors", safetensorsFixture()],
      [
        "safetensors",
        safetensorsFixture(
          '{"future":{"dtype":"FUTURE4","shape":[2],"data_offsets":[0,4]}}',
          Buffer.alloc(4),
        ),
      ],
    ] as const) {
      const path = join(root, `${format}.arbitrary`);
      await writeFile(path, fixture.bytes);
      const result = await cli.run({
        arguments: completeModelArguments(path),
      });
      expect(result.exitCode, result.stderr).toBe(0);
      const evidence = INSPECT_MODEL_ARTIFACT_CONTRACT.outputSchema.parse(
        result.json,
      );
      const report = modelArtifactSchema.parse(evidence.normalized_result);
      expect(report.format).toBe(format);
      expect(report.artifact.sha256).toBeNull();
      expect(evidence.subject.identity.kind).toBe("unknown");
      const complete = await call("inspect_model_artifact", {
        path,
        detail: "complete",
      });
      expect(complete.isError, JSON.stringify(complete)).not.toBe(true);
      expect(
        parseEvidence(complete.structuredContent).normalized_result,
      ).toEqual(report);
      const hashed = await call("inspect_model_artifact", {
        path,
        detail: "complete",
        hash: "full",
      });
      expect(hashed.isError, JSON.stringify(hashed)).not.toBe(true);
      expect(
        fileIdentity(parseEvidence(hashed.structuredContent).subject).sha256,
      ).toBe(createHash("sha256").update(fixture.bytes).digest("hex"));
      const summary = await call("inspect_model_artifact", { path });
      const retained = evidenceResult(
        summary,
        modelArtifactSummaryViewResultSchema,
      );
      expect(retained.summary.counts.tensors).toBe(report.tensors.length);
      const direct = await call("inspect_model_artifact", {
        path,
        view: {
          collection: "tensors",
          names: ["weight"],
          fields: ["name", "type", "shape", "file_offset"],
        },
      });
      const directView = parseModelView(direct, "Incorrect direct selection");
      expect(directView.model.counts.tensors).toBe(report.tensors.length);
      expect(directView.items).toEqual(
        report.tensors
          .filter((row) => row.name === "weight")
          .map(({ index, name, type, shape, file_offset }) => ({
            index,
            name,
            type,
            shape,
            file_offset,
          })),
      );
      expect(directView.parent_evidence_id).toBe(
        parseEvidence(complete.structuredContent).evidence_id,
      );
      expect((await readFile(path)).equals(fixture.bytes)).toBe(true);
      await unlink(path);
      await assertHistoricalModelPages(
        call,
        retained.parent_evidence_id,
        report,
      );
    }
  },
);

cliTest(
  "exports complete model Evidence for portable paging and returns typed malformed errors",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-model-export-");
    const path = join(root, "model");
    const output = join(root, "evidence.json");
    await writeFile(path, ggufFixture().bytes);
    const result = await cli.run({
      arguments: [
        "inspect-model-artifact",
        path,
        "--detail",
        "summary",
        "--view",
        JSON.stringify({
          collection: "metadata",
          keys: ["tokenizer.chat_template"],
          fields: ["key", "value"],
        }),
        "--evidence_output",
        output,
        "--json",
      ],
    });
    expect(result.exitCode, result.stderr).toBe(0);
    const receipt = result.json as { summary: unknown };
    const delivered = analysisViewResultSchema.parse(
      parseEvidence(receipt.summary).normalized_result,
    );
    if (delivered.kind !== "model-artifact")
      throw new Error("Missing CLI direct selection");
    expect(delivered.items).toEqual([
      { index: 5, key: "tokenizer.chat_template", value: "{{ messages }}" },
    ]);
    const exported = await readEvidenceBundle(output);
    if (!exported.ok) throw exported.error;
    const complete = exported.value.records.find(
      (evidence) => evidence.operation === "inspect_model_artifact",
    );
    if (complete === undefined)
      throw new Error("Missing complete exported model Evidence");
    const recordPath = join(root, "model-record.json");
    await writeFile(recordPath, JSON.stringify(complete));
    const { call } = await connectLocalToolsMcp();
    await unlink(path);
    const page = await call("inspect_analysis_view", {
      source: { kind: "evidence-file", path: recordPath },
      view: {
        kind: "model-artifact",
        collection: "metadata",
        keys: ["tokenizer.chat_template", "custom.exact"],
        fields: ["key", "type", "value", "source_offset", "source_length"],
      },
    });
    const selected = parseModelView(page, "Incorrect view");
    expect(selected.items.map((row) => ("key" in row ? row.key : ""))).toEqual([
      "custom.exact",
      "tokenizer.chat_template",
    ]);
    await writeFile(
      path,
      safetensorsFixture(
        '{"x":{"dtype":"F32","shape":[3],"data_offsets":[4,16]}}',
      ).bytes,
    );
    const malformed = parseMcpToolError(
      await call("inspect_model_artifact", { path }),
    );
    expect(malformed.error).toMatchObject({
      ...MALFORMED_MODEL,
    });
  },
);

cliTest(
  "rejects malformed model view JSON before opening the selected path",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-model-view-json-");
    const missing = join(root, "not-created.gguf");
    const result = await cli.run({
      arguments: ["inspect-model-artifact", missing, "--view", "{", "--json"],
    });

    expect(result.exitCode).toBe(1);
    expect(result.json).toMatchObject({
      code: "invalid_request",
      details: {
        operation: "inspect_model_artifact",
        issues: [
          {
            path: ["view"],
            reason: "invalid_format",
            message: "view must be a JSON model page selection",
          },
        ],
      },
    });
    expect(JSON.stringify(result.json)).not.toContain("ENOENT");
  },
);

it("previews PyTorch archive records in the MCP summary and counts the rest", async () => {
  const root = await createTestTempDirectory("rea-model-pytorch-records-");
  const path = join(root, "checkpoint.pt");
  await writeFile(
    path,
    storedZip([
      ["archive/data.pkl", stateDictPickle(SAMPLE_TENSORS)],
      ["archive/data/0", Buffer.alloc(24)],
      ["archive/data/1", Buffer.alloc(8)],
      ...Array.from(
        { length: 30 },
        (_, index) =>
          [`archive/extra/${String(index)}`, Buffer.alloc(1)] as const,
      ),
    ]),
  );
  const call = await modelMcp.session.call();
  const response = await call("inspect_model_artifact", { path });
  const { summary } = evidenceResult(
    response,
    modelArtifactSummaryViewResultSchema,
  );
  expect(summary.pytorch).toMatchObject({
    record_count: 31,
    records_omitted: 15,
    storage_count: 2,
  });
  expect(summary.pytorch?.records).toHaveLength(16);
});
