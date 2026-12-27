import { createHash } from "node:crypto";
import { expect, it, onTestFinished, vi } from "vitest";
import { parseEvidence } from "../../../src/domain/evidence.js";
import { uniffiLibrarySchema } from "../../../src/domain/native/uniffiLibrary.js";
import { isRecord } from "../../../src/kernel/isRecord.js";
import { ToolResultDelivery } from "../../../src/server/ToolResultDelivery.js";
import { createApplicationMcpHarness } from "../../fixtures/applicationMcpHarness.js";
import { elfExportImage } from "../../fixtures/binaryDiagnostics/nativeExports.js";
import { budgetedSummaryOf } from "../../fixtures/mcpClientProjection.js";
import { parseCancelledMcpDelivery } from "../../fixtures/mcpToolError.js";
import { createTestTempFile } from "../../fixtures/temporaryDirectory.js";
import { phaseArrival, settledCause } from "../../support/lifecycleHarness.js";
import {
  callStructured,
  successfulTool,
} from "../../support/mcp/mcpFixture.js";
import {
  observeToolCall,
  observeTrackedToolCall,
} from "../../support/mcpToolCallObserver.js";

it("stops projecting UniFFI callables when the MCP caller cancels", async () => {
  const names = Array.from({ length: 320 }, (_, index) => `marker${index}`);
  const symbols = new Set(
    names.map((name) => `uniffi_fixture_fn_func_${name}`),
  );
  const bytes = elfExportImage({
    symbols: [...symbols].map((name) => ({ name })),
  });
  const path = await createTestTempFile(
    "rea-uniffi-cancel-",
    "fixture.so",
    bytes,
  );
  const { client } = await createApplicationMcpHarness();
  const request = {
    name: "inspect_uniffi_library",
    arguments: { path, detail: "complete" },
  };
  const controller = new AbortController();
  const reason = new Error("cancel UniFFI callable projection");
  const queued = phaseArrival();
  const observed = observeToolCall(request.name, { kind: "none" });
  const delivery = vi.spyOn(
    ToolResultDelivery.prototype,
    "toPartialErrorToolResult",
  );
  const push = Array.prototype.push;
  const projected = new Set<string>();
  const scan = vi.spyOn(Array.prototype, "push").mockImplementation(function (
    this: unknown[],
    ...values: unknown[]
  ) {
    const item = values.length === 1 ? values[0] : undefined;
    if (
      isRecord(item) &&
      typeof item.symbol === "string" &&
      symbols.has(item.symbol) &&
      typeof item.name === "string" &&
      item.checksum === null
    ) {
      if (projected.size === 0) {
        setImmediate(() => controller.abort(reason));
        queued.arrive();
      }
      projected.add(item.symbol);
    }
    return Reflect.apply(push, this, values) as number;
  });
  const restore = () => {
    scan.mockRestore();
    delivery.mockRestore();
    observed.restore();
  };
  onTestFinished(() => {
    controller.abort();
    restore();
  });

  const pending = settledCause(
    client.callTool(request, { signal: controller.signal }),
  );
  await queued.reached(pending, reason.message);
  expect.soft(await pending).toMatchObject({
    code: "REQUEST_TIMEOUT",
    message: expect.stringContaining(reason.message),
  });
  await observed.settled(new Promise<never>(() => undefined), request.name);
  const [prepared] = delivery.mock.results;
  restore();
  expect.soft(projected.size).toBeLessThan(names.length);
  expect(observed.replies).toHaveLength(0);
  if (prepared?.type !== "return")
    throw new Error("Expected cancellation delivery");
  const error = parseCancelledMcpDelivery(await prepared.value);
  expect(error.details?.partial_observation).toEqual({
    kind: "file-snapshot-hash",
    path,
    sha256: createHash("sha256").update(bytes).digest("hex"),
    bytes: bytes.length,
  });
  await expect(client.ping()).resolves.toEqual({});

  const retry = parseEvidence(
    await callStructured(client, request.name, request.arguments),
  );
  const report = uniffiLibrarySchema.parse(retry.normalized_result);
  expect(report.coverage).toMatchObject({
    status: "complete",
    uniffi_exports: names.length,
  });
  expect(report.namespaces).toHaveLength(1);
  expect(report.namespaces[0]?.functions.map(({ name }) => name)).toEqual(
    names,
  );
});

it("stops validating retained UniFFI methods when MCP cancels a summary", async () => {
  const count = 768;
  const objects = Array.from({ length: count }, (_, index) => `object${index}`);
  const symbols = new Set(
    objects.map((name) => `uniffi_fixture_fn_method_${name}_run`),
  );
  const path = await createTestTempFile(
    "rea-uniffi-summary-cancel-",
    "fixture.so",
    elfExportImage({
      symbols: [
        ...objects.map((name) => ({ name: `uniffi_fixture_fn_free_${name}` })),
        ...[...symbols].map((name) => ({ name })),
      ],
    }),
  );
  const { client, server, session } = await createApplicationMcpHarness({
    testDelivery: "budgeted",
  });
  const parent = parseEvidence(
    await callStructured(client, "inspect_uniffi_library", {
      path,
      detail: "complete",
    }),
  );
  const report = uniffiLibrarySchema.parse(parent.normalized_result);
  expect(report.namespaces).toHaveLength(1);
  expect(report.namespaces[0]?.objects).toHaveLength(count);
  expect(
    new Set(
      report.namespaces[0]?.objects.flatMap(({ methods }) =>
        methods.map(({ symbol }) => symbol),
      ),
    ),
  ).toEqual(symbols);
  const request = {
    name: "inspect_analysis_view",
    arguments: {
      source: { kind: "retained-evidence", evidence_id: parent.evidence_id },
      view: { kind: "summary" },
    },
  };
  const controller = new AbortController();
  const reason = new Error("cancel retained UniFFI method validation");
  const queued = phaseArrival();
  const observed = observeTrackedToolCall(server, request.name);
  const visited = new Set<string>();
  const isArray = Array.isArray;
  const scan = vi
    .spyOn(Array, "isArray")
    .mockImplementation((value: unknown): value is unknown[] => {
      const array = isArray(value);
      const method: unknown =
        array && value.length === 1 ? value[0] : undefined;
      if (
        isRecord(method) &&
        typeof method.symbol === "string" &&
        symbols.has(method.symbol)
      ) {
        if (visited.size === 0) {
          setImmediate(() => controller.abort(reason));
          queued.arrive();
        }
        visited.add(method.symbol);
      }
      return array;
    });
  const restore = async () => {
    scan.mockRestore();
    await observed.restore();
  };
  onTestFinished(async () => {
    controller.abort();
    await restore();
  });
  const pending = settledCause(
    client.callTool(request, { signal: controller.signal }),
  );
  await queued.reached(pending, reason.message);
  expect.soft(await pending).toMatchObject({
    code: "REQUEST_TIMEOUT",
    message: expect.stringContaining(reason.message),
  });
  await observed.settled(reason.message);
  await restore();
  expect.soft(visited.size).toBeGreaterThan(0);
  expect.soft(visited.size).toBeLessThan(count);
  expect.soft(observed.replies).toEqual([]);
  expect(
    session
      .immutableEvidenceBundle()
      .records.map(({ evidence_id }) => evidence_id),
  ).toEqual([parent.evidence_id]);
  await expect(client.ping()).resolves.toEqual({});

  const retry = parseEvidence(
    await callStructured(client, request.name, request.arguments),
  );
  expect(retry.normalized_result).toMatchObject({
    kind: "summary",
    parent_evidence_id: parent.evidence_id,
    summary: {
      namespace_count: 1,
      namespaces: [
        {
          name: "fixture",
          object_count: count,
          method_count: count,
          constructor_count: 0,
        },
      ],
    },
  });
  const automatic = parseEvidence(
    budgetedSummaryOf(
      await successfulTool(client, "inspect_uniffi_library", { path }),
    ),
  );
  expect(automatic.evidence_id).toBe(retry.evidence_id);
});
