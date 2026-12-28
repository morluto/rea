import { createHash } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, expect, onTestFinished, vi } from "vitest";
import { toolContract } from "../../src/contracts/toolContracts.js";
import { managedFeatureInventorySchema } from "../../src/domain/managed/managedFeatureInventory.js";
import { isRecord } from "../../src/kernel/isRecord.js";
import { expectCliMcpEvidenceParity } from "../fixtures/cliMcpEvidenceParity.js";
import { featureAssembly } from "../fixtures/featureAssembly.js";
import {
  parseCancelledMcpDelivery,
  parseMcpToolError,
} from "../fixtures/mcpToolError.js";
import { createTestTempDirectory } from "../fixtures/temporaryDirectory.js";
import { createSharedCliRunner } from "../support/cli/cliFixture.js";
import {
  expectInspectionHints,
  fileInspectionTest,
} from "../support/mcp/fileInspection.js";
import { callStructured, mcpTest } from "../support/mcp/mcpFixture.js";
import { createServer } from "../../src/server/createServer.js";
import { ToolResultDelivery } from "../../src/server/ToolResultDelivery.js";
import { createTestBinarySession } from "../fixtures/binarySession.js";
import { closedAfterTest } from "../support/closedAfterTest.js";
import { phaseArrival, settledCause } from "../support/lifecycleHarness.js";
import { observeToolCall } from "../support/mcpToolCallObserver.js";
import { parseEvidence } from "../../src/domain/evidence.js";
import * as analysisViewBase from "../../src/domain/analysisView/analysisViewBase.js";

const operation = "inventory_managed_features";
const command = "inventory-managed-features";
const flag = "--max-entries";
const runCli = createSharedCliRunner(afterAll);
const completeEvidenceSchema = toolContract(operation).outputSchema.safeExtend({
  normalized_result: managedFeatureInventorySchema,
});

fileInspectionTest(
  "compares managed feature Evidence across CLI and MCP before and after row limit refusals",
  async ({ client }) => {
    await expectInspectionHints(client, operation);
    const path = join(
      await createTestTempDirectory("rea-features-"),
      "Demo.dll",
    );
    await writeFile(path, featureAssembly());

    const cliInventory = (rows?: number) => {
      const options = rows === undefined ? [] : [flag, String(rows)];
      return runCli([command, path, ...options, "--json"]);
    };
    const inventory = async (rows?: number) => {
      const result = await cliInventory(rows);
      expect(result.exitCode, result.stderr).toBe(0);
      const reply = await callStructured(
        client,
        operation,
        rows === undefined ? { path } : { path, max_entries: rows },
      );
      expectCliMcpEvidenceParity(result.json, reply, path);
      return completeEvidenceSchema.parse(reply);
    };

    const { normalized_result: report } = await inventory();
    expect(report).toMatchObject({
      enums: [
        {
          type: "Demo.Mode",
          kind_name: true,
          argument_sites: 2,
          members: [
            { name: "Simple", value: "0" },
            { name: "Advanced", value: "5" },
          ],
        },
      ],
      enum_arguments: [
        { enum: "Demo.Mode", member: "Advanced" },
        { enum: "External.Shade", member: null },
        { enum: "Demo.Mode", member: "Simple" },
      ],
      guid_literals: [{ value: "44eca225-98f6-489c-b97a-03163e83ce7e" }],
      coverage: { status: "complete" },
    });

    for (const rows of [2, 5]) {
      const result = await cliInventory(rows);
      expect(result.exitCode).toBe(1);
      const { error } = parseMcpToolError(
        await client.callTool({
          name: operation,
          arguments: { path, max_entries: rows },
        }),
      );
      expect(error.code).toBe("resource_constraint");
      const limit = error.details?.limit;
      if (!isRecord(limit)) throw new Error("Missing inventory limit");
      expect(limit).toMatchObject({
        parameter: "max_entries",
        effective_value: rows,
        unit: "count",
      });
      expect(limit).not.toHaveProperty("cli_flag");
      expect(result.json).toEqual({
        ...error,
        details: { ...error.details, limit: { ...limit, cli_flag: flag } },
        remediation: { action: expect.stringContaining(flag) },
      });
    }

    const exact = await inventory(6);
    expect(exact.parameters).toMatchObject({ max_entries: 6 });
    expect(exact.normalized_result).toEqual(report);
  },
);

mcpTest(
  "stops attributing managed enum calls when the MCP caller cancels",
  async ({ mcp }) => {
    const session = createTestBinarySession(() => {
      throw new Error(
        "Managed feature inspection must not start a deep provider",
      );
    });
    closedAfterTest(session);
    const client = await mcp.connect(
      createServer({ kind: "session", session }),
    );
    const count = 520;
    const bytes = featureAssembly({ extraEnumCalls: count });
    const path = join(
      await createTestTempDirectory("rea-managed-inventory-cancel-"),
      "Demo.dll",
    );
    await writeFile(path, bytes);
    const request = {
      name: operation,
      arguments: { path, detail: "complete" },
    };
    const controller = new AbortController();
    const reason = new Error("cancel managed enum attribution");
    const queued = phaseArrival();
    const observed = observeToolCall(request.name, { kind: "none" });
    const delivery = vi.spyOn(
      ToolResultDelivery.prototype,
      "toPartialErrorToolResult",
    );
    const push = Array.prototype.push;
    const visited = new Set<number>();
    const scan = vi.spyOn(Array.prototype, "push").mockImplementation(function (
      this: unknown[],
      ...values: unknown[]
    ) {
      const row = values.length === 1 ? values[0] : undefined;
      if (
        isRecord(row) &&
        row.method_token === "0x06000002" &&
        row.enum === "Demo.Mode" &&
        row.callee === "Demo.Program.Use" &&
        typeof row.il_offset === "number" &&
        row.il_offset >= 37
      ) {
        if (visited.size === 0) {
          setImmediate(() => controller.abort(reason));
          queued.arrive();
        }
        visited.add(row.il_offset);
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
    expect.soft(visited.size).toBeLessThan(count);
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

    const retry = completeEvidenceSchema.parse(
      await callStructured(client, request.name, request.arguments),
    );
    expect(retry.normalized_result.enum_arguments).toHaveLength(523);
  },
);

mcpTest.for(["validation", "publication"] as const)(
  "stops retained managed summary publication after cancelling at %s",
  async (phase, { mcp }) => {
    const session = createTestBinarySession(() => {
      throw new Error(
        "Managed feature inspection must not start a deep provider",
      );
    });
    closedAfterTest(session);
    const client = await mcp.connect(
      createServer({ kind: "session", session }),
    );
    const path = join(
      await createTestTempDirectory("rea-managed-summary-cancel-"),
      "Demo.dll",
    );
    await writeFile(path, featureAssembly({ extraEnumCalls: 520 }));
    const inspected = await client.callTool({
      name: operation,
      arguments: { path, detail: "complete" },
    });
    expect(inspected.isError).not.toBe(true);
    const parent = completeEvidenceSchema.parse(inspected.structuredContent);
    const arguments_ = parent.normalized_result.enum_arguments;
    expect(arguments_).toHaveLength(523);
    const recordIds = () =>
      session.recordsForAnalysis().map(({ evidence_id }) => evidence_id);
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
    const reason = new Error("cancel retained managed feature summary");
    const queued = phaseArrival();
    const observed = observeToolCall(request.name, { kind: "none" });
    let visited = 0;
    const abort = () => {
      setImmediate(() => controller.abort(reason));
      queued.arrive();
    };
    const argumentSchema =
      managedFeatureInventorySchema.shape.enum_arguments.element;
    const parseArgument = argumentSchema.safeParse.bind(argumentSchema);
    const argument = vi
      .spyOn(argumentSchema, "safeParse")
      .mockImplementation((value) => {
        if (phase === "validation" && ++visited === 1) abort();
        return parseArgument(value);
      });
    const summarize = analysisViewBase.artifactSummaryView;
    const summary = vi
      .spyOn(analysisViewBase, "artifactSummaryView")
      .mockImplementation((source, view, options) => {
        const result = summarize(source, view, options);
        if (phase === "publication" && source.evidenceId === parent.evidence_id)
          abort();
        return result;
      });
    onTestFinished(() => {
      controller.abort();
      argument.mockRestore();
      summary.mockRestore();
      observed.restore();
    });

    const pending = settledCause(
      client.callTool(request, { signal: controller.signal }),
    );
    await queued.reached(pending, "cancel retained managed feature summary");
    expect(await pending).toMatchObject({
      code: "REQUEST_TIMEOUT",
      message: expect.stringContaining(reason.message),
    });
    await observed.settled(
      new Promise<never>(() => undefined),
      "managed summary cancellation",
    );
    observed.restore();
    argument.mockRestore();
    summary.mockRestore();
    if (phase === "validation")
      expect.soft(visited).toBeLessThan(arguments_.length);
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
        enum_count: 1,
        enum_argument_count: 523,
        guid_literal_count: 1,
        enum_argument_groups: [
          {
            enum: "Demo.Mode",
            defined_here: true,
            sites: 522,
            distinct_values: 2,
          },
          {
            enum: "External.Shade",
            defined_here: false,
            sites: 1,
            distinct_values: 1,
          },
        ],
      },
    });
  },
);
