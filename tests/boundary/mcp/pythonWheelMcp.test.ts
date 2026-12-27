import { expectInspectionHints } from "../../support/mcp/fileInspection.js";
import { pythonWheelSchema } from "../../../src/domain/python/wheel.js";
import { budgetedSummaryOf } from "../../fixtures/mcpClientProjection.js";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, onTestFinished, vi } from "vitest";

import { closedAfterTest } from "../../support/closedAfterTest.js";
import { PYTHON_WHEEL_TOOL_CONTRACTS } from "../../../src/contracts/python/pythonWheelToolContracts.js";
import { contractNamed } from "../../../src/cli/contractCliDescription.js";
import { createServer } from "../../../src/server/createServer.js";
import { sha256Hex } from "../../../src/kernel/sha256Hex.js";
import { ToolResultDelivery } from "../../../src/server/ToolResultDelivery.js";
import { createTestBinarySession } from "../../fixtures/binarySession.js";
import {
  parseCancelledMcpDelivery,
  parseMcpToolError,
} from "../../fixtures/mcpToolError.js";
import {
  PYTHON_WHEEL_FIXTURE_DIST_INFO,
  PYTHON_WHEEL_FIXTURE_NAME,
  pythonWheelFixture,
} from "../../../src/python/PythonWheel.fixture.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import {
  callStructured,
  mcpTest,
  type TestMcp,
} from "../../support/mcp/mcpFixture.js";
import { testDeliveryEnvironment } from "../../support/completeEvidenceByDefault.js";
import { parseEvidence } from "../../../src/domain/evidence.js";
import { isRecord } from "../../../src/kernel/isRecord.js";
import { phaseArrival, settledCause } from "../../support/lifecycleHarness.js";
import { observeToolCall } from "../../support/mcpToolCallObserver.js";

const wheelContract = contractNamed(
  PYTHON_WHEEL_TOOL_CONTRACTS,
  "inspect_python_wheel",
);
const completeWheelEvidenceSchema = wheelContract.outputSchema.safeExtend({
  normalized_result: pythonWheelSchema,
});

const session = () =>
  createTestBinarySession(() => {
    throw new Error("Wheel inspection must not start a deep provider");
  });

const connect = async (mcp: TestMcp) => {
  const owner = session();
  const client = await mcp.connect(
    createServer({ kind: "session", session: owner }),
  );
  return { client, session: owner };
};

mcpTest(
  "advertises inspect_python_wheel and verifies members against RECORD",
  async ({ mcp }) => {
    const { client, session } = await connect(mcp);
    try {
      await expectInspectionHints(client, "inspect_python_wheel");
      const root = await createTestTempDirectory("rea-wheel-mcp-");
      const path = join(root, PYTHON_WHEEL_FIXTURE_NAME);
      await writeFile(path, await pythonWheelFixture());
      const response = await client.callTool({
        name: "inspect_python_wheel",
        arguments: { path },
      });
      expect(response.isError, JSON.stringify(response.content)).not.toBe(true);
      const evidence = completeWheelEvidenceSchema.parse(
        response.structuredContent,
      );
      expect(evidence.normalized_result).toMatchObject({
        filename: { distribution: "demo_pkg", version: "1.2.3" },
        metadata: { name: "demo-pkg", version: "1.2.3" },
        record_states: { verified: 6, hash_mismatch: 0, no_hash: 1 },
        coverage: { status: "complete" },
      });
    } finally {
      await session.close();
    }
  },
);

mcpTest(
  "does not advise a larger budget than the maximum a measured RECORD needs",
  async ({ mcp }) => {
    const { client, session } = await connect(mcp);
    try {
      const root = await createTestTempDirectory("rea-wheel-mcp-record-");
      const path = join(root, PYTHON_WHEEL_FIXTURE_NAME);
      const maximum = 16 * 1024 * 1024;
      await writeFile(
        path,
        await pythonWheelFixture({ record: "x".repeat(maximum + 1) }),
      );
      const response = await client.callTool({
        name: "inspect_python_wheel",
        arguments: { path, max_metadata_bytes: 1024 * 1024 },
      });
      const { error } = parseMcpToolError(response);
      expect(error.code).toBe("resource_constraint");
      expect(error.message).toContain(
        `${PYTHON_WHEEL_FIXTURE_DIST_INFO}/RECORD`,
      );
      expect(error.remediation.action).toContain(
        `The request requires ${String(maximum + 1)} bytes, above the max_metadata_bytes maximum`,
      );
      expect(error.remediation.action).not.toMatch(/Raise max_metadata_bytes/u);
    } finally {
      await session.close();
    }
  },
);

mcpTest(
  "summarizes a wheel over the agent result budget and keeps complete Evidence retained",
  async ({ mcp }) => {
    const owner = closedAfterTest(session());
    const environment = testDeliveryEnvironment(process.env, "budgeted");
    const client = await mcp.connect(
      createServer({ kind: "session", session: owner }, { environment }),
      undefined,
      undefined,
      "budgeted",
    );
    const root = await createTestTempDirectory("rea-wheel-mcp-");
    const small = join(root, PYTHON_WHEEL_FIXTURE_NAME);
    await writeFile(small, await pythonWheelFixture());
    const inline = await client.callTool({
      name: "inspect_python_wheel",
      arguments: { path: small },
    });
    expect(inline.isError, JSON.stringify(inline.content)).not.toBe(true);
    expect(
      completeWheelEvidenceSchema.parse(inline.structuredContent).operation,
    ).toBe("inspect_python_wheel");

    const largePath = join(
      await createTestTempDirectory("rea-wheel-mcp-large-"),
      PYTHON_WHEEL_FIXTURE_NAME,
    );
    const members = Object.fromEntries(
      Array.from({ length: 400 }, (_, index) => [
        `demo_pkg/generated/member_${String(index).padStart(4, "0")}.py`,
        "x",
      ]),
    );
    await writeFile(largePath, await pythonWheelFixture({ members }));
    const summarized = await client.callTool({
      name: "inspect_python_wheel",
      arguments: { path: largePath },
    });
    expect(summarized.isError, JSON.stringify(summarized.content)).not.toBe(
      true,
    );
    const summary = wheelContract.outputSchema.parse(
      budgetedSummaryOf(summarized),
    );
    expect(summary).toMatchObject({
      operation: "inspect_analysis_view",
      normalized_result: {
        kind: "summary",
        parent_operation: "inspect_python_wheel",
        summary: {
          name: "demo-pkg",
          record_states: { verified: 406, no_hash: 1 },
        },
      },
    });
    const { parent_evidence_id: parentId, summary: facts } =
      summary.normalized_result as {
        readonly parent_evidence_id: string;
        readonly summary: { readonly content_count: number };
      };
    const complete = await client.callTool({
      name: "inspect_python_wheel",
      arguments: { path: largePath, detail: "complete" },
    });
    const evidence = completeWheelEvidenceSchema.parse(
      complete.structuredContent,
    );
    expect(evidence.evidence_id).toBe(parentId);
    expect(facts.content_count).toBe(
      evidence.normalized_result.contents.length,
    );
  },
);

mcpTest(
  "stops reconciling wheel RECORD rows when the MCP caller cancels",
  async ({ mcp }) => {
    const owner = closedAfterTest(session());
    const client = await mcp.connect(
      createServer({ kind: "session", session: owner }),
    );
    const count = 768;
    const paths = Array.from(
      { length: count },
      (_, i) => `demo_pkg/missing-${i}.py`,
    );
    const candidates = new Set(paths);
    const bytes = await pythonWheelFixture({
      record: paths.map((path) => `${path},,\n`).join(""),
    });
    const path = join(
      await createTestTempDirectory("rea-wheel-record-cancel-"),
      PYTHON_WHEEL_FIXTURE_NAME,
    );
    await writeFile(path, bytes);

    const recordIds = () =>
      owner.recordsForAnalysis().map(({ evidence_id }) => evidence_id);
    const before = recordIds();
    const request = {
      name: "inspect_python_wheel",
      arguments: { path, detail: "complete", max_verified_bytes: 0 },
    };
    const controller = new AbortController();
    const reason = new Error("cancel wheel RECORD reconciliation");
    const queued = phaseArrival();
    const observed = observeToolCall(request.name, { kind: "none" });
    const delivery = vi.spyOn(
      ToolResultDelivery.prototype,
      "toPartialErrorToolResult",
    );
    const visited = new Set<string>();
    const add = Set.prototype.add;
    const scan = vi.spyOn(Set.prototype, "add").mockImplementation(function (
      this: Set<unknown>,
      value: unknown,
    ) {
      if (typeof value === "string" && candidates.has(value)) {
        if (visited.size === 0) {
          setImmediate(() => controller.abort(reason));
          queued.arrive();
        }
        add.call(visited, value);
      }
      return add.call(this, value);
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
    expect.soft(visited.size).toBeLessThan(count);
    expect(observed.replies).toHaveLength(0);
    expect(recordIds()).toEqual(before);
    if (prepared?.type !== "return")
      throw new Error("Expected cancellation delivery");
    const error = parseCancelledMcpDelivery(await prepared.value);
    expect(error.details?.partial_observation).toEqual({
      kind: "file-snapshot-hash",
      path,
      sha256: sha256Hex(bytes),
      bytes: bytes.length,
    });
    await expect(client.ping()).resolves.toEqual({});

    const result = completeWheelEvidenceSchema.parse(
      await callStructured(client, request.name, request.arguments),
    ).normalized_result;
    expect(result.record).toMatchObject({
      rows: count,
      rows_without_member: paths,
      rows_without_member_omitted: 0,
    });
  },
);

mcpTest(
  "stops scanning retained wheel contents when a summary is cancelled",
  async ({ mcp }) => {
    const owner = closedAfterTest(session());
    const client = await mcp.connect(
      createServer({ kind: "session", session: owner }),
    );
    const path = join(
      await createTestTempDirectory("rea-wheel-summary-cancel-"),
      PYTHON_WHEEL_FIXTURE_NAME,
    );
    const members = Object.fromEntries(
      Array.from({ length: 520 }, (_, index) => [
        `demo_pkg/generated/member_${String(index).padStart(4, "0")}.py`,
        "fixture",
      ]),
    );
    members["demo_pkg/_second.pyd"] = "fixture";
    await writeFile(path, await pythonWheelFixture({ members, record: null }));
    const inspected = await client.callTool({
      name: "inspect_python_wheel",
      arguments: { path, detail: "complete" },
    });
    expect(inspected.isError).not.toBe(true);
    const parent = completeWheelEvidenceSchema.parse(
      inspected.structuredContent,
    );
    const contents = parent.normalized_result.contents;
    expect(contents).toHaveLength(527);
    const recordIds = () =>
      owner.recordsForAnalysis().map(({ evidence_id }) => evidence_id);
    const before = recordIds();
    expect(before).toContain(parent.evidence_id);
    const request = {
      name: "inspect_analysis_view",
      arguments: {
        source: { kind: "retained-evidence", evidence_id: parent.evidence_id },
        view: { kind: "summary" },
      },
    };
    const controller = new AbortController();
    const reason = new Error("cancel retained wheel summary");
    const queued = phaseArrival();
    const observed = observeToolCall(request.name, { kind: "none" });
    const sampleIndexes = [
      0,
      Math.floor(contents.length / 2),
      contents.length - 1,
    ];
    const isContents = (rows: readonly unknown[]) =>
      rows.length === contents.length &&
      sampleIndexes.every((index) => {
        const row = rows[index];
        return isRecord(row) && row.path === contents[index]?.path;
      });
    let visited = 0;
    const visit = () => {
      if (++visited !== 1) return;
      setImmediate(() => controller.abort(reason));
      queued.arrive();
    };
    const filterRows = Array.prototype.filter;
    const filter = vi
      .spyOn(Array.prototype, "filter")
      .mockImplementation(function (this: unknown[], predicate, receiver) {
        if (!isContents(this))
          return filterRows.call(this, predicate, receiver);
        return filterRows.call(this, (row, index, rows) => {
          visit();
          return predicate.call(receiver, row, index, rows);
        });
      });
    const enumerateRows = Array.prototype.values;
    const values = vi
      .spyOn(Array.prototype, "values")
      .mockImplementation(function (this: unknown[]) {
        const iterator = enumerateRows.call(this);
        if (!isContents(this)) return iterator;
        const next = iterator.next.bind(iterator);
        iterator.next = () => {
          const step = next();
          if (!step.done) visit();
          return step;
        };
        return iterator;
      });
    onTestFinished(() => {
      controller.abort();
      filter.mockRestore();
      values.mockRestore();
      observed.restore();
    });
    const pending = settledCause(
      client.callTool(request, { signal: controller.signal }),
    );
    await queued.reached(pending, "cancel during wheel contents scan");
    expect(await pending).toMatchObject({
      code: "REQUEST_TIMEOUT",
      message: expect.stringContaining(reason.message),
    });
    await observed.settled(
      new Promise<never>(() => undefined),
      "wheel summary cancellation",
    );
    observed.restore();
    values.mockRestore();
    filter.mockRestore();
    expect.soft(visited).toBeLessThan(contents.length);
    expect.soft(observed.replies).toEqual([]);
    expect(recordIds()).toEqual(before);
    await expect(client.ping()).resolves.toEqual({});

    const retry = await client.callTool(request);
    expect(retry.isError).not.toBe(true);
    expect(
      parseEvidence(retry.structuredContent).normalized_result,
    ).toMatchObject({
      parent_evidence_id: parent.evidence_id,
      summary: {
        native_extension_count: 2,
        content_count: 527,
        record_rows_without_member_count: null,
      },
    });
  },
);
