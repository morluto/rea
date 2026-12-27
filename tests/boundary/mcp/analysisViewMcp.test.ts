import { evidenceResult } from "../../support/mcp/toolResult.js";
import * as evidenceInputResolver from "../../../src/application/EvidenceInputResolver.js";
import * as byteBoundedViewRows from "../../../src/domain/analysisView/byteBoundedViewRows.js";
import { ANALYSIS_VIEW_PAGE_BYTES } from "../../../src/domain/analysisView/analysisViewErrors.js";
import { BUNDLE_COMPARISON_PROVIDER } from "../../../src/domain/investigationProviders.js";
import { unknownTarget } from "../../../src/domain/targetIdentity.js";
import { agentBudgetDelivery } from "../../../src/domain/agentResultBudget.js";
import {
  canonicalInputSchema,
  canonicalOutputSchema,
  withCanonicalOutputSchema,
} from "../../fixtures/canonicalOutputSchema.js";
import { createMcpSchemaValidation } from "../../fixtures/mcpSchemaValidation.js";
import { advertisedMcpToolSchemas } from "../../fixtures/advertisedMcpTool.js";
import { API_SURFACE_EXAMPLE } from "../../../src/contracts/analysisViewApiSurfaceExample.js";
import { ENVIRONMENT_MANIFEST_EXAMPLE } from "../../../src/contracts/analysisViewEnvironmentManifestExample.js";
import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { WebNetworkCaptureService } from "../../../src/application/WebNetworkCaptureService.js";
import { decodeHarCapture } from "../../../src/browser/history/HarCapture.js";
import { join } from "node:path";
import {
  apiSurfaceHar,
  environmentManifestHar,
} from "../../fixtures/historicalHar.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import {
  parseCancelledMcpDelivery,
  parseMcpToolError,
} from "../../fixtures/mcpToolError.js";
import { STDIO_DEFAULT_MAX_BUFFER_SIZE } from "@modelcontextprotocol/server";
import { afterAll, expect, it, onTestFinished, vi } from "vitest";
import { z } from "zod";

import { BinarySession } from "../../../src/application/binary/BinarySession.js";
import { AnalysisProviderRegistry } from "../../../src/application/binary/AnalysisProviderRegistry.js";
import { SessionProviderRouter } from "../../../src/application/binary/SessionProviderRouter.js";
import { InvestigationRecords } from "../../../src/application/investigation/InvestigationRecords.js";
import { BinaryLayoutService } from "../../../src/application/binaryDiagnostics/BinaryLayoutService.js";
import { toolContract } from "../../../src/contracts/toolContracts.js";
import { createEvidence, parseEvidence } from "../../../src/domain/evidence.js";
import { createEvidenceBundle } from "../../../src/domain/evidenceBundle.js";
import { createAnalysisProfile } from "../../../src/domain/analysisProfile.js";
import {
  jsonObjectSchema,
  type JsonValue,
} from "../../../src/domain/jsonValue.js";
import { functionDossierSchema } from "../../../src/domain/native/functionDossier.js";
import { inspectMachoSchema } from "../../../src/domain/native/nativeInspection.js";
import { ghidraFunctionDossier } from "../../../src/domain/ghidraValues.fixture.js";
import { ok } from "../../../src/domain/result.js";
import {
  createJavaScriptApplicationGraph,
  createJavaScriptApplicationNode,
} from "../../../src/domain/javascript/javascriptApplicationGraph.js";
import { connectGhidraMcp } from "./ghidraMcpHarness.js";
import {
  analysisViewJavaScriptEvidence,
  analysisViewJavaScriptAnalysisWithSource,
  analysisViewBindJavaScriptGraphs,
  analysisViewLayoutEvidence,
  analysisViewLayoutFixture,
  analysisViewCaptureFixture,
  analysisViewCaptureEvidence,
  analysisViewObjectDenseCapture,
  analysisViewNativeEvidence,
  environmentManifestCaptureFixture,
  environmentStateCaptureFixture,
  timedCaptureEvidence,
} from "../../fixtures/analysisView.js";
import { BOOK_ROWS } from "../../fixtures/environmentStateWrites.js";
import {
  createDeferred,
  createTestBinarySession,
} from "../../fixtures/binarySession.js";
import { ToolResultDelivery } from "../../../src/server/ToolResultDelivery.js";
import { observeToolCall } from "../../support/mcpToolCallObserver.js";
import { phaseArrival, settledCause } from "../../support/lifecycleHarness.js";
import { createEmptyIl2cppMetadataFixture } from "../../../src/domain/il2cpp/il2cppMetadata.fixture.js";
import { createApplicationMcpHarness } from "../../fixtures/applicationMcpHarness.js";
import { createLinkedIl2cppMetadataFixture } from "../../fixtures/il2cpp/metadata.js";
import { ggufFixture } from "../../fixtures/model/model.js";
import {
  createIl2cppBinaryFixture,
  FIXTURE_RETURN_TYPE_NAME,
} from "../../fixtures/il2cpp/binary.js";
import { analysisViewResultSchema } from "../../../src/domain/analysisView/analysisViewResult.js";
import { EVIDENCE_JSON_CACHE_CODE_UNITS } from "../../../src/domain/analysisView/evidenceJsonView.js";
import * as jsonSerialization from "../../../src/domain/jsonSerialization.js";
import { il2cppMetadataSummaryViewResultSchema } from "../../../src/domain/analysisView/summarySchemas/il2cppMetadataSummarySchema.js";
import {
  BINARY_LAYOUT_TEST_PROVIDER,
  binaryLayoutFixture,
} from "../../fixtures/binaryDiagnostics/layout.js";
import { inspectionTestProvider } from "../../fixtures/binaryDiagnostics/inspectionProvider.js";
import { wasmArtifactFixture } from "../../fixtures/wasm/artifact.js";
import { evmInterfaceFixture } from "../../fixtures/evm/interface.js";
import type { RelationshipCoverage } from "../../../src/domain/relationshipCoverage.js";

const schemaValidation = createMcpSchemaValidation();
afterAll(() => schemaValidation.clear());

it.each(["ordinary", "oversized-singleton"] as const)(
  "preserves retained layout symbol bytes across %s pages",
  async (kind) => {
    const layout = analysisViewLayoutFixture();
    const template = layout.symbols[0]!;
    const lengths =
      kind === "ordinary" ? Array<number>(16).fill(20_000) : [4, 250_000, 4];
    let offset = 512;
    const originals = lengths.map((length, index) =>
      Buffer.from(`${index}:` + "é".repeat(length), "utf8"),
    );
    layout.symbols = originals.map((bytes, index) => {
      const location = {
        offset: `0x${offset.toString(16)}`,
        bytes: `0x${(bytes.length + 1).toString(16)}`,
      };
      offset += bytes.length + 1;
      return {
        ...template,
        entry_index: index,
        name_offset: location.offset,
        name: {
          ...template.name,
          display: bytes.toString("utf8"),
          bytes_base64: bytes.toString("base64"),
          location,
        },
      };
    });
    layout.artifact.bytes = offset;
    const { client, session } = await connect();
    const parent = analysisViewLayoutEvidence(layout);
    expect(session.recordEvidence(parent).ok).toBe(true);
    const rows: typeof layout.symbols = [];
    const offsets: Array<number | null> = [];
    let next: number | null = 0;
    while (next !== null) {
      const reply = await client.callTool({
        name: "inspect_analysis_view",
        arguments: {
          source: {
            kind: "retained-evidence",
            evidence_id: parent.evidence_id,
          },
          view: {
            kind: "page",
            collection: "symbols",
            offset: next,
            limit: layout.symbols.length,
          },
        },
      });
      expect(reply.isError).not.toBe(true);
      const page = analysisViewResultSchema.parse(
        parseEvidence(reply.structuredContent).normalized_result,
      );
      if (page.kind !== "page" || page.view.collection !== "symbols")
        throw new Error("Expected a symbol page");
      expect(page.parent_evidence_id).toBe(parent.evidence_id);
      expect(page.coverage.total).toBe(layout.symbols.length);
      expect(page.items.length).toBeGreaterThan(0);
      if (kind === "ordinary")
        expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThanOrEqual(
          1_048_576,
        );
      rows.push(...(page.items as typeof layout.symbols));
      next = page.coverage.next_offset;
      offsets.push(next);
      expect(offsets.length).toBeLessThanOrEqual(layout.symbols.length);
    }
    if (kind === "oversized-singleton") expect(offsets).toEqual([1, 2, null]);
    else expect(offsets.length).toBeGreaterThan(1);
    expect(rows).toEqual(layout.symbols);
    expect(
      rows.map((row, index) =>
        Buffer.from(row.name.bytes_base64!, "base64").equals(originals[index]!),
      ),
    ).toEqual(originals.map(() => true));
  },
);

it.each(["ordinary", "oversized-singleton"] as const)(
  "preserves model artifact metadata rows across %s byte-bounded pages",
  async (kind) => {
    const root = await createTestTempDirectory("rea-model-view-mcp-");
    const path = join(root, `${kind}.gguf`);
    const lengths =
      kind === "ordinary" ? Array<number>(16).fill(90_000) : [8, 1_200_000, 8];
    const fixture = ggufFixture({
      tensors: [],
      metadata: lengths.map((length, index) => {
        const value = Buffer.from(
          `${String(index)}:${"é".repeat(Math.ceil(length / 2))}`,
          "utf8",
        );
        return {
          key: `custom.entry_${String(index).padStart(2, "0")}`,
          type: 8,
          value: Buffer.concat([
            (() => {
              const len = Buffer.alloc(8);
              len.writeBigUInt64LE(BigInt(value.length));
              return len;
            })(),
            value,
          ]),
        };
      }),
    });
    await writeFile(path, fixture.bytes);
    const { client } = await connect();
    const initial = await client.callTool({
      name: "inspect_model_artifact",
      arguments: {
        path,
        detail: "summary",
        view: { collection: "metadata", offset: 0, limit: lengths.length },
      },
    });
    expect(initial.isError, JSON.stringify(initial)).not.toBe(true);
    const first = analysisViewResultSchema.parse(
      parseEvidence(initial.structuredContent).normalized_result,
    );
    if (first.kind !== "model-artifact" || first.view.collection !== "metadata")
      throw new Error("Expected a model-artifact metadata page");
    const pages = [first];
    let next = first.coverage.next_offset;
    const offsets: Array<number | null> = [next];
    while (next !== null) {
      const reply = await client.callTool({
        name: "inspect_analysis_view",
        arguments: {
          source: {
            kind: "retained-evidence",
            evidence_id: first.parent_evidence_id,
          },
          view: {
            kind: "model-artifact",
            collection: "metadata",
            offset: next,
            limit: lengths.length,
          },
        },
      });
      expect(reply.isError, JSON.stringify(reply)).not.toBe(true);
      const page = analysisViewResultSchema.parse(
        parseEvidence(reply.structuredContent).normalized_result,
      );
      if (page.kind !== "model-artifact" || page.view.collection !== "metadata")
        throw new Error("Expected a model-artifact metadata page");
      pages.push(page);
      next = page.coverage.next_offset;
      offsets.push(next);
      expect(pages.length).toBeLessThanOrEqual(lengths.length);
    }
    for (const page of pages) {
      expect(page.parent_evidence_id).toBe(first.parent_evidence_id);
      expect(page.coverage.total).toBe(lengths.length);
      expect(page.items.length).toBeGreaterThan(0);
      if (kind === "ordinary")
        expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThanOrEqual(
          1_048_576,
        );
    }
    if (kind === "oversized-singleton") expect(offsets).toEqual([1, 2, null]);
    else expect(offsets.length).toBeGreaterThan(1);
    const rows = pages.flatMap((page) => page.items);
    expect(rows).toHaveLength(lengths.length);
    expect(
      rows.map((row) => [row.index, "value" in row ? row.value : null]),
    ).toEqual(
      lengths.map((length, index) => [
        index,
        `${String(index)}:${"é".repeat(Math.ceil(length / 2))}`,
      ]),
    );
  },
);

const connect = async (
  binaryLayout?: BinaryLayoutService,
  webNetworkCapture?: WebNetworkCaptureService,
  maximumInputElements?: number,
) => {
  const session = createTestBinarySession(() => {
    throw new Error("selected views must not start a deep provider");
  });
  return createApplicationMcpHarness({
    session,
    clientIdentity: { name: "analysis-view-mcp", version: "1" },
    schemaValidator: schemaValidation,
    serverOptions: {
      environment: {
        ...process.env,
        REA_MCP_MAX_INPUT_ELEMENTS:
          maximumInputElements === undefined
            ? process.env.REA_MCP_MAX_INPUT_ELEMENTS
            : String(maximumInputElements),
      },
      ...(binaryLayout === undefined ? {} : { binaryLayout }),
      ...(webNetworkCapture === undefined ? {} : { webNetworkCapture }),
    },
  });
};

it.each(["summary", "il2cpp-metadata"] as const)(
  "cancels cold IL2CPP metadata counts for the %s view and retries with complete counts",
  async (kind) => {
    const { client, session } = await connect();
    const count = 520;
    const outer = "CancellationFixtureOuter";
    const report = createEmptyIl2cppMetadataFixture();
    const parent = createEvidence(
      unknownTarget("not-observed"),
      { id: "fixture-il2cpp", name: "IL2CPP fixture", version: "1" },
      {
        operation: "inspect_il2cpp_metadata",
        parameters: {},
        result: {
          ...report,
          index_widths: { ...report.index_widths, type_definition: 2 },
          images: [{ name: "Fixture.dll", type_start: 0, type_count: count }],
          types: Array.from({ length: count }, (_, index) => ({
            name: index === 0 ? outer : `Inner${String(index)}`,
            namespace: "Fixture",
            method_start: -1,
            method_count: 0,
            nested_type_start: index === 0 ? 0 : -1,
            nested_type_count: index === 0 ? count - 1 : 0,
            declaring_type: index === 0 ? -1 : 0,
          })),
        },
      },
    );
    expect(session.recordEvidence(parent).ok).toBe(true);
    const request = {
      name: "inspect_analysis_view",
      arguments: {
        source: { kind: "retained-evidence", evidence_id: parent.evidence_id },
        view:
          kind === "summary"
            ? { kind }
            : { kind, collection: "types", limit: 1 },
      },
    };
    const controller = new AbortController();
    const reason = new Error("cancel while counting IL2CPP types");
    const observed = observeToolCall(request.name, { kind: "none" });
    let visited = 0;
    const isFixture = (rows: readonly unknown[]) =>
      rows.length === count &&
      (rows[0] as { readonly name?: string } | undefined)?.name === outer;
    const visit = () => {
      if (++visited === 1) setImmediate(() => controller.abort(reason));
    };
    const reduce = Array.prototype.reduce;
    const iterate = Array.prototype[Symbol.iterator];
    Object.defineProperty(Array.prototype, "reduce", {
      value(
        this: unknown[],
        callback: (...values: unknown[]) => unknown,
        ...initial: unknown[]
      ) {
        if (!isFixture(this))
          return Reflect.apply(reduce, this, [callback, ...initial]);
        return Reflect.apply(reduce, this, [
          (...values: unknown[]) => {
            visit();
            return callback(...values);
          },
          ...initial,
        ]);
      },
    });
    Object.defineProperty(Array.prototype, Symbol.iterator, {
      value(this: unknown[]) {
        const source = iterate.call(this);
        if (!isFixture(this)) return source;
        return (function* () {
          for (const row of source) {
            visit();
            yield row;
          }
        })();
      },
    });
    const call = settledCause(
      client.callTool(request, { signal: controller.signal }),
    );
    try {
      expect.soft(await call).toMatchObject({
        message: expect.stringContaining(reason.message),
      });
      await observed.settled(
        new Promise<never>(() => undefined),
        "cancelled IL2CPP metadata counts",
      );
      expect(visited).toBeGreaterThan(0);
      expect(visited).toBeLessThan(count);
      expect(observed.replies).toEqual([]);
      expect(session.recordsForAnalysis()).toEqual([parent]);
    } finally {
      controller.abort();
      await call;
      Object.defineProperty(Array.prototype, Symbol.iterator, {
        value: iterate,
      });
      Object.defineProperty(Array.prototype, "reduce", { value: reduce });
      observed.restore();
    }

    const retry = await client.callTool(request);
    expect(retry.isError).not.toBe(true);
    const counts = {
      types: count,
      nested_types: count - 1,
      method_addresses: null,
      method_address_states: null,
      generic_method_instance_states: null,
    };
    const evidence = parseEvidence(retry.structuredContent);
    expect(evidence.evidence_links).toEqual([parent.evidence_id]);
    expect(evidence.normalized_result).toMatchObject(
      kind === "summary"
        ? { summary: { counts } }
        : { counts, items: [{ index: 0, name: outer }] },
    );
  },
);

const bundleComparisonFixture = (count: number, malformed?: number) => {
  const changes = Array.from({ length: count }, (_, index) => ({
    entity: "evidence",
    key: `record-${index}`,
    classification: index === malformed ? "malformed" : "added",
    conclusion_kind: "observed_change",
    left_evidence_ids: [],
    right_evidence_ids: [`ev_${index.toString(16).padStart(64, "0")}`],
    left_digest: null,
    right_digest: "b".repeat(64),
    limitations: [],
  }));
  return createEvidence(
    unknownTarget("derived-from-linked-evidence"),
    BUNDLE_COMPARISON_PROVIDER,
    {
      predicateType: "rea.bundle-comparison",
      operation: "compare_bundles",
      parameters: {},
      result: {
        status: "changed",
        left_bundle_sha256: "a".repeat(64),
        right_bundle_sha256: "b".repeat(64),
        summary: {
          records_unchanged: 0,
          records_added: count,
          records_removed: 0,
          records_changed: 0,
          unknowns_unchanged: 0,
          unknowns_added: 0,
          unknowns_removed: 0,
          unknowns_advanced: 0,
          unknowns_diverged: 0,
          unresolved: 0,
        },
        changes,
        limitations: [],
      },
      confidence: "derived",
      authority: "analyst-inference",
    },
  );
};

const bundleComparisonPage = (evidenceId: string, offset = 0) => ({
  name: "inspect_analysis_view",
  arguments: {
    source: { kind: "retained-evidence", evidence_id: evidenceId },
    view: { kind: "bundle-comparison", offset, limit: 1 },
  },
});

it("stops a cold bundle comparison before selecting the page after cancellation", async () => {
  const { client, session } = await connect();
  const count = 2_049;
  const parent = bundleComparisonFixture(count);
  expect(session.recordEvidence(parent).ok).toBe(true);
  const controller = new AbortController();
  const reachedCancellation = createDeferred<void>();
  const originalResolve = evidenceInputResolver.resolveEvidenceInput;
  const resolve = vi
    .spyOn(evidenceInputResolver, "resolveEvidenceInput")
    .mockImplementationOnce((...args) => {
      const result = originalResolve(...args);
      if (result.ok && result.value.evidence_id === parent.evidence_id) {
        setImmediate(() => {
          controller.abort();
          reachedCancellation.resolve();
        });
      }
      return result;
    });
  const page = vi.spyOn(byteBoundedViewRows, "selectByteBoundedViewRows");
  const observed = observeToolCall("inspect_analysis_view", { kind: "none" });
  try {
    const request = client.callTool(bundleComparisonPage(parent.evidence_id), {
      signal: controller.signal,
    });
    const outcome = await request.then(
      (reply) => ({ status: "fulfilled", reply }),
      () => ({ status: "rejected" }),
    );
    expect(resolve, JSON.stringify(outcome)).toHaveBeenCalledTimes(1);
    expect(resolve.mock.results[0]?.value).toMatchObject({
      ok: true,
      value: { evidence_id: parent.evidence_id },
    });
    await reachedCancellation.promise;
    await observed.settled(
      new Promise<never>(() => undefined),
      "cancelled bundle comparison page",
    );
    expect(page).not.toHaveBeenCalled();
    expect(outcome.status).toBe("rejected");
    expect(observed.replies).toEqual([]);
    expect(
      session.recordsForAnalysis().map(({ evidence_id }) => evidence_id),
    ).toEqual([parent.evidence_id]);
  } finally {
    controller.abort();
    observed.restore();
    page.mockRestore();
    resolve.mockRestore();
  }
  await expect(client.ping()).resolves.toEqual({});
  for (const offset of [0, count - 1]) {
    const reply = await client.callTool(
      bundleComparisonPage(parent.evidence_id, offset),
    );
    expect(
      parseEvidence(reply.structuredContent).normalized_result,
    ).toMatchObject({
      parent_evidence_id: parent.evidence_id,
      items: [{ key: `record-${offset}`, classification: "added" }],
      coverage: {
        examined: 1,
        total: count,
        next_offset: offset === 0 ? 1 : null,
      },
    });
  }
});

it("reports the original index of a malformed bundle change outside the requested page", async () => {
  const { client, session } = await connect();
  const parent = bundleComparisonFixture(2_049, 2_048);
  expect(session.recordEvidence(parent).ok).toBe(true);
  const reply = await client.callTool(bundleComparisonPage(parent.evidence_id));
  expect(parseMcpToolError(reply).error).toMatchObject({
    code: "invalid_request",
    details: {
      issues: expect.arrayContaining([
        expect.objectContaining({
          path: [
            "source",
            "normalized_result",
            "changes",
            2_048,
            "classification",
          ],
        }),
      ]),
    },
  });
});

it("cancels a far seek in an oversized retained Evidence JSON window", async () => {
  const { client, session } = await connect();
  const parent = createEvidence(
    { path: "/fixtures/paged.txt", format: "file", sha256: "a".repeat(64) },
    { id: "fixture", name: "Fixture", version: "1" },
    {
      operation: "paging_fixture",
      parameters: {},
      result: { text: "x".repeat(EVIDENCE_JSON_CACHE_CODE_UNITS + 1) },
    },
  );
  expect(session.recordEvidence(parent).ok).toBe(true);
  const expected = JSON.stringify(parent);
  const offset = expected.length - 25;
  const argumentsFor = (offset: number) => ({
    source: { kind: "retained-evidence", evidence_id: parent.evidence_id },
    view: { kind: "evidence-json", offset, limit: 1 },
    retain_page: false,
  });
  const name = "inspect_analysis_view";
  const controller = new AbortController();
  const interruption = createDeferred<number>();
  const cursorClosed = createDeferred<number>();
  const jsonParts = jsonSerialization.jsonParts;
  let armed = false;
  let claimed = false;
  const spy = vi.spyOn(jsonSerialization, "jsonParts");
  spy.mockImplementation(function* (value, pretty) {
    let seeking = false;
    let traversed = 0;
    try {
      for (const part of jsonParts(value, pretty)) {
        if (
          armed &&
          !claimed &&
          value !== null &&
          typeof value === "object" &&
          "evidence_id" in value &&
          value.evidence_id === parent.evidence_id
        ) {
          seeking = claimed = true;
          setImmediate(() => {
            interruption.resolve(traversed);
            controller.abort();
          });
        }
        if (seeking) traversed += part.length;
        yield part;
      }
    } finally {
      if (seeking) cursorClosed.resolve(traversed);
    }
  });
  try {
    const prefix = await client.callTool({ name, arguments: argumentsFor(0) });
    expect(prefix.isError).not.toBe(true);
    armed = true;
    const read = client.callTool(
      { name, arguments: argumentsFor(offset) },
      { signal: controller.signal },
    );
    const outcome = await read.then(
      () => "fulfilled",
      () => "rejected",
    );
    expect(await interruption.promise).toBeLessThan(offset);
    expect(outcome).toBe("rejected");
    expect(await cursorClosed.promise).toBeLessThan(offset);
    const retry = await client.callTool({
      name,
      arguments: argumentsFor(offset),
    });
    expect(
      parseEvidence(retry.structuredContent).normalized_result,
    ).toMatchObject({
      text: expected[offset],
      coverage: {
        examined: 1,
        total: expected.length,
        next_offset: offset + 1,
      },
    });
  } finally {
    controller.abort();
    spy.mockRestore();
  }
}, 20_000);

it("retains a selected view and its parent without encoding success after cancellation", async () => {
  const { client, session } = await connect();
  const root = await createTestTempDirectory("rea-view-cancel-");
  const path = join(root, "api.json");
  await writeFile(
    path,
    JSON.stringify({
      openapi: "3.1.0",
      paths: { "/items": { get: { operationId: "listItems" } } },
    }),
  );
  const name = "inspect_api_contract";
  const view = { kind: "api-contract", collection: "operations" };
  const controller = new AbortController();
  const reason = new Error("cancel before selected view encoding");
  const observed = observeToolCall(name, { kind: "none" });
  onTestFinished(() => observed.restore());
  const selected = ToolResultDelivery.prototype.toSelectedViewToolResult;
  const delivery = vi
    .spyOn(ToolResultDelivery.prototype, "toSelectedViewToolResult")
    .mockImplementationOnce(function (this: ToolResultDelivery, ...args) {
      controller.abort(reason);
      return selected.apply(this, args);
    });
  onTestFinished(() => {
    delivery.mockRestore();
  });
  const request = { name, arguments: { path, view } };
  await expect(
    client.callTool(request, { signal: controller.signal }),
  ).rejects.toMatchObject({
    code: "REQUEST_TIMEOUT",
    message: expect.stringContaining(reason.message),
  });
  const serverSide = new Promise<never>(() => undefined);
  await observed.cancelled(serverSide, "selected view reply encoding");
  await observed.settled(serverSide, "cancelled selected view");
  expect(observed.replies).toEqual([]);
  expect(delivery).toHaveBeenCalledTimes(1);
  const [call] = delivery.mock.calls;
  const [prepared] = delivery.mock.results;
  if (call === undefined || prepared?.type !== "return")
    throw new Error("Expected selected view delivery");
  parseCancelledMcpDelivery(await prepared.value);
  const [page, { parent }] = call;
  expect(session.evidenceById(page.evidence_id)).toEqual(page);
  expect(session.evidenceById(parent.evidence_id)).toEqual(parent);
  await expect(client.ping()).resolves.toEqual({});
  const next = await client.callTool(request);
  expect(parseEvidence(next.structuredContent).normalized_result).toMatchObject(
    { items: [{ method: "GET", path: "/items" }] },
  );
});

it("selects every IL2CPP native type reference by rendered name with stable row identity", async () => {
  const { client } = await connect();
  const root = await createTestTempDirectory("rea-il2cpp-native-names-");
  const path = join(root, "global-metadata.dat");
  const binaryPath = join(root, "GameAssembly.dylib");
  await writeFile(binaryPath, createIl2cppBinaryFixture());
  const inspect = async (version: 27 | 31) => {
    await writeFile(path, createLinkedIl2cppMetadataFixture({ version }).bytes);
    const inspected = await client.callTool({
      name: "inspect_il2cpp_metadata",
      arguments: { path, binary_path: binaryPath },
    });
    const summary = evidenceResult(
      inspected,
      il2cppMetadataSummaryViewResultSchema,
    );
    return {
      kind: "retained-evidence",
      evidence_id: summary.parent_evidence_id,
    };
  };
  let source = await inspect(31);
  const select = async (
    collection: "return_types" | "field_types" | "parameter_types",
    filters: Record<string, unknown>,
  ) => {
    const response = await client.callTool({
      name: "inspect_analysis_view",
      arguments: {
        source,
        view: { kind: "il2cpp-metadata", collection, ...filters },
      },
    });
    const page = evidenceResult(response, analysisViewResultSchema);
    if (page.kind !== "il2cpp-metadata")
      throw new Error("Expected IL2CPP page");
    return page;
  };
  for (const [collection, count] of [
    ["return_types", 5],
    ["field_types", 2],
    ["parameter_types", 1],
  ] as const) {
    const names = [FIXTURE_RETURN_TYPE_NAME];
    const expected = Array.from({ length: count }, (_, index) => ({
      index,
      type: 0,
      name: FIXTURE_RETURN_TYPE_NAME,
    }));
    const unfiltered = await select(collection, {});
    expect(unfiltered.items).toEqual(expected);
    const all = await select(collection, { names });
    expect(all.items).toEqual(expected);
    expect(all.coverage).toMatchObject({ total: count, exhausted: true });
    const selected = await select(collection, {
      names,
      indices: [count - 1, 0, count - 1],
      offset: 1,
      limit: 1,
      fields: ["type"],
    });
    expect(selected.items).toEqual(
      count === 1 ? [] : [{ index: count - 1, type: 0 }],
    );
    expect(selected.coverage).toMatchObject({
      total: Math.min(count, 2),
      exhausted: true,
    });
    for (const missing of [[], ["absent"], ["system.Größe<int>[]"]]) {
      const empty = await select(collection, { names: missing });
      expect(empty.items).toEqual([]);
      expect(empty.coverage).toMatchObject({ total: 0, exhausted: true });
    }
  }
  const owned = await select("parameter_types", {
    names: [FIXTURE_RETURN_TYPE_NAME],
    method_indices: [2],
  });
  expect(owned.items).toEqual([
    { index: 0, type: 0, name: FIXTURE_RETURN_TYPE_NAME },
  ]);
  const otherOwner = await select("parameter_types", {
    names: [FIXTURE_RETURN_TYPE_NAME],
    method_indices: [0],
  });
  expect(otherOwner.items).toEqual([]);
  source = await inspect(27);
  for (const collection of [
    "return_types",
    "field_types",
    "parameter_types",
  ] as const) {
    const unfiltered = await select(collection, {});
    expect(unfiltered.items.length).toBeGreaterThan(0);
    expect(
      unfiltered.items.every((row) => "name" in row && row.name === null),
    ).toBe(true);
    const unavailable = await select(collection, {
      names: [FIXTURE_RETURN_TYPE_NAME, "null", ""],
    });
    expect(unavailable.items).toEqual([]);
    expect(unavailable.coverage).toMatchObject({ total: 0, exhausted: true });
  }
});

it("preserves native relationship coverage through inline and retained MCP views", async () => {
  const { client, session } = await connect();
  const { toolDefinition } = await advertisedMcpToolSchemas(
    client,
    "inspect_analysis_view",
    schemaValidation.assertions,
  );
  const coverages: (RelationshipCoverage | undefined)[] = [
    {
      status: "partial",
      limited_directions: ["callees"],
      limitations: ["Callees: fixture read limit"],
      diagnostics: ["Fixture relationship diagnostic"],
    },
    {
      status: "partial",
      limited_directions: ["callers", "callees"],
      limitations: ["Historical read limit"],
    },
    {
      status: "unknown",
      limited_directions: ["callees"],
      reason: "Callees not measured",
      diagnostics: ["Unknown coverage diagnostic"],
    },
    {
      status: "complete",
      diagnostics: ["Only direct references are observed"],
    },
    { status: "complete" },
    undefined,
  ];
  for (const coverage of coverages) {
    const parent = analysisViewNativeEvidence(coverage);
    const parentBefore = JSON.stringify(parent);
    const recorded = session.recordEvidence(parent);
    if (!recorded.ok) throw recorded.error;
    const outputs = [];
    for (const source of [
      { kind: "inline", evidence: parent },
      { kind: "retained-evidence", evidence_id: parent.evidence_id },
    ]) {
      const response = await client.callTool(
        {
          name: "inspect_analysis_view",
          arguments: {
            source,
            view: { kind: "native", facet: "callees", offset: 0, limit: 1 },
          },
        },
        { toolDefinition },
      );
      expect(response.isError).not.toBe(true);
      const evidence = parseEvidence(response.structuredContent);
      expect(evidence.relationship_coverage).toEqual(
        parent.relationship_coverage,
      );
      expect(evidence.normalized_result).toMatchObject({
        item: [],
        coverage: { total: 0, exhausted: true },
        limitations: expect.arrayContaining(["Fixture dossier caveat"]),
      });
      expect(session.evidenceById(evidence.evidence_id)).toEqual(evidence);
      outputs.push(evidence);
    }
    expect(outputs[0]).toEqual(outputs[1]);
    expect(JSON.stringify(parent)).toBe(parentBefore);
  }
});

it("directs unsupported parent views to the evidence-json view", async () => {
  const { client, session } = await connect();
  const root = await createTestTempDirectory("rea-unsupported-view-mcp-");
  const file = join(root, "evidence.json");
  const parent = createEvidence(
    { path: "/fixtures/native.exe", format: "pe", sha256: "a".repeat(64) },
    { id: "fixture", name: "Fixture", version: "1" },
    {
      operation: "inspect_recorded_crash",
      parameters: {},
      result: { path: "/artifacts/crash.core" },
    },
  );
  expect(session.recordEvidence(parent).ok).toBe(true);
  await writeFile(file, JSON.stringify(parent));
  const errorSchema = JSON.parse(
    await readFile("docs/error-contract.schema.json", "utf8"),
  );
  for (const source of [
    { kind: "retained-evidence", evidence_id: parent.evidence_id },
    { kind: "inline", evidence: parent },
    { kind: "evidence-file", path: file },
  ]) {
    const response = await client.callTool({
      name: "inspect_analysis_view",
      arguments: { source, view: { kind: "summary" } },
    });
    const { error } = parseMcpToolError(response);
    expect(schemaValidation.assertions.validate(errorSchema, error)).toBe(true);
    expect(error).toMatchObject({
      code: "invalid_request",
      retry_class: "change_first",
      message:
        'Parent Evidence operation "inspect_recorded_crash" does not support the "summary" analysis view.',
      remediation: {
        action: expect.stringContaining('view {"kind": "evidence-json"}'),
      },
      details: {
        issues: [{ path: ["view", "kind"], reason: "invalid_value" }],
      },
    });
    expect(error).not.toHaveProperty("recovery");
    expect(error.remediation.action).toContain(
      'For a retained-evidence source, set top-level "retain_page": false',
    );
    const page = await client.callTool({
      name: "inspect_analysis_view",
      arguments: {
        source,
        view: { kind: "evidence-json" },
        ...(source.kind === "retained-evidence" ? { retain_page: false } : {}),
      },
    });
    expect(page.isError, JSON.stringify(page.content)).not.toBe(true);
    const evidence = parseEvidence(page.structuredContent);
    if (source.kind === "retained-evidence")
      expect(session.evidenceById(evidence.evidence_id)).toBeUndefined();
    const view = evidence.normalized_result;
    expect(view).toMatchObject({
      kind: "evidence-json",
      coverage: { exhausted: true },
    });
    expect(JSON.parse((view as { text: string }).text)).toEqual(parent);
  }
});

it("reads a summary's parent views through the summary's own evidence_id", async () => {
  const { client, session } = await connect();
  const parent = analysisViewJavaScriptEvidence(
    analysisViewJavaScriptAnalysisWithSource(),
  );
  expect(session.recordEvidence(parent).ok).toBe(true);
  const read = (source: unknown, view: unknown) =>
    client.callTool({
      name: "inspect_analysis_view",
      arguments: { source, view },
    });
  const evidence = (response: Awaited<ReturnType<typeof read>>) => {
    expect(response.isError, JSON.stringify(response.content)).not.toBe(true);
    return parseEvidence(response.structuredContent);
  };
  const retained = (id: string) => ({
    kind: "retained-evidence",
    evidence_id: id,
  });
  const summary = evidence(
    await read(retained(parent.evidence_id), { kind: "summary" }),
  );
  expect(summary.normalized_result).toMatchObject({
    kind: "summary",
    parent_evidence_id: parent.evidence_id,
  });
  const modules = {
    kind: "javascript",
    collection: "modules",
    projection: "references",
    where: { path: "renderer.js" },
    limit: 1,
  };
  const direct = evidence(await read(retained(parent.evidence_id), modules));
  for (const source of [
    retained(summary.evidence_id),
    { kind: "inline", evidence: summary },
  ]) {
    const view = evidence(await read(source, modules));
    expect(view.evidence_links).toEqual([parent.evidence_id]);
    expect(view.normalized_result).toEqual(direct.normalized_result);
  }
  const { toolDefinition } = await advertisedMcpToolSchemas(
    client,
    "inspect_analysis_view",
    schemaValidation.assertions,
  );
  const imports = evidence(
    await client.callTool(
      {
        name: "inspect_analysis_view",
        arguments: {
          source: retained(summary.evidence_id),
          view: {
            ...modules,
            where: { imports_node_id: "jag_node_" + "f".repeat(64) },
          },
        },
      },
      { toolDefinition },
    ),
  );
  expect(imports.normalized_result).toMatchObject({
    kind: "javascript",
    rows: [],
    coverage: { total: 0, exhausted: true },
  });
  const page = evidence(
    await read(retained(summary.evidence_id), { kind: "evidence-json" }),
  );
  expect(
    JSON.parse((page.normalized_result as { readonly text: string }).text),
  ).toEqual(summary);

  const root = await createTestTempDirectory("rea-summary-bundle-mcp-");
  const bundle = join(root, "bundle.json");
  await writeFile(
    bundle,
    JSON.stringify(createEvidenceBundle([parent, summary])),
  );
  const { client: other } = await connect();
  const fromFile = (view: unknown) =>
    other.callTool({
      name: "inspect_analysis_view",
      arguments: {
        source: {
          kind: "evidence-file",
          path: bundle,
          evidence_id: summary.evidence_id,
        },
        view,
      },
    });
  const bundled = evidence(await fromFile(modules));
  expect(bundled.evidence_links).toEqual([parent.evidence_id]);
  expect(bundled.normalized_result).toEqual(direct.normalized_result);
  const bundledPage = evidence(await fromFile({ kind: "evidence-json" }));
  expect(
    JSON.parse(
      (bundledPage.normalized_result as { readonly text: string }).text,
    ),
  ).toEqual(summary);

  const summaryOnly = join(root, "summary.json");
  await writeFile(summaryOnly, JSON.stringify(createEvidenceBundle([summary])));
  const summaryFile = {
    kind: "evidence-file",
    path: summaryOnly,
    evidence_id: summary.evidence_id,
  };
  const retainedParent = evidence(await read(summaryFile, modules));
  expect(retainedParent.evidence_links).toEqual([parent.evidence_id]);
  expect(retainedParent.normalized_result).toEqual(direct.normalized_result);
  const missingParent = await other.callTool({
    name: "inspect_analysis_view",
    arguments: { source: summaryFile, view: modules },
  });
  expect(parseMcpToolError(missingParent)).toMatchObject({
    error: {
      details: {
        reason: "missing",
        evidence_id: parent.evidence_id,
        diagnostics: { input_path: ["source"] },
      },
    },
  });

  const orphan = await other.callTool({
    name: "inspect_analysis_view",
    arguments: { source: { kind: "inline", evidence: summary }, view: modules },
  });
  expect(parseMcpToolError(orphan)).toMatchObject({
    error: {
      details: { reason: "missing", evidence_id: parent.evidence_id },
    },
  });
});

it("reads all JSON pages from retained Evidence without spending investigation storage", async () => {
  const parent = createEvidence(
    {
      path: "/fixtures/large.bin",
      format: "raw-binary",
      sha256: "a".repeat(64),
    },
    { id: "fixture", name: "Fixture", version: "1" },
    {
      operation: "paging_fixture",
      parameters: {},
      result: { text: "x".repeat(512 * 1024) },
    },
  );
  const baseline = new InvestigationRecords();
  expect(baseline.recordEvidence(parent).ok).toBe(true);
  const records = new InvestigationRecords({
    maximumRepresentationBytes:
      baseline.statistics().retainedRepresentationBytes + 130_000,
  });
  const session = new BinarySession(
    SessionProviderRouter.selectable(new AnalysisProviderRegistry([]), []),
    records,
  );
  const { client } = await createApplicationMcpHarness({
    session,
    testDelivery: "budgeted",
    serverOptions: { environment: {} },
  });
  expect(session.recordEvidence(parent).ok).toBe(true);
  const source = { kind: "retained-evidence", evidence_id: parent.evidence_id };
  const read = (offset: number, retainPage?: boolean) =>
    client.callTool({
      name: "inspect_analysis_view",
      arguments: {
        source,
        view: { kind: "evidence-json", offset },
        ...(retainPage === undefined ? {} : { retain_page: retainPage }),
      },
    });
  const page = (result: Awaited<ReturnType<typeof read>>) => {
    expect(
      result.isError,
      JSON.stringify(result.content).slice(0, 1000),
    ).not.toBe(true);
    const evidence = parseEvidence(result.structuredContent);
    const view = analysisViewResultSchema.parse(evidence.normalized_result);
    if (view.kind !== "evidence-json") throw new Error("Expected a JSON page");
    expect(view.parent_evidence_id).toBe(parent.evidence_id);
    return { evidence, view };
  };

  const before = records.statistics();
  for (const args of [
    {
      source: { kind: "inline", evidence: parent },
      view: { kind: "evidence-json" },
    },
    {
      source: { kind: "evidence-file", path: "/fixtures/unused.json" },
      view: { kind: "evidence-json" },
    },
    { source, view: { kind: "summary" } },
  ]) {
    const rejected = await client.callTool({
      name: "inspect_analysis_view",
      arguments: { ...args, retain_page: false },
    });
    expect(parseMcpToolError(rejected).error).toMatchObject({
      code: "invalid_request",
    });
    expect(records.statistics()).toEqual(before);
  }
  const saved = page(await read(0, true));
  expect(session.evidenceById(saved.evidence.evidence_id)).toBeDefined();
  const retained = records.statistics();
  const next = saved.view.coverage.next_offset;
  if (next === null) throw new Error("Expected more than one JSON page");
  expect(parseMcpToolError(await read(next)).error.code).toBe(
    "resource_constraint",
  );

  const recovery = agentBudgetDelivery({
    operation: parent.operation,
    evidenceId: parent.evidence_id,
    completeBytes: 512 * 1024,
    budget: { bytes: 128 * 1024, source: "runtime" },
    recovery: { kind: "session" },
  }).next;
  if (recovery === undefined) throw new Error("Expected a recovery call");
  expect(recovery.arguments.retain_page).toBe(false);

  let offset: number | null = 0;
  const chunks: string[] = [];
  do {
    const { evidence, view } = page(
      await client.callTool({
        name: recovery.operation,
        arguments: {
          ...recovery.arguments,
          view: { ...recovery.arguments.view, offset },
        },
      }),
    );
    if (offset === 0)
      expect(evidence.evidence_id).toBe(saved.evidence.evidence_id);
    else expect(session.evidenceById(evidence.evidence_id)).toBeUndefined();
    chunks.push(view.text);
    expect(view.coverage.next_offset ?? Infinity).toBeGreaterThan(offset);
    offset = view.coverage.next_offset;
  } while (offset !== null);
  expect(chunks.join("")).toBe(JSON.stringify(parent));
  expect(records.statistics()).toEqual(retained);
});

it("advertises typed module references and preserves portable/retained Evidence parity", async () => {
  const { client, session } = await connect();
  const parent = analysisViewJavaScriptEvidence(
    analysisViewJavaScriptAnalysisWithSource(),
  );
  const recorded = session.recordEvidence(parent);
  if (!recorded.ok) throw recorded.error;
  const {
    ajv,
    canonicalInputSchema: inputSchema,
    toolDefinition,
  } = await advertisedMcpToolSchemas(
    client,
    "inspect_analysis_view",
    schemaValidation.assertions,
  );
  const view = {
    kind: "javascript",
    collection: "modules",
    projection: "references",
    where: { path: "renderer.js" },
    limit: 1,
  };
  const outputs = [];
  for (const source of [
    { kind: "inline", evidence: parent },
    { kind: "retained-evidence", evidence_id: parent.evidence_id },
  ]) {
    expect(ajv.validate(inputSchema, { source, view })).toBe(true);
    expect(
      ajv.validate(inputSchema, {
        source,
        view: { ...view, where: { glob: "*" } },
      }),
    ).toBe(false);
    const response = await client.callTool(
      { name: "inspect_analysis_view", arguments: { source, view } },
      { toolDefinition },
    );
    expect(response.isError).not.toBe(true);
    const evidence = parseEvidence(response.structuredContent);
    expect(evidence).toMatchObject({
      evidence_links: [parent.evidence_id],
      normalized_result: {
        kind: "javascript",
        rows: [
          {
            path: "renderer.js",
            identity: expect.any(Object),
            basis: expect.any(Array),
          },
        ],
        coverage: { exhausted: true },
      },
    });
    expect(session.evidenceById(evidence.evidence_id)).toEqual(evidence);
    outputs.push(evidence.normalized_result);
  }
  expect(outputs[0]).toEqual(outputs[1]);
});

it("projects opted-in query names identically from retained and portable MCP Evidence", async () => {
  const { client, session } = await connect();
  const capture = analysisViewCaptureFixture();
  capture.records = capture.records.slice(0, 2);
  capture.total_records = 2;
  capture.records.forEach((record, index) => {
    record.reported = {
      request: {
        method: "GET",
        url:
          index === 0
            ? "https://api.test/products?a+b=one&a%2Bb=two&=three&a+b=four"
            : "https://api.test/products?a+b=five&snow=six#ignored",
      },
    };
  });
  const parent = analysisViewCaptureEvidence(capture);
  const retained = session.recordEvidence(parent);
  if (!retained.ok) throw retained.error;
  const outputs = [];
  for (const source of [
    { kind: "inline", evidence: parent },
    { kind: "retained-evidence", evidence_id: parent.evidence_id },
  ]) {
    const response = await client.callTool({
      name: "inspect_analysis_view",
      arguments: {
        source,
        view: { kind: "api-surface", include_query_parameter_names: true },
      },
    });
    expect(response.isError).not.toBe(true);
    const evidence = parseEvidence(response.structuredContent);
    expect(evidence.normalized_result).toMatchObject({
      parent_evidence_id: parent.evidence_id,
      groups: [
        {
          query_parameter_names: [
            { name: "", record_ordinals: [0] },
            { name: "a b", record_ordinals: [0, 1] },
            { name: "a+b", record_ordinals: [0] },
            { name: "snow", record_ordinals: [1] },
          ],
        },
      ],
    });
    outputs.push(evidence.normalized_result);
  }
  expect(outputs[0]).toEqual(outputs[1]);
});

it("discovers an oversized native dossier by exact metadata and reads its retained view", async () => {
  const { client, session } = await connect();
  const { tools } = await client.listTools();
  expect(tools.some((tool) => tool.name === "inspect_analysis_view")).toBe(
    true,
  );
  const discovery = tools.find((tool) => tool.name === "get_evidence_bundle");
  expect(discovery?.description).toContain(
    "procedure_address matches only analyze_function and annotate_native_function. Copy native_dossier.procedure_address exactly.",
  );
  const provider = { id: "ghidra", name: "Ghidra", version: "12.1.4" };
  const profile = createAnalysisProfile(provider, { language: "fixture" });
  const parent = createEvidence(
    { path: "/fixtures/large.exe", format: "pe", sha256: "a".repeat(64) },
    provider,
    {
      operation: "analyze_function",
      parameters: { procedure: "0x401000" },
      analysisProfile: profile,
      result: {
        ...jsonObjectSchema.parse(ghidraFunctionDossier()),
        pseudocode: "x".repeat(6 * 1024 * 1024),
      },
      rawResult: null,
    },
  );
  const other = createEvidence(
    { path: "/fixtures/other.exe", format: "pe", sha256: "b".repeat(64) },
    provider,
    {
      operation: "analyze_function",
      parameters: {},
      result: ghidraFunctionDossier(),
    },
  );
  for (const record of [parent, other]) {
    const retained = session.recordEvidence(record);
    if (!retained.ok) throw retained.error;
  }
  const summary = await client.callTool({
    name: "inspect_analysis_view",
    arguments: {
      source: { kind: "retained-evidence", evidence_id: parent.evidence_id },
      view: { kind: "summary" },
    },
  });
  expect(summary.isError, JSON.stringify(summary.content)).not.toBe(true);
  expect(
    toolContract("inspect_analysis_view").outputSchema.parse(
      summary.structuredContent,
    ).normalized_result,
  ).toMatchObject({
    kind: "summary",
    parent_evidence_id: parent.evidence_id,
    summary: {
      pseudocode: { available: true, code_units: 6 * 1024 * 1024 },
    },
  });
  const broad = await client.callTool({
    name: "get_evidence_bundle",
    arguments: {},
  });
  const broadError = parseMcpToolError(broad).error;
  expect(broadError.code).toBe("resource_constraint");
  expect(broadError.remediation?.action).toContain(
    "get_evidence_bundle and detail: summary",
  );
  expect(broadError.remediation?.action).toContain(
    "REA_MCP_MAX_RESPONSE_BYTES",
  );
  const response = await client.callTool({
    name: "get_evidence_bundle",
    arguments: {
      detail: "summary",
      filters: {
        operation: "analyze_function",
        target_sha256: "a".repeat(64),
        analysis_profile_digest: profile.digest,
        procedure_address: "0x401000",
      },
    },
  });
  expect(response.isError).not.toBe(true);
  const result = toolContract("get_evidence_bundle").outputSchema.parse(
    response.structuredContent,
  ).result;
  expect(result).toMatchObject({
    kind: "evidence-bundle-summary",
    total_retained_records: 3,
    matching_records: 1,
    records: [
      {
        evidence_id: parent.evidence_id,
        analysis_profile_digest: profile.digest,
        retention: "complete-record",
        native_dossier: { available: true, procedure_address: "0x401000" },
      },
    ],
  });
  expect(JSON.stringify(response)).not.toContain("pseudocode");
  expect(
    JSON.parse(response.content.find((c) => c.type === "text")?.text ?? "null"),
  ).toEqual(response.structuredContent);
  const page = await client.callTool({
    name: "inspect_analysis_view",
    arguments: {
      source: { kind: "retained-evidence", evidence_id: parent.evidence_id },
      view: { kind: "native", facet: "pseudocode", offset: 0, limit: 32 },
    },
  });
  expect(page.isError).not.toBe(true);
  expect(
    toolContract("inspect_analysis_view").outputSchema.parse(
      page.structuredContent,
    ).normalized_result,
  ).toMatchObject({
    item: { text: "x".repeat(32) },
    coverage: { total: 6 * 1024 * 1024, exhausted: false },
  });
  const empty = await client.callTool({
    name: "get_evidence_bundle",
    arguments: {
      detail: "summary",
      filters: { evidence_id: `ev_${"e".repeat(64)}` },
    },
  });
  expect(
    toolContract("get_evidence_bundle").outputSchema.parse(
      empty.structuredContent,
    ).result,
  ).toMatchObject({ matching_records: 0, records: [] });
  await client.ping();
  const invalid = await client.callTool({
    name: "get_evidence_bundle",
    arguments: { filters: { operation: "analyze_function" } },
  });
  expect(parseMcpToolError(invalid).error.code).toBe("invalid_request");
});

it("advertises exact schemas and projects one layout section from retained Evidence", async () => {
  const layout = analysisViewLayoutFixture();
  const service = new BinaryLayoutService(
    inspectionTestProvider(BINARY_LAYOUT_TEST_PROVIDER, () =>
      Promise.resolve(ok(layout)),
    ),
  );
  const { client, session } = await connect(service);
  const {
    ajv,
    canonicalInputSchema: inputSchema,
    toolDefinition,
  } = await advertisedMcpToolSchemas(
    client,
    "inspect_analysis_view",
    schemaValidation.assertions,
  );
  expect(
    ajv.validate(inputSchema, {
      source: { kind: "inline", evidence: analysisViewLayoutEvidence() },
      view: { kind: "summary" },
    }),
  ).toBe(true);
  expect(
    ajv.validate(inputSchema, {
      source: { kind: "inline", evidence: {} },
      view: { kind: "summary" },
    }),
  ).toBe(false);
  expect(
    ajv.validate(inputSchema, {
      source: {
        kind: "retained-evidence",
        evidence_id: `ev_${"a".repeat(64)}`,
      },
      view: { kind: "summary", approval: true },
    }),
  ).toBe(false);
  const inspected = await client.callTool({
    name: "inspect_binary_layout",
    arguments: { path: layout.artifact.path },
  });
  expect(inspected.isError).not.toBe(true);
  const parent = toolContract("inspect_binary_layout").outputSchema.parse(
    inspected.structuredContent,
  );
  const response = await client.callTool(
    {
      name: "inspect_analysis_view",
      arguments: {
        source: {
          kind: "retained-evidence",
          evidence_id: parent.evidence_id,
        },
        view: {
          kind: "item",
          collection: "sections",
          selector: { name: ".data" },
        },
      },
    },
    { toolDefinition },
  );
  expect(response.isError).not.toBe(true);
  const parsed = toolContract("inspect_analysis_view").outputSchema.parse(
    response.structuredContent,
  );
  expect(parsed.normalized_result).toMatchObject({
    kind: "item",
    parent_evidence_id: parent.evidence_id,
    item: { name: { display: ".data" } },
  });
  expect(session.evidenceById(parsed.evidence_id)).toEqual(
    parseEvidence(parsed),
  );
});

it("cancels a cold retained binary layout symbol name index and rebuilds it on retry", async () => {
  const layout = analysisViewLayoutFixture();
  const exemplar = layout.symbols[0]!;
  layout.symbols = Array.from({ length: 520 }, (_, index) => {
    const display = `cancel-symbol-${index}`;
    const offset = `0x${(512 + index * 32).toString(16)}`;
    const location = {
      offset,
      bytes: `0x${(display.length + 1).toString(16)}`,
    };
    return {
      ...exemplar,
      entry_index: index,
      name_offset: offset,
      location,
      name: {
        display,
        bytes_base64: Buffer.from(display).toString("base64"),
        location,
        unknown_reason: null,
      },
    };
  });
  layout.artifact.bytes = 512 + layout.symbols.length * 32;
  const { client, session } = await connect();
  const parent = analysisViewLayoutEvidence(layout);
  expect(session.recordEvidence(parent).ok).toBe(true);
  const source = { kind: "retained-evidence", evidence_id: parent.evidence_id };
  const warm = await client.callTool({
    name: "inspect_analysis_view",
    arguments: { source, view: { kind: "summary" } },
  });
  expect(warm.isError).not.toBe(true);
  const recordIds = () =>
    session.recordsForAnalysis().map(({ evidence_id }) => evidence_id);
  const originalRecords = recordIds();

  const controller = new AbortController();
  const reason = new Error("cancel retained symbol name index");
  const queued = phaseArrival();
  const observed = observeToolCall("inspect_analysis_view", { kind: "none" });
  const keys = new Set(
    layout.symbols.map((symbol) => symbol.name.bytes_base64),
  );
  const set = Map.prototype.set;
  let rowsIndexed = 0;
  const indexed = vi.spyOn(Map.prototype, "set").mockImplementation(function (
    this: Map<unknown, unknown>,
    key: unknown,
    value: unknown,
  ) {
    if (
      typeof key === "string" &&
      keys.has(key) &&
      Array.isArray(value) &&
      typeof value[0] === "number" &&
      ++rowsIndexed === 1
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

  const symbol = layout.symbols.at(-1)!;
  const request = {
    name: "inspect_analysis_view",
    arguments: {
      source,
      view: {
        kind: "item",
        collection: "symbols",
        selector: { name: symbol.name.display },
      },
    },
  };
  const pending = client.callTool(request, { signal: controller.signal }).then(
    () => "fulfilled",
    (error: unknown) => error,
  );
  await queued.reached(pending, "cancel during retained symbol name indexing");
  expect(await pending).toMatchObject({
    code: "REQUEST_TIMEOUT",
    message: expect.stringContaining(reason.message),
  });
  await observed.settled(
    new Promise<never>(() => undefined),
    "symbol index cancellation",
  );
  observed.restore();
  const interruptedRows = rowsIndexed;
  expect.soft(interruptedRows).toBeLessThan(layout.symbols.length);
  expect.soft(observed.replies).toEqual([]);
  expect(recordIds()).toEqual(originalRecords);
  expect(session.evidenceForAnalysis(parent.evidence_id)).toBeDefined();
  await expect(client.ping()).resolves.toEqual({});

  for (let attempt = 0; attempt < 2; attempt++) {
    const reply = await client.callTool(request);
    expect(reply.isError).not.toBe(true);
    expect(
      parseEvidence(reply.structuredContent).normalized_result,
    ).toMatchObject({
      kind: "item",
      parent_evidence_id: parent.evidence_id,
      item: symbol,
    });
    expect(rowsIndexed - interruptedRows).toBe(layout.symbols.length);
  }
  indexed.mockRestore();
});

it("points omitted inline messages to the caller's parent without promising session recovery", async () => {
  const { client, session } = await connect();
  const messages = Array.from(
    { length: 65 },
    (_, index) => `Limitation ${String(index).padStart(2, "0")}`,
  ).concat("z".repeat(300_000));
  const parent = analysisViewLayoutEvidence({
    ...analysisViewLayoutFixture(),
    limitations: messages,
  });
  expect(session.evidenceById(parent.evidence_id)).toBeUndefined();
  const response = await client.callTool({
    name: "inspect_analysis_view",
    arguments: {
      source: { kind: "inline", evidence: parent },
      view: { kind: "summary" },
    },
  });
  expect(response.isError).not.toBe(true);
  const view = toolContract("inspect_analysis_view").outputSchema.parse(
    response.structuredContent,
  );
  const projected = z
    .object({ limitations: z.array(z.string()) })
    .parse(view.normalized_result);
  expect(projected.limitations).toEqual([
    ...messages.slice(0, 65),
    `1 additional limitations omitted from this view; consult source parent Evidence ${parent.evidence_id} for the complete list (the caller-supplied record, or its retaining session).`,
  ]);
  expect(session.evidenceById(parent.evidence_id)).toBeUndefined();
  expect(session.evidenceById(view.evidence_id)).toEqual(parseEvidence(view));
});

it("reports a tampered inline Evidence ID at its full MCP source path", async () => {
  const { client } = await connect();
  const parent = analysisViewLayoutEvidence();
  const response = await client.callTool({
    name: "inspect_analysis_view",
    arguments: {
      source: {
        kind: "inline",
        evidence: { ...parent, evidence_id: `ev_${"0".repeat(64)}` },
      },
      view: { kind: "summary" },
    },
  });

  expect(parseMcpToolError(response).error).toMatchObject({
    code: "invalid_request",
    category: "invalid_input",
    details: {
      issues: [
        {
          path: ["source", "evidence", "evidence_id"],
          reason: "invalid_value",
          message: expect.stringMatching(/semantic identifier.*not match/iu),
        },
      ],
    },
  });
});

it("reports empty retained layout selectors without index bounds", async () => {
  const { client, session } = await connect();
  const parent = analysisViewLayoutEvidence(binaryLayoutFixture());
  expect(session.recordEvidence(parent).ok).toBe(true);
  for (const collection of ["sections", "symbols"] as const) {
    const response = await client.callTool({
      name: "inspect_analysis_view",
      arguments: {
        source: { kind: "retained-evidence", evidence_id: parent.evidence_id },
        view: { kind: "item", collection, selector: { index: 0 } },
      },
    });
    const error = parseMcpToolError(response).error;
    expect(error).toMatchObject({
      code: "invalid_request",
      details: {
        issues: [
          {
            path: ["view", "selector", "index"],
            reason: "invalid_value",
            message: expect.stringContaining(`No retained ${collection}`),
          },
        ],
      },
    });
    expect(error.details).not.toHaveProperty("issues.0.minimum");
    expect(error.details).not.toHaveProperty("issues.0.maximum");
  }
  expect(session.evidenceById(parent.evidence_id)).toEqual(
    parseEvidence(parent),
  );
});

it("locates malformed PCAP results within inline and retained view sources", async () => {
  const { client, session } = await connect();
  const cases = [
    { result: {}, path: ["target"], reason: "missing_argument" },
    { result: { target: false }, path: ["target"], reason: "invalid_type" },
    {
      result: { target: { sha256: "c".repeat(64), bytes: 24 } },
      path: ["target", "path"],
      reason: "missing_argument",
    },
  ] as const;
  for (const { result, path, reason } of cases) {
    const evidence = createEvidence(
      {
        path: "/recordings/input.pcap",
        format: "file",
        sha256: "c".repeat(64),
      },
      { id: "fixture", name: "Fixture", version: "1" },
      {
        operation: "inspect_pcap_capture",
        parameters: { path: "/recordings/input.pcap" },
        result,
        authority: "historical-reference",
      },
    );
    const recorded = session.recordEvidence(evidence);
    if (!recorded.ok) throw recorded.error;
    for (const source of [
      { kind: "inline", evidence },
      { kind: "retained-evidence", evidence_id: evidence.evidence_id },
    ]) {
      const response = await client.callTool({
        name: "inspect_analysis_view",
        arguments: { source, view: { kind: "summary" } },
      });
      expect(parseMcpToolError(response).error).toMatchObject({
        code: "invalid_request",
        details: {
          issues: expect.arrayContaining([
            expect.objectContaining({
              path: ["source", "normalized_result", ...path],
              reason,
            }),
          ]),
        },
      });
    }
  }
});

it("rejects self-contained WASM and EVM Evidence views when the subject format differs", async () => {
  const { client } = await connect();
  const wasm = wasmArtifactFixture();
  const evm = evmInterfaceFixture();
  const cases = [
    {
      evidence: createEvidence(
        {
          path: wasm.artifact.path,
          format: "elf",
          sha256: wasm.artifact.sha256,
        },
        { id: "fixture-wabt", name: "WABT", version: "1" },
        {
          operation: "inspect_wasm_artifact",
          parameters: { path: wasm.artifact.path },
          result: wasm,
        },
      ),
    },
    {
      evidence: createEvidence(
        {
          path: evm.artifact.path,
          format: "elf",
          sha256: evm.artifact.sha256,
        },
        { id: "fixture-evm", name: "EVMole", version: "1" },
        {
          operation: "inspect_evm_interface",
          parameters: { path: evm.artifact.path, encoding: "hex" },
          result: evm,
        },
      ),
    },
  ] as const;

  for (const { evidence } of cases) {
    const response = await client.callTool({
      name: "inspect_analysis_view",
      arguments: {
        source: { kind: "inline", evidence },
        view: { kind: "summary" },
      },
    });
    expect(parseMcpToolError(response).error).toMatchObject({
      code: "invalid_request",
      details: {
        issues: [
          expect.objectContaining({
            path: ["source", "subject"],
            reason: "invalid_value",
          }),
        ],
      },
    });
  }
});

it("admits portable captures before SDK Evidence parsing and preserves capture caveats", async () => {
  const { client } = await connect(undefined, undefined, 524_288);
  const dense = analysisViewCaptureEvidence(analysisViewObjectDenseCapture());
  const refused = await client.callTool({
    name: "inspect_analysis_view",
    arguments: {
      source: { kind: "inline", evidence: dense },
      view: { kind: "api-surface" },
    },
  });
  expect(parseMcpToolError(refused).error).toMatchObject({
    code: "resource_constraint",
    details: { resource: "memory" },
  });
  await client.ping();

  const capture = analysisViewCaptureFixture();
  capture.records = capture.records.slice(0, 1);
  capture.total_records = 1;
  const caveat = "Producer omitted exchanges before capture startup.";
  capture.limitations = [caveat, caveat];
  capture.records[0]!.reported = {
    request: { method: "GET", url: "https://api.test/a" },
    response: { status: 200, content: { mimeType: "\u00a0text/plain\u00a0" } },
  };
  const parent = analysisViewCaptureEvidence(capture);
  expect(parent.limitations).not.toContain(caveat);
  const response = await client.callTool({
    name: "inspect_analysis_view",
    arguments: {
      source: { kind: "inline", evidence: parent },
      view: { kind: "api-surface" },
    },
  });
  const result = parseEvidence(response.structuredContent);
  expect(result.limitations.filter((value) => value === caveat)).toEqual([
    caveat,
  ]);
  expect(result.normalized_result).toMatchObject({
    groups: [{ content_types: [], flags: ["single-sample"] }],
    limitations: expect.arrayContaining([caveat]),
    unknowns: [expect.stringMatching(/unavailable status or content type/iu)],
  });
});

it("rejects inconsistent portable coverage and accepts caller-ordered ordinal subsets", async () => {
  const { client } = await connect();
  for (const [total, ordinals] of [
    [0, [0]],
    [2, [0, 0]],
    [2, [2]],
  ] as const) {
    const capture = analysisViewCaptureFixture();
    capture.total_records = total;
    capture.records = ordinals.map((ordinal) => ({
      ...capture.records[0]!,
      ordinal,
    }));
    const response = await client.callTool({
      name: "inspect_analysis_view",
      arguments: {
        source: {
          kind: "inline",
          evidence: analysisViewCaptureEvidence(capture),
        },
        view: { kind: "api-surface" },
      },
    });
    expect(parseMcpToolError(response).error.code).toBe("invalid_request");
  }
  const capture = analysisViewCaptureFixture();
  capture.records = [capture.records[8]!, capture.records[1]!];
  const response = await client.callTool({
    name: "inspect_analysis_view",
    arguments: {
      source: {
        kind: "inline",
        evidence: analysisViewCaptureEvidence(capture),
      },
      view: { kind: "api-surface" },
    },
  });
  expect(
    parseEvidence(response.structuredContent).normalized_result,
  ).toMatchObject({
    records: { examined: 2, total: 15 },
    limitations: expect.arrayContaining([
      "Parent contains an ordinal subset; the surface covers only retained records.",
    ]),
  });
});

it("delivers a bounded native dossier view over MCP without a Ghidra provider or lost connection", async () => {
  const { client, session } = await connect();
  const original = functionDossierSchema.parse(ghidraFunctionDossier());
  const parent = createEvidence(
    {
      path: "/fixtures/oversized-native.exe",
      format: "pe",
      sha256: "b".repeat(64),
    },
    { id: "ghidra", name: "Ghidra", version: "12.1.4" },
    {
      operation: "analyze_function",
      parameters: { address: "0x401000" },
      result: { ...original, pseudocode: "X".repeat(11 * 1024 * 1024) },
    },
  );
  expect(session.recordEvidence(parent).ok).toBe(true);
  const advertised = (await client.listTools()).tools.find(
    (tool) => tool.name === "inspect_analysis_view",
  );
  if (advertised === undefined) throw new Error("missing view schemas");
  const ajv = schemaValidation.assertions;
  const inputSchema = canonicalInputSchema(advertised.name);
  const outputSchema: Record<string, unknown> = canonicalOutputSchema(
    advertised.name,
  );
  const arguments_ = {
    source: { kind: "retained-evidence", evidence_id: parent.evidence_id },
    view: { kind: "native", facet: "pseudocode", offset: 0, limit: 500 },
  };
  expect(ajv.validateSchema(inputSchema)).toBe(true);
  expect(ajv.validateSchema(outputSchema)).toBe(true);
  expect(
    ajv.validate(inputSchema, arguments_),
    JSON.stringify(ajv.errors),
  ).toBe(true);
  const response = await client.callTool(
    { name: "inspect_analysis_view", arguments: arguments_ },
    { toolDefinition: withCanonicalOutputSchema(advertised) },
  );
  expect(response.isError).not.toBe(true);
  const parsed = toolContract("inspect_analysis_view").outputSchema.parse(
    response.structuredContent,
  );
  expect(parsed.normalized_result).toMatchObject({
    kind: "native",
    parent_evidence_id: parent.evidence_id,
    procedure_address: "0x401000",
    coverage: { examined: 500, next_offset: 500, total: 11 * 1024 * 1024 },
  });
  expect(parsed.evidence_links).toEqual([parent.evidence_id]);
  expect(parsed.locations).toEqual([
    { kind: "artifact-path", path: "/fixtures/oversized-native.exe" },
    { kind: "address", address: "0x401000" },
  ]);
  expect(JSON.stringify(response.structuredContent).length).toBeLessThan(12000);
  await client.ping();
});

it("retains an oversized selected observation and keeps subsequent views usable", async () => {
  const { client, session } = await connect();
  const analysis = analysisViewJavaScriptAnalysisWithSource();
  const original = analysis.graph.nodes[0];
  if (original === undefined) throw new Error("missing module");
  const source = "\0".repeat(1_000_000);
  const node = createJavaScriptApplicationNode({
    kind: original.kind,
    identity: original.identity,
    observations: original.observations.map((observation) => ({
      label: observation.label,
      properties: { ...observation.properties, source },
      evidence: observation.evidence,
    })),
  });
  const graph = createJavaScriptApplicationGraph({
    schema: "JavaScriptApplicationGraph",
    root_node_ids: [node.node_id],
    nodes: [node],
    edges: [],
    coverage: analysis.graph.coverage,
    limitations: analysis.graph.limitations,
  });
  const parent = analysisViewJavaScriptEvidence(
    analysisViewBindJavaScriptGraphs(analysis, graph),
  );
  expect(session.recordEvidence(parent).ok).toBe(true);
  const response = await client.callTool({
    name: "inspect_analysis_view",
    arguments: {
      source: { kind: "retained-evidence", evidence_id: parent.evidence_id },
      view: {
        kind: "item",
        collection: "modules",
        selector: { node_id: node.node_id },
      },
    },
  });
  expect(response.isError).toBe(true);
  const reference = z
    .object({
      error: z.object({
        details: z.object({
          reported_limits: z.object({
            evidence_reference: z.object({
              kind: z.literal("retained-evidence"),
              evidence_id: z.string(),
            }),
          }),
        }),
      }),
    })
    .parse(parseMcpToolError(response)).error.details
    .reported_limits.evidence_reference;
  expect(
    session.evidenceById(reference.evidence_id)?.normalized_result,
  ).toMatchObject({
    item: {
      observations: [
        expect.objectContaining({
          properties: expect.objectContaining({ source }),
        }),
      ],
    },
  });
  await client.ping();
  const summary = await client.callTool({
    name: "inspect_analysis_view",
    arguments: {
      source: { kind: "retained-evidence", evidence_id: parent.evidence_id },
      view: { kind: "summary" },
    },
  });
  expect(summary.isError).not.toBe(true);
});

it("retains an oversized native assembly row and permits a subsequent smaller view", async () => {
  const { client, session } = await connect();
  const row = "\0".repeat(1_000_000);
  const parent = createEvidence(
    { path: "/fixtures/large-row.exe", format: "pe", sha256: "c".repeat(64) },
    { id: "ghidra", name: "Ghidra", version: "12.1.4" },
    {
      operation: "analyze_function",
      parameters: {},
      result: {
        ...functionDossierSchema.parse(ghidraFunctionDossier()),
        assembly: [row],
      },
    },
  );
  expect(session.recordEvidence(parent).ok).toBe(true);
  const source = { kind: "retained-evidence", evidence_id: parent.evidence_id };
  const response = await client.callTool({
    name: "inspect_analysis_view",
    arguments: {
      source,
      view: { kind: "native", facet: "assembly", offset: 0, limit: 1 },
    },
  });
  expect(response.isError).toBe(true);
  const error = z
    .object({
      error: z.object({
        details: z.object({
          reported_limits: z.object({
            evidence_reference: z.object({
              kind: z.literal("retained-evidence"),
              evidence_id: z.string(),
            }),
          }),
        }),
      }),
    })
    .parse(parseMcpToolError(response));
  const retained = session.evidenceById(
    error.error.details.reported_limits.evidence_reference.evidence_id,
  );
  expect(retained?.normalized_result).toMatchObject({
    item: [row],
    parent_evidence_id: parent.evidence_id,
  });
  const next = await client.callTool({
    name: "inspect_analysis_view",
    arguments: {
      source,
      view: { kind: "native", facet: "pseudocode", offset: 0, limit: 12 },
    },
  });
  expect(next.isError).not.toBe(true);
  expect(
    toolContract("inspect_analysis_view").outputSchema.parse(
      next.structuredContent,
    ).normalized_result,
  ).toMatchObject({
    item: { text: "int fixture_" },
    parent_evidence_id: parent.evidence_id,
  });
  await client.ping();
});

it("reads successive native source pages directly from a completed-result transport error", async () => {
  const pseudocode = "int fixture_add(int a, int b) { return a + b; }\n".repeat(
    150_000,
  );
  const harness = await connectGhidraMcp(
    "native-continuation",
    async (operation) => {
      if (operation !== "analyze_function")
        throw new Error(`Unexpected provider operation: ${operation}`);
      return ok({
        value: {
          ...functionDossierSchema.parse(ghidraFunctionDossier()),
          pseudocode,
        },
        limitations: [],
      });
    },
  );
  onTestFinished(() => harness.close());
  const { mcp: client, session, calls } = harness;
  const failed = await client.callTool({
    name: "analyze_function",
    arguments: { procedure: "0x401000", detail: "complete" },
  });
  expect(failed.isError).toBe(true);
  const limits = z
    .object({
      error: z.object({
        details: z.object({ reported_limits: jsonObjectSchema }),
      }),
    })
    .parse(parseMcpToolError(failed)).error.details.reported_limits;
  const reference = z
    .object({
      kind: z.literal("retained-evidence"),
      evidence_id: z.string(),
    })
    .parse(limits.evidence_reference);
  const parent = parseEvidence(session.evidenceById(reference.evidence_id));
  expect(parent.operation).toBe("analyze_function");
  expect(parent.parameters).toMatchObject({ procedure: "0x401000" });
  const call = z
    .object({
      name: z.literal("inspect_analysis_view"),
      arguments: toolContract("inspect_analysis_view").inputSchema,
    })
    .parse(limits.continuation);
  expect(call.arguments.source).toEqual({
    kind: "retained-evidence",
    evidence_id: parent.evidence_id,
  });
  const first = await client.callTool(call);
  expect(first.isError).not.toBe(true);
  const page = toolContract("inspect_analysis_view").outputSchema.parse(
    first.structuredContent,
  ).normalized_result;
  expect(page).toMatchObject({
    parent_evidence_id: parent.evidence_id,
    item: { text: pseudocode.slice(0, 64) },
    coverage: { examined: 64, next_offset: 64, exhausted: false },
  });
  expect(Buffer.byteLength(JSON.stringify(first))).toBeLessThan(
    STDIO_DEFAULT_MAX_BUFFER_SIZE,
  );
  if (page.coverage === null) throw new Error("Expected known coverage");
  const second = await client.callTool({
    name: call.name,
    arguments: {
      ...call.arguments,
      view: {
        kind: "native",
        facet: "pseudocode",
        offset: page.coverage.next_offset,
        limit: 64,
      },
    },
  });
  expect(second.isError).not.toBe(true);
  expect(
    toolContract("inspect_analysis_view").outputSchema.parse(
      second.structuredContent,
    ).normalized_result,
  ).toMatchObject({ item: { text: pseudocode.slice(64, 128) } });
  expect(
    session.evidenceById(parent.evidence_id)?.normalized_result,
  ).toMatchObject({ pseudocode });
  await client.ping();
  expect(calls).toEqual(["analyze_function"]);
});

it("returns matching JavaScript summaries without graph payloads from inline and retained sources", async () => {
  const { client, session } = await connect();
  const parent = analysisViewJavaScriptEvidence();
  expect(session.recordEvidence(parent).ok).toBe(true);
  const response = await client.callTool({
    name: "inspect_analysis_view",
    arguments: {
      source: {
        kind: "retained-evidence",
        evidence_id: parent.evidence_id,
      },
      view: { kind: "summary" },
    },
  });
  expect(response.isError).not.toBe(true);
  const parsed = toolContract("inspect_analysis_view").outputSchema.parse(
    response.structuredContent,
  );
  expect(parsed.normalized_result).toMatchObject({
    kind: "summary",
    parent_evidence_id: parent.evidence_id,
    parent_operation: "analyze_javascript_application",
    summary: { format: "directory" },
  });
  for (const field of ["graph", "semantic_graph"])
    expect(response.structuredContent).not.toHaveProperty(
      `normalized_result.summary.${field}`,
    );
  const inline = await client.callTool({
    name: "inspect_analysis_view",
    arguments: {
      source: { kind: "inline", evidence: parent },
      view: { kind: "summary" },
    },
  });
  expect(inline.isError).not.toBe(true);
  expect(inline.structuredContent).toEqual(response.structuredContent);
  const stale = await client.callTool({
    name: "inspect_analysis_view",
    arguments: {
      source: {
        kind: "retained-evidence",
        evidence_id: `ev_${"e".repeat(64)}`,
      },
      view: { kind: "summary" },
    },
  });
  expect(parseMcpToolError(stale)).toMatchObject({
    error: { details: { reason: "missing" } },
  });
});

it("accepts a transport-constraint retained reference as the view source", async () => {
  const { client, session } = await connect();
  const parent = analysisViewJavaScriptEvidence();
  expect(session.recordEvidence(parent).ok).toBe(true);
  const evidenceReference = {
    kind: "retained-evidence" as const,
    evidence_id: parent.evidence_id,
  };
  const response = await client.callTool({
    name: "inspect_analysis_view",
    arguments: {
      source: evidenceReference,
      view: {
        kind: "page",
        collection: "modules",
        offset: 0,
        limit: 8,
      },
    },
  });
  expect(response.isError).not.toBe(true);
  const parsed = toolContract("inspect_analysis_view").outputSchema.parse(
    response.structuredContent,
  );
  expect(parsed.normalized_result).toMatchObject({
    kind: "page",
    parent_evidence_id: parent.evidence_id,
    coverage: { exhausted: true },
  });
  if (parsed.normalized_result.kind !== "page")
    throw new Error("expected page view");
  expect(parsed.normalized_result.items).toEqual([
    {
      node_id: expect.any(String),
      kind: "javascript-asset",
      path: "renderer.js",
    },
  ]);
});

it("projects an actual HAR capture retained by the public MCP workflow", async () => {
  const root = await createTestTempDirectory("rea-surface-mcp-");
  const path = join(root, "surface.har");
  await writeFile(path, JSON.stringify(apiSurfaceHar()));
  const service = new WebNetworkCaptureService({
    inspect: async (input) => {
      const bytes = await readFile(input.capture_path);
      return ok({
        ...decodeHarCapture(bytes.toString("utf8"), input.sensitive_values),
        artifact: {
          path: input.capture_path,
          sha256: createHash("sha256").update(bytes).digest("hex"),
          bytes: bytes.length,
        },
        format: "har",
        runtime_attribution: "unknown",
        limitations: [],
      });
    },
  });
  const { client } = await connect(undefined, service);
  const captureResponse = await client.callTool({
    name: "inspect_web_network_capture",
    arguments: { capture_path: path, format: "har" },
  });
  expect(captureResponse.isError).not.toBe(true);
  const parent = parseEvidence(captureResponse.structuredContent);
  const response = await client.callTool({
    name: "inspect_analysis_view",
    arguments: {
      source: { kind: "retained-evidence", evidence_id: parent.evidence_id },
      view: { kind: "api-surface" },
    },
  });
  expect(response.isError).not.toBe(true);
  const evidence = parseEvidence(response.structuredContent);
  expect(evidence.confidence).toBe("inferred");
  expect(evidence.normalized_result).toMatchObject({
    records: { examined: 13, total: 13, excluded: 0 },
    coverage: { total: 12, exhausted: true },
    groups: expect.arrayContaining([
      expect.objectContaining({
        path_template: "/users/{numeric}",
        record_ordinals: [0, 1],
      }),
    ]),
  });
});

const PUBLISHED_EXAMPLES: readonly (readonly [
  name: string,
  example: {
    readonly input: {
      readonly source: { readonly evidence_id: string };
      readonly view: Record<string, unknown>;
    };
    readonly output: { readonly artifact: { readonly path: string } };
  },
  fixture: () => unknown,
])[] = [
  [
    "API surface",
    API_SURFACE_EXAMPLE,
    () => {
      const fixture = apiSurfaceHar();
      fixture.log.entries = fixture.log.entries.slice(0, 2);
      return fixture;
    },
  ],
  [
    "environment manifest",
    ENVIRONMENT_MANIFEST_EXAMPLE,
    () => {
      const fixture = environmentManifestHar();
      fixture.log.entries = [10, 20, 27].map(
        (index) => fixture.log.entries[index]!,
      );
      return fixture;
    },
  ],
];

it.each(PUBLISHED_EXAMPLES)(
  "reproduces the published %s example from decoded fixture bytes",
  async (_name, example, fixture) => {
    const bytes = Buffer.from(JSON.stringify(fixture()));
    const path = example.output.artifact.path;
    const service = new WebNetworkCaptureService({
      inspect: async () =>
        ok({
          ...decodeHarCapture(bytes.toString("utf8"), []),
          artifact: {
            path,
            sha256: createHash("sha256").update(bytes).digest("hex"),
            bytes: bytes.length,
          },
          format: "har",
          runtime_attribution: "unknown",
          limitations: [],
        }),
    });
    const { client } = await connect(undefined, service);
    const capture = await client.callTool({
      name: "inspect_web_network_capture",
      arguments: { capture_path: path, format: "har" },
    });
    expect(parseEvidence(capture.structuredContent).evidence_id).toBe(
      example.input.source.evidence_id,
    );
    const response = await client.callTool({
      name: "inspect_analysis_view",
      arguments: example.input,
    });
    expect(parseEvidence(response.structuredContent).normalized_result).toEqual(
      example.output,
    );
  },
);

it.each([false, true])(
  "keeps known chronology and unrelated facts with unknown delete completion %s through MCP",
  async (unknownCompletion) => {
    const { client, session } = await connect();
    const entry = (
      method: string,
      path: string,
      second: string,
      body: JsonValue,
      status = 200,
    ) => ({
      startedDateTime: `2026-10-20T09:00:${second}Z`,
      time: 0,
      request: { method, url: `http://app.example${path}` },
      response: {
        status,
        content: { mimeType: "application/json", text: JSON.stringify(body) },
      },
    });
    const { time: _readDuration, ...laterRead } = entry(
      "GET",
      "/api/settings",
      "02",
      { theme: "dark" },
    );
    const deletion = entry("DELETE", "/api/items/2", "03", "", 204);
    const { time: _deleteDuration, ...unknownDeletion } = deletion;
    const capture = environmentManifestCaptureFixture([
      entry("GET", "/api/settings", "00", { theme: "light" }),
      laterRead,
      entry("PATCH", "/api/settings", "01", { theme: "dark" }),
      entry("GET", "/api/health", "00.1", { healthy: true }),
      entry("GET", "/api/version", "00.2", { version: "1" }),
      entry("GET", "/api/items", "00.3", [{ id: 1 }, { id: 2 }]),
      entry("GET", "/api/items/2", "00.4", { id: 2 }),
      unknownCompletion ? unknownDeletion : deletion,
      entry("GET", "/api/items/2", "04", null, 404),
    ]);
    const parent = analysisViewCaptureEvidence(capture);
    const before = structuredClone(parent);
    expect(session.recordEvidence(parent).ok).toBe(true);
    const response = await client.callTool({
      name: "inspect_analysis_view",
      arguments: {
        source: { kind: "retained-evidence", evidence_id: parent.evidence_id },
        view: { kind: "environment-state" },
      },
    });
    expect(response.isError, JSON.stringify(response.content)).not.toBe(true);
    const state = analysisViewResultSchema.parse(
      parseEvidence(response.structuredContent).normalized_result,
    );
    expect(state).toMatchObject({
      kind: "environment-state",
      timeline: "recorded-start-time",
      documents: expect.arrayContaining([
        expect.objectContaining({
          path: "/api/settings",
          value: { theme: "light" },
        }),
        expect.objectContaining({
          path: "/api/health",
          value: { healthy: true },
        }),
        expect.objectContaining({
          path: "/api/version",
          value: { version: "1" },
        }),
      ]),
      writes: expect.arrayContaining([
        expect.objectContaining({
          tool: "delete_items_by_id",
          served: !unknownCompletion,
        }),
      ]),
      limitations: expect.arrayContaining([
        expect.stringMatching(
          /request duration.*completion.*overlap.*unknown/iu,
        ),
      ]),
    });
    expect(parent).toEqual(before);
    expect(session.evidenceById(parent.evidence_id)).toEqual(before);
  },
);

it("advertises unserved learned clock rules when a retained capture has no global clock", async () => {
  const { client, session } = await connect();
  const { toolDefinition } = await advertisedMcpToolSchemas(
    client,
    "inspect_analysis_view",
    schemaValidation.assertions,
  );
  const parents = [
    timedCaptureEvidence(BOOK_ROWS),
    timedCaptureEvidence([
      ...BOOK_ROWS,
      ["GET", "/api/health", { ready: true }, 200, undefined, -1],
    ]),
  ];
  const states = [];
  for (const parent of parents) {
    const original = structuredClone(parent);
    expect(session.recordEvidence(parent).ok).toBe(true);
    const response = await client.callTool(
      {
        name: "inspect_analysis_view",
        arguments: {
          source: {
            kind: "retained-evidence",
            evidence_id: parent.evidence_id,
          },
          view: { kind: "environment-state" },
        },
      },
      { toolDefinition },
    );
    expect(response.isError, JSON.stringify(response.content)).not.toBe(true);
    const state = analysisViewResultSchema.parse(
      parseEvidence(response.structuredContent).normalized_result,
    );
    if (state.kind !== "environment-state")
      throw new Error("Expected environment-state result");
    states.push(state);
    expect(parent).toEqual(original);
    expect(session.evidenceById(parent.evidence_id)).toEqual(original);
  }
  const [baseline, unknown] = states;
  if (baseline === undefined || unknown === undefined)
    throw new Error("Expected both clock controls");
  expect(baseline.write_clock).not.toBeNull();
  expect(unknown.write_clock).toBeNull();
  const clockPlans = baseline.writes.filter(
    (plan) =>
      plan.served &&
      plan.rules.some((rule) =>
        ["clock", "held-clock", "nested-clock"].includes(rule.rule),
      ),
  );
  expect(clockPlans.length).toBeGreaterThan(0);
  for (const plan of clockPlans)
    expect(
      unknown.writes.find((candidate) => candidate.tool === plan.tool),
    ).toEqual({ ...plan, served: false, reason: "unknown-clock" });
  const independent = baseline.writes.find(
    (plan) => plan.tool === "delete_books_by_id",
  );
  expect(independent).toMatchObject({ served: true });
  expect(unknown.writes).toContainEqual(independent);
});

it("advertises Mach-O pages whose selected facet owns their exact rows", async () => {
  const { client, session } = await connect();
  const { ajv, outputSchema, toolDefinition } = await advertisedMcpToolSchemas(
    client,
    "inspect_analysis_view",
    schemaValidation.assertions,
  );
  const coverage = <Row>(items: Row[]) => ({
    items,
    total: items.length,
    exhaustive: true,
    limitations: [],
  });
  const symbol = {
    name: "_entry",
    runtime_name: "entry",
    address: null,
    weak: null,
    reexport: null,
    source: null,
  };
  const report = inspectMachoSchema.parse({
    format: "mach-o",
    selected_architecture: { name: "arm64", container_file_offset: 0 },
    endian: "little",
    word_size: 64,
    file_type: "2",
    flags: [],
    uuid: null,
    entrypoints: coverage([{ file_offset: 64 }]),
    architectures: coverage([]),
    build_metadata: coverage([]),
    load_commands: coverage([]),
    dependencies: coverage([]),
    imports: coverage([
      {
        ...symbol,
        name: null,
        runtime_name: null,
        raw_name: "_entry+0x4",
        name_status: "ambiguous",
        addend: null,
      },
    ]),
    exports: coverage([symbol]),
    segments: coverage([]),
    encryption: coverage([
      {
        architecture: "arm64",
        cpu_type: 16777228,
        cpu_subtype: 0,
        container_file_offset: 0,
        size: 4096,
        status: "absent",
        reason: null,
        malformed_kind: null,
        commands: [],
        range: null,
      },
    ]),
    provenance: [],
    limitations: [],
  });
  const parent = createEvidence(
    { path: "/fixtures/tool", format: "mach-o", sha256: "a".repeat(64) },
    { id: "native", name: "Native fixture", version: "1" },
    {
      operation: "inspect_macho",
      parameters: {},
      result: report,
    },
  );
  const original = structuredClone(parent);
  expect(session.recordEvidence(parent).ok).toBe(true);
  for (const facet of [
    "entrypoints",
    "imports",
    "exports",
    "segments",
    "encryption",
  ] as const) {
    for (const offset of [0, 999]) {
      const response = await client.callTool(
        {
          name: "inspect_analysis_view",
          arguments: {
            source: {
              kind: "retained-evidence",
              evidence_id: parent.evidence_id,
            },
            view: { kind: "macho", facet, offset, limit: 64 },
          },
        },
        { toolDefinition },
      );
      expect(response.isError, JSON.stringify(response.content)).not.toBe(true);
      const delivered = parseEvidence(response.structuredContent);
      const page = analysisViewResultSchema.parse(delivered.normalized_result);
      if (page.kind !== "macho") throw new Error("Expected Mach-O page");
      expect(page.item).toEqual(report[facet].items.slice(offset, offset + 64));
      if (page.item.length > 0) {
        const mismatched = {
          ...delivered,
          normalized_result: {
            ...page,
            view: {
              ...page.view,
              facet: facet === "entrypoints" ? "exports" : "entrypoints",
            },
          },
        };
        expect(ajv.validate(outputSchema, mismatched)).toBe(false);
      }
      expect(
        ajv.validate(outputSchema, {
          ...delivered,
          normalized_result: {
            ...page,
            item: undefined,
          },
        }),
      ).toBe(false);
    }
  }
  expect(parent).toEqual(original);
  expect(session.evidenceById(parent.evidence_id)).toEqual(original);
});

it("extracts an environment state identically from retained, portable and file MCP Evidence", async () => {
  const { client, session } = await connect(undefined, undefined, 8_192);
  const {
    ajv,
    canonicalInputSchema: inputSchema,
    toolDefinition,
  } = await advertisedMcpToolSchemas(
    client,
    "inspect_analysis_view",
    schemaValidation.assertions,
  );
  const capture = environmentStateCaptureFixture();
  const parent = analysisViewCaptureEvidence(capture);
  expect(session.recordEvidence(parent).ok).toBe(true);
  const evidencePath = join(
    await createTestTempDirectory("rea-state-file-mcp-"),
    "capture.json",
  );
  await writeFile(evidencePath, JSON.stringify(parent));
  const view = {
    kind: "environment-state",
    template_rules: ["after-uid-literal", "opaque-token", "sibling-variance"],
  };
  const outputs = [];
  for (const source of [
    { kind: "inline", evidence: parent },
    { kind: "retained-evidence", evidence_id: parent.evidence_id },
    { kind: "evidence-file", path: evidencePath },
  ]) {
    expect(ajv.validate(inputSchema, { source, view })).toBe(true);
    const response = await client.callTool(
      {
        name: "inspect_analysis_view",
        arguments: { source, view },
      },
      { toolDefinition },
    );
    expect(response.isError).not.toBe(true);
    const evidence = parseEvidence(response.structuredContent);
    expect(evidence.confidence).toBe("inferred");
    expect(evidence.normalized_result).toMatchObject({
      kind: "environment-state",
      views: expect.arrayContaining([
        expect.objectContaining({
          tool: "get_folders_by_uid",
          shape: "item",
        }),
      ]),
    });
    expect(session.evidenceById(evidence.evidence_id)).toEqual(evidence);
    outputs.push(evidence.normalized_result);
  }
  expect(outputs[0]).toEqual(outputs[1]);
  expect(outputs[2]).toEqual(outputs[0]);
  const hidden = analysisViewCaptureEvidence(capture, 1);
  const refused = await client.callTool({
    name: "inspect_analysis_view",
    arguments: { source: { kind: "inline", evidence: hidden }, view },
  });
  const hiddenError = parseMcpToolError(refused).error;
  expect(hiddenError).toMatchObject({
    code: "unsupported_target",
    retry_class: "never",
    details: {
      failure_kind: "unsupported",
      format: "evidence",
      field: "sensitive_value_count",
    },
  });
  expect(JSON.stringify(refused)).not.toContain("probe folder");
  await client.ping();
});

it("reports environment coverage identically from retained, portable and file MCP Evidence", async () => {
  const { client, session } = await connect(undefined, undefined, 8_192);
  const {
    ajv,
    canonicalInputSchema: inputSchema,
    toolDefinition,
  } = await advertisedMcpToolSchemas(
    client,
    "inspect_analysis_view",
    schemaValidation.assertions,
  );
  const parent = analysisViewCaptureEvidence(environmentStateCaptureFixture());
  expect(session.recordEvidence(parent).ok).toBe(true);
  const evidencePath = join(
    await createTestTempDirectory("rea-coverage-file-mcp-"),
    "capture.json",
  );
  await writeFile(evidencePath, JSON.stringify(parent));
  const rules = ["after-uid-literal", "opaque-token", "sibling-variance"];
  const outputs = [];
  for (const source of [
    { kind: "inline", evidence: parent },
    { kind: "retained-evidence", evidence_id: parent.evidence_id },
    { kind: "evidence-file", path: evidencePath },
  ]) {
    const view = { kind: "environment-coverage", template_rules: rules };
    expect(ajv.validate(inputSchema, { source, view })).toBe(true);
    const response = await client.callTool(
      {
        name: "inspect_analysis_view",
        arguments: { source, view },
      },
      { toolDefinition },
    );
    expect(response.isError).not.toBe(true);
    const evidence = parseEvidence(response.structuredContent);
    expect(evidence.confidence).toBe("inferred");
    expect(evidence.normalized_result).toMatchObject({
      kind: "environment-coverage",
      reads: { state: expect.any(Number) },
      writes: { served: expect.any(Array), withheld: expect.any(Array) },
    });
    outputs.push(evidence.normalized_result);
  }
  expect(outputs[1]).toEqual(outputs[0]);
  expect(outputs[2]).toEqual(outputs[0]);
  await client.ping();
});

it("accounts for every safe HTTP method in environment state and coverage", async () => {
  const { client } = await connect();
  const { toolDefinition } = await advertisedMcpToolSchemas(
    client,
    "inspect_analysis_view",
    schemaValidation.assertions,
  );
  const entries = ["GET", "HEAD", "OPTIONS", "TRACE"].map((method) => ({
    request: { method, url: "https://sample.test/api/items" },
    response: {
      status: 200,
      content:
        method === "GET"
          ? {
              mimeType: "application/json",
              text: '{"items":[{"id":"a"}]}',
              size: 22,
            }
          : { mimeType: "application/json", size: 0 },
    },
  }));
  const parent = analysisViewCaptureEvidence(
    environmentManifestCaptureFixture(entries),
  );
  const results = [];
  for (const kind of [
    "environment-manifest",
    "environment-state",
    "environment-coverage",
  ]) {
    const response = await client.callTool(
      {
        name: "inspect_analysis_view",
        arguments: {
          source: { kind: "inline", evidence: parent },
          view: { kind, template_rules: [] },
        },
      },
      { toolDefinition },
    );
    expect(response.isError).not.toBe(true);
    results.push(parseEvidence(response.structuredContent).normalized_result);
  }
  expect(results[0]).toMatchObject({
    tools: expect.arrayContaining([
      expect.objectContaining({ method: "GET" }),
      expect.objectContaining({ method: "HEAD" }),
      expect.objectContaining({ method: "OPTIONS" }),
      expect.objectContaining({ method: "TRACE" }),
    ]),
  });
  expect(results[1]).toMatchObject({
    views: expect.arrayContaining([
      { tool: "head_items", shape: "recorded", reason: "method-replay" },
      { tool: "options_items", shape: "recorded", reason: "method-replay" },
      { tool: "trace_items", shape: "recorded", reason: "method-replay" },
    ]),
  });
  expect(results[2]).toMatchObject({
    reads: { state: 1, recorded: 3, recorded_reasons: { "method-replay": 3 } },
    writes: { served: [], withheld: [] },
    coverage: { examined: 4, total: 4, exhausted: true },
  });
});

it("projects an environment manifest identically from retained, portable and file MCP Evidence", async () => {
  const { client, session } = await connect(undefined, undefined, 8_192);
  const {
    ajv,
    canonicalInputSchema: inputSchema,
    toolDefinition,
  } = await advertisedMcpToolSchemas(
    client,
    "inspect_analysis_view",
    schemaValidation.assertions,
  );
  const har = environmentManifestHar();
  const request = har.log.entries.find(
    (entry) => entry.request.postData,
  )!.request;
  request.postData!.text =
    '{"__proto__":{"source":"recorded body value"},"constructor":"caller","name":1}';
  request.bodySize = Buffer.byteLength(request.postData!.text);
  const capture = environmentManifestCaptureFixture(har.log.entries);
  const parent = analysisViewCaptureEvidence(capture);
  expect(session.recordEvidence(parent).ok).toBe(true);
  const evidencePath = join(
    await createTestTempDirectory("rea-evidence-file-mcp-"),
    "capture.json",
  );
  await writeFile(evidencePath, JSON.stringify(parent));
  const view = {
    kind: "environment-manifest",
    template_rules: ["after-uid-literal", "opaque-token", "sibling-variance"],
  };
  const outputs = [];
  for (const source of [
    { kind: "inline", evidence: parent },
    { kind: "retained-evidence", evidence_id: parent.evidence_id },
    { kind: "evidence-file", path: evidencePath },
  ]) {
    expect(ajv.validate(inputSchema, { source, view })).toBe(true);
    expect(
      ajv.validate(inputSchema, {
        source,
        view: { ...view, template_rules: ["glob"] },
      }),
    ).toBe(false);
    const response = await client.callTool(
      {
        name: "inspect_analysis_view",
        arguments: { source, view },
      },
      { toolDefinition },
    );
    expect(response.isError).not.toBe(true);
    const evidence = parseEvidence(response.structuredContent);
    expect(evidence.confidence).toBe("inferred");
    expect(evidence.normalized_result).toMatchObject({
      kind: "environment-manifest",
      name: "grafana-example",
      templated_groups: 13,
      tools: expect.arrayContaining([
        expect.objectContaining({
          body_shape: {
            type: "object",
            properties: {
              ["__proto__"]: "object",
              constructor: "string",
              name: "number",
            },
          },
        }),
        expect.objectContaining({
          name: "get_plugins_settings_by_plugin_id",
          path_template: "/api/plugins/{plugin_id}/settings",
        }),
        expect.objectContaining({
          name: "get_folders_by_uid",
          path_template: "/api/folders/{uid}",
        }),
      ]),
    });
    expect(session.evidenceById(evidence.evidence_id)).toEqual(evidence);
    for (const value of [
      "probe folder",
      "Main Org",
      "JFIF",
      "console.log",
      "recorded body value",
    ])
      expect(JSON.stringify(response)).not.toContain(value);
    outputs.push(evidence.normalized_result);
  }
  expect(outputs[0]).toEqual(outputs[1]);
  expect(outputs[2]).toEqual(outputs[0]);
  const relative = await client.callTool({
    name: "inspect_analysis_view",
    arguments: {
      source: { kind: "evidence-file", path: "capture.json" },
      view,
    },
  });
  expect(parseMcpToolError(relative).error.code).toBe("invalid_request");
  await writeFile(evidencePath, JSON.stringify({ hello: 1 }));
  const invalidFile = await client.callTool({
    name: "inspect_analysis_view",
    arguments: { source: { kind: "evidence-file", path: evidencePath }, view },
  });
  expect(parseMcpToolError(invalidFile).error).toMatchObject({
    details: {
      path: evidencePath,
      reason: "wrong-kind",
      content_issues: expect.arrayContaining([
        {
          path: ["evidence_id"],
          reason: "missing_argument",
          expected: "string",
        },
      ]),
    },
  });
  const hidden = analysisViewCaptureEvidence(capture, 1);
  const refused = await client.callTool({
    name: "inspect_analysis_view",
    arguments: { source: { kind: "inline", evidence: hidden }, view },
  });
  const hiddenError = parseMcpToolError(refused).error;
  expect(hiddenError).toMatchObject({
    code: "unsupported_target",
    retry_class: "never",
    details: {
      failure_kind: "unsupported",
      format: "evidence",
      field: "sensitive_value_count",
    },
  });
  expect(JSON.stringify(refused)).toContain("sensitive_values_unretained");
  expect(JSON.stringify(refused)).not.toContain("/api/folders");
  await client.ping();
});

it("pages retained raw array rows without losing the parent and refuses an oversized row", async () => {
  const { client, session } = await connect();
  const rows = [
    { from_address: "0x10", to_address: "0x20", source: "fixups" },
    { from_address: "0x18", to_address: "0x20", source: "fixups" },
    { from_address: "0x20", name: "x".repeat(1024 * 1024) },
  ];
  const parent = createEvidence(
    { path: "/fixtures/raw-native", format: "mach-o", sha256: "e".repeat(64) },
    { id: "fixture", name: "Fixture", version: "1" },
    {
      operation: "xrefs",
      parameters: { address: "0x20" },
      result: ["0x10", "0x18", "0x20"],
      rawResult: { references: { pointers: rows } },
    },
  );
  expect(session.recordEvidence(parent).ok).toBe(true);
  const call = (offset: number, limit: number) =>
    client.callTool({
      name: "inspect_analysis_view",
      arguments: {
        source: { kind: "retained-evidence", evidence_id: parent.evidence_id },
        view: {
          kind: "recorded-array",
          path: ["references", "pointers"],
          offset,
          limit,
        },
      },
    });
  const first = await call(0, 10);
  expect(first.isError).not.toBe(true);
  const parsed = toolContract("inspect_analysis_view").outputSchema.parse(
    first.structuredContent,
  );
  expect(parsed.normalized_result).toMatchObject({
    kind: "recorded-array",
    parent_evidence_id: parent.evidence_id,
    source_provider: { id: "fixture", name: "Fixture", version: "1" },
    source_analysis_profile_digest: null,
    source_parameters: { address: "0x20" },
    limitations: expect.arrayContaining([
      expect.stringContaining(
        "excluded from the parent operation's normalized result",
      ),
    ]),
    rows: rows.slice(0, 2),
    coverage: { examined: 2, total: 3, next_offset: 2 },
  });
  expect(parsed.evidence_links).toEqual([parent.evidence_id]);
  const oversized = parseMcpToolError(await call(2, 1)).error;
  expect(oversized.code).toBe("resource_constraint");
  expect(oversized.remediation.action).toContain("1,048,576-byte");
  expect((await call(0, 1)).isError).not.toBe(true);
});

it("keeps recorded parameters until the first row actually exceeds the page allowance", async () => {
  const { client, session } = await connect();
  const parameters = { query: "q".repeat(1024) };
  const read = async (row: string, limit = 1) => {
    const parent = createEvidence(
      {
        path: "/fixtures/raw-native",
        format: "mach-o",
        sha256: "e".repeat(64),
      },
      { id: "fixture", name: "Fixture", version: "1" },
      {
        operation: "xrefs",
        parameters,
        result: ["0x10"],
        rawResult: { values: [row, "next"] },
      },
    );
    expect(session.recordEvidence(parent).ok).toBe(true);
    const response = await client.callTool({
      name: "inspect_analysis_view",
      arguments: {
        source: { kind: "retained-evidence", evidence_id: parent.evidence_id },
        view: { kind: "recorded-array", path: ["values"], offset: 0, limit },
      },
    });
    expect(response.isError).not.toBe(true);
    return toolContract("inspect_analysis_view").outputSchema.parse(
      response.structuredContent,
    ).normalized_result;
  };
  const overhead = Buffer.byteLength(JSON.stringify(await read("")));
  const row = "x".repeat(ANALYSIS_VIEW_PAGE_BYTES - overhead);
  const exact = await read(row, 2);
  expect(Buffer.byteLength(JSON.stringify(exact))).toBe(
    ANALYSIS_VIEW_PAGE_BYTES,
  );
  expect(exact).toMatchObject({
    source_parameters: parameters,
    rows: [row],
    coverage: { examined: 1, total: 2, next_offset: 1 },
  });
  expect(await read(row + "x")).toMatchObject({
    source_parameters: null,
    rows: [row + "x"],
    coverage: { examined: 1, total: 2, next_offset: 1 },
  });
});

it("directs oversized inline Evidence to a usable file source", async () => {
  const { client } = await connect(undefined, undefined, 32);
  const parent = analysisViewNativeEvidence();
  const view = { kind: "native", facet: "procedure", offset: 0, limit: 1 };
  const inline = await client.callTool({
    name: "inspect_analysis_view",
    arguments: { source: { kind: "inline", evidence: parent }, view },
  });
  const error = parseMcpToolError(inline).error;
  expect(error.code).toBe("resource_constraint");
  expect(error.remediation.action).toContain("evidence-file");

  const root = await createTestTempDirectory("rea-view-input-capacity-");
  const path = join(root, "evidence.json");
  await writeFile(path, JSON.stringify(parent));
  const fromFile = await client.callTool({
    name: "inspect_analysis_view",
    arguments: { source: { kind: "evidence-file", path }, view },
  });
  expect(fromFile.isError).not.toBe(true);
  const parsed = toolContract("inspect_analysis_view").outputSchema.parse(
    fromFile.structuredContent,
  );
  expect(parsed.normalized_result).toMatchObject({
    parent_evidence_id: parent.evidence_id,
  });
});

it.each([
  { queryBytes: 1024 * 1024, rowBytes: 0 },
  { queryBytes: 600_000, rowBytes: 600_000 },
])(
  "pages a recorded row when its parent parameters do not fit",
  async ({ queryBytes, rowBytes }) => {
    const { client, session } = await connect();
    const { toolDefinition } = await advertisedMcpToolSchemas(
      client,
      "inspect_analysis_view",
      schemaValidation.assertions,
    );
    const parent = createEvidence(
      {
        path: "/fixtures/large-context",
        format: "elf",
        sha256: "f".repeat(64),
      },
      { id: "fixture", name: "Fixture", version: "1" },
      {
        operation: "xrefs",
        parameters: { query: "x".repeat(queryBytes) },
        result: ["0x10"],
        rawResult: {
          values: [{ address: "0x10", data: "y".repeat(rowBytes) }],
        },
      },
    );
    expect(session.recordEvidence(parent).ok).toBe(true);
    const response = await client.callTool(
      {
        name: "inspect_analysis_view",
        arguments: {
          source: {
            kind: "retained-evidence",
            evidence_id: parent.evidence_id,
          },
          view: {
            kind: "recorded-array",
            path: ["values"],
            offset: 0,
            limit: 1,
          },
        },
      },
      { toolDefinition },
    );
    expect(response.isError).not.toBe(true);
    const parsed = toolContract("inspect_analysis_view").outputSchema.parse(
      response.structuredContent,
    );
    expect(parsed.normalized_result).toMatchObject({
      kind: "recorded-array",
      parent_evidence_id: parent.evidence_id,
      source_provider: { id: "fixture", name: "Fixture", version: "1" },
      source_parameters: null,
      limitations: expect.arrayContaining([
        expect.stringContaining("omitted to fit the page allowance"),
      ]),
      rows: [{ address: "0x10", data: "y".repeat(rowBytes) }],
    });
  },
);
