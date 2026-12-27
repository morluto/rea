import { createHash } from "node:crypto";
import { afterAll, expect, onTestFinished, vi } from "vitest";
import { toolContract } from "../../src/contracts/toolContracts.js";
import { bamlDocumentSchema } from "../../src/domain/managed/baml.js";
import { isRecord } from "../../src/kernel/isRecord.js";
import { createServer } from "../../src/server/createServer.js";
import { ToolResultDelivery } from "../../src/server/ToolResultDelivery.js";
import {
  baml,
  bamlDocument,
  knownProperty,
  knownType,
} from "../fixtures/baml.js";
import { createTestBinarySession } from "../fixtures/binarySession.js";
import { expectCliMcpEvidenceParity } from "../fixtures/cliMcpEvidenceParity.js";
import { budgetedSummaryOf } from "../fixtures/mcpClientProjection.js";
import {
  parseCancelledMcpDelivery,
  parseMcpToolError,
} from "../fixtures/mcpToolError.js";
import { createTestTempFile } from "../fixtures/temporaryDirectory.js";
import { createSharedCliRunner } from "../support/cli/cliFixture.js";
import { testDeliveryEnvironment } from "../support/completeEvidenceByDefault.js";
import { expectInspectionHints } from "../support/mcp/fileInspection.js";
import { phaseArrival, settledCause } from "../support/lifecycleHarness.js";
import { observeToolCall } from "../support/mcpToolCallObserver.js";
import {
  callStructured,
  mcpTest,
  successfulTool,
  type TestMcp,
} from "../support/mcp/mcpFixture.js";

const operation = "inspect_baml";
const command = "inspect-baml";
const flag = "--max-elements";
const runCli = createSharedCliRunner(afterAll);
const contract = toolContract(operation);
const completeEvidenceSchema = contract.outputSchema.safeExtend({
  normalized_result: bamlDocumentSchema,
});

const connectBudgeted = async (mcp: TestMcp) => {
  const session = createTestBinarySession(() => {
    throw new Error("BAML inspection must not start a deep provider");
  });
  onTestFinished(async () => {
    const result = await session.close();
    if (!result.ok) throw result.error;
  });
  const client = await mcp.connect(
    createServer(
      { kind: "session", session },
      { environment: testDeliveryEnvironment(process.env, "budgeted") },
    ),
    undefined,
    undefined,
    "budgeted",
  );
  return { client, session };
};

const resourceDocument = () =>
  bamlDocument(
    baml.stringInfo(0, "Accent"),
    baml.elementStart(knownType("System.Windows.Controls.Border")),
    baml.propertyWithExtension(
      knownProperty("Border.Background"),
      -knownType("System.Windows.DynamicResourceExtension"),
      0,
    ),
    baml.elementStart(knownType("System.Windows.Controls.TextBlock")),
    baml.elementEnd(),
    baml.elementEnd(),
  );

const gridDocument = (count: number) =>
  bamlDocument(
    baml.attributeInfo(
      0,
      knownType("System.Windows.FrameworkElement"),
      3,
      "Name",
    ),
    baml.elementStart(knownType("System.Windows.Controls.Grid")),
    ...Array.from({ length: count }, (_, index) =>
      Buffer.concat([
        baml.elementStart(knownType("System.Windows.Controls.TextBlock")),
        baml.property(0, `Label${String(index)}`),
        baml.elementEnd(),
      ]),
    ),
    baml.elementEnd(),
  );

const write = (name: string, bytes: Buffer) =>
  createTestTempFile("rea-baml-", name, bytes);

mcpTest(
  "advertises inspect_baml and matches CLI and MCP element limits on the same tree",
  async ({ mcp }) => {
    const { client } = await connectBudgeted(mcp);
    await expectInspectionHints(client, operation);
    const path = await write("main.baml", gridDocument(2));
    const original = completeEvidenceSchema.parse(
      await callStructured(client, operation, { path }),
    ).normalized_result;
    expect(original.elements.map(({ type, name }) => [type, name])).toEqual([
      ["System.Windows.Controls.Grid", null],
      ["System.Windows.Controls.TextBlock", "Label0"],
      ["System.Windows.Controls.TextBlock", "Label1"],
    ]);

    const cli = (limit: number) =>
      runCli([command, path, flag, String(limit), "--json"]);
    for (const limit of [1, 2]) {
      const result = await cli(limit);
      expect(result.exitCode).toBe(1);
      const { error } = parseMcpToolError(
        await client.callTool({
          name: operation,
          arguments: { path, max_elements: limit, detail: "complete" },
        }),
      );
      expect(error.code).toBe("resource_constraint");
      const budget = error.details?.limit;
      if (!isRecord(budget)) throw new Error("Missing BAML element limit");
      expect(budget).toMatchObject({
        parameter: "max_elements",
        effective_value: limit,
        unit: "count",
      });
      expect(budget).not.toHaveProperty("cli_flag");
      expect(result.json).toEqual({
        ...error,
        details: { ...error.details, limit: { ...budget, cli_flag: flag } },
        remediation: { action: expect.stringContaining(flag) },
      });
    }
    const result = await cli(3);
    expect(result.exitCode, result.stderr).toBe(0);
    const reply = await callStructured(client, operation, {
      path,
      max_elements: 3,
      detail: "complete",
    });
    expectCliMcpEvidenceParity(result.json, reply, path);
    const exact = completeEvidenceSchema.parse(reply);
    expect(exact.parameters).toMatchObject({ max_elements: 3 });
    expect(exact.normalized_result).toEqual(original);
  },
);

mcpTest(
  "compares BAML resources and trailing-byte coverage across CLI, MCP and the retained summary",
  async ({ mcp }) => {
    const { client, session } = await connectBudgeted(mcp);
    const inspect = async (path: string) => {
      const result = await runCli([command, path, "--json"]);
      expect(result.exitCode, result.stderr).toBe(0);
      const reply = await callStructured(client, operation, {
        path,
        detail: "complete",
      });
      expectCliMcpEvidenceParity(result.json, reply, path);
      return completeEvidenceSchema.parse(reply).normalized_result;
    };

    const bytes = resourceDocument();
    const clean = await inspect(await write("clean.baml", bytes));
    expect(clean.elements.map(({ type }) => type)).toEqual([
      "System.Windows.Controls.Border",
      "System.Windows.Controls.TextBlock",
    ]);
    expect(clean.resource_references).toEqual([
      {
        element: 0,
        property: "Border.Background",
        kind: "DynamicResource",
        key: "Accent",
      },
    ]);
    expect(clean.coverage.status).toBe("complete");
    expect(clean.limitations).toEqual([]);

    const path = await write(
      "trailing.baml",
      Buffer.concat([bytes, Buffer.alloc(16, 0xaa)]),
    );
    const trailing = await inspect(path);
    expect(trailing.elements).toEqual(clean.elements);
    expect(trailing.bindings).toEqual(clean.bindings);
    expect(trailing.resource_references).toEqual(clean.resource_references);
    expect(trailing.coverage).toEqual({ ...clean.coverage, status: "partial" });
    expect(trailing.limitations).toEqual([
      "16 byte(s) follow DocumentEnd and were not read.",
    ]);

    const summary = contract.outputSchema.parse(
      await callStructured(client, operation, { path, detail: "summary" }),
    ).normalized_result;
    if (!("kind" in summary) || summary.kind !== "summary")
      throw new Error("Expected retained BAML summary");
    expect(summary.summary.coverage.status).toBe("partial");
    expect(summary.limitations).toEqual(trailing.limitations);
    const retained = session.evidenceById(summary.parent_evidence_id);
    expect(bamlDocumentSchema.parse(retained?.normalized_result)).toEqual(
      trailing,
    );
  },
);

mcpTest(
  "summarizes a large document by default and retains complete Evidence",
  async ({ mcp }) => {
    const { client } = await connectBudgeted(mcp);
    const path = await write("large.baml", gridDocument(600));
    const summarized = await successfulTool(client, operation, { path });
    const summary = contract.outputSchema.parse(budgetedSummaryOf(summarized));
    expect(summary.operation).toBe("inspect_analysis_view");
    expect(summary.normalized_result).toMatchObject({
      kind: "summary",
      parent_operation: operation,
      summary: {
        root_type: "System.Windows.Controls.Grid",
        element_count: 601,
        named_element_count: 600,
      },
    });
    const complete = await callStructured(client, operation, {
      path,
      detail: "complete",
    });
    expect(
      completeEvidenceSchema.parse(complete).normalized_result.elements,
    ).toHaveLength(601);
  },
);

const verifyBamlCancellation = async (
  mcp: TestMcp,
  fixture: {
    readonly bytes: Buffer;
    readonly reason: string;
    readonly itemCount: number;
    readonly monitor: (visit: (key: number | string) => void) => () => void;
  },
) => {
  const { client } = await connectBudgeted(mcp);
  const path = await write("cancel-records.baml", fixture.bytes);
  const request = {
    name: operation,
    arguments: { path, detail: "complete" },
  };
  const controller = new AbortController();
  const reason = new Error(fixture.reason);
  const queued = phaseArrival();
  const observed = observeToolCall(request.name, { kind: "none" });
  const delivery = vi.spyOn(
    ToolResultDelivery.prototype,
    "toPartialErrorToolResult",
  );
  const visited = new Set<number | string>();
  const stop = fixture.monitor((key) => {
    if (visited.size === 0) {
      setImmediate(() => controller.abort(reason));
      queued.arrive();
    }
    visited.add(key);
  });
  const restore = () => {
    stop();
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
  expect.soft(visited.size).toBeLessThan(fixture.itemCount);
  expect(observed.replies).toHaveLength(0);
  if (prepared?.type !== "return")
    throw new Error("Expected cancellation delivery");
  const error = parseCancelledMcpDelivery(await prepared.value);
  expect(error.details?.partial_observation).toEqual({
    kind: "file-snapshot-hash",
    path,
    sha256: createHash("sha256").update(fixture.bytes).digest("hex"),
    bytes: fixture.bytes.length,
  });
  await expect(client.ping()).resolves.toEqual({});

  return completeEvidenceSchema.parse(
    await callStructured(client, request.name, request.arguments),
  ).normalized_result;
};

mcpTest(
  "stops decoding BAML records when the MCP caller cancels",
  async ({ mcp }) => {
    const names = Array.from({ length: 600 }, (_, index) => `Label${index}`);
    const labels = new Set(names);
    const report = await verifyBamlCancellation(mcp, {
      bytes: gridDocument(names.length),
      reason: "cancel BAML record decoding",
      itemCount: names.length,
      monitor: (visit) => {
        const push = Array.prototype.push;
        const scan = vi
          .spyOn(Array.prototype, "push")
          .mockImplementation(function (this: unknown[], ...values: unknown[]) {
            const item = values.length === 1 ? values[0] : undefined;
            if (
              isRecord(item) &&
              item.value_kind === "literal" &&
              item.converter === null &&
              typeof item.value === "string" &&
              labels.has(item.value)
            )
              visit(item.value);
            return Reflect.apply(push, this, values) as number;
          });
        return () => scan.mockRestore();
      },
    });
    expect(report.elements.map(({ name }) => name)).toEqual([null, ...names]);
  },
);

const deferredDictionaryDocument = (names: readonly string[]) => {
  const declarations = [
    baml.attributeInfo(
      0,
      knownType("System.Windows.FrameworkElement"),
      3,
      "Name",
    ),
    ...names.map((_, index) => baml.stringInfo(index, `Key${index}`)),
    baml.elementStart(knownType("System.Windows.ResourceDictionary")),
  ];
  const values = names.map((name) =>
    Buffer.concat([
      baml.elementStart(knownType("System.Windows.Controls.TextBlock")),
      baml.property(0, name),
      baml.elementEnd(),
    ]),
  );
  let totalValueBytes = 0;
  const positions = values.map((value) => {
    const offset = totalValueBytes;
    totalValueBytes += value.length;
    return offset;
  });
  const keys = positions.map((offset, index) => baml.keyString(index, offset));
  const section = baml.deferable(...keys, ...values);
  const sectionOffset =
    bamlDocument(...declarations).length - baml.documentEnd().length;
  const valuesOffset = sectionOffset + section.length - totalValueBytes;
  return {
    bytes: bamlDocument(...declarations, section, baml.elementEnd()),
    sectionOffset,
    offsets: new Set(positions.map((position) => valuesOffset + position)),
  };
};

mcpTest(
  "stops scanning a deferred BAML dictionary when the MCP caller cancels",
  async ({ mcp }) => {
    const names = Array.from(
      { length: 600 },
      (_, index) => `DeferredLabel${index}`,
    );
    const { bytes, sectionOffset, offsets } = deferredDictionaryDocument(names);
    const report = await verifyBamlCancellation(mcp, {
      bytes,
      reason: "cancel BAML deferred dictionary scan",
      itemCount: names.length,
      monitor: (visit) => {
        const set = Map.prototype.set;
        const scan = vi
          .spyOn(Map.prototype, "set")
          .mockImplementation(function (
            this: Map<unknown, unknown>,
            key: unknown,
            value: unknown,
          ) {
            if (
              typeof key === "number" &&
              offsets.has(key) &&
              value === sectionOffset
            )
              visit(key);
            return set.call(this, key, value);
          });
        return () => scan.mockRestore();
      },
    });
    expect(report.elements.map(({ name }) => name)).toEqual([null, ...names]);
    expect(report.elements.map(({ key }) => key)).toEqual([
      null,
      ...names.map((_, index) => `Key${index}`),
    ]);
  },
);

mcpTest(
  "cancels an explicit retained BAML summary during its element counts",
  async ({ mcp }) => {
    const { client, session } = await connectBudgeted(mcp);
    const namedCount = 600;
    const path = await write("cancel-summary.baml", gridDocument(namedCount));
    const parent = completeEvidenceSchema.parse(
      await callStructured(client, operation, { path, detail: "complete" }),
    );
    expect(parent.normalized_result.elements).toHaveLength(namedCount + 1);
    const recordIds = () =>
      session.recordsForAnalysis().map(({ evidence_id }) => evidence_id);
    const originalRecords = recordIds();
    expect(originalRecords).toContain(parent.evidence_id);
    const args = {
      source: { kind: "retained-evidence", evidence_id: parent.evidence_id },
      view: { kind: "summary" },
    };
    const request = { name: "inspect_analysis_view", arguments: args };
    const controller = new AbortController();
    const reason = new Error("cancel retained BAML counts");
    const queued = phaseArrival();
    const observed = observeToolCall(request.name, { kind: "none" });
    let visited = 0;
    const isFixture = (rows: readonly unknown[]) =>
      rows.length === namedCount + 1 &&
      isRecord(rows[0]) &&
      rows[0].type === "System.Windows.Controls.Grid" &&
      isRecord(rows[1]) &&
      rows[1].name === "Label0" &&
      isRecord(rows[namedCount]) &&
      rows[namedCount].name === "Label599";
    const visit = () => {
      if (++visited !== 1) return;
      setImmediate(() => controller.abort(reason));
      queued.arrive();
    };
    const filter = Array.prototype.filter;
    const iterate = Array.prototype[Symbol.iterator];
    Object.defineProperty(Array.prototype, "filter", {
      value(
        this: unknown[],
        callback: (...items: unknown[]) => unknown,
        context: unknown,
      ) {
        if (!isFixture(this))
          return Reflect.apply(filter, this, [callback, context]);
        return Reflect.apply(filter, this, [
          (...items: unknown[]) => {
            visit();
            return Reflect.apply(callback, context, items);
          },
          context,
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

    const pending = settledCause(
      client.callTool(request, { signal: controller.signal }),
    );
    try {
      await queued.reached(
        pending,
        "cancel while counting retained BAML elements",
      );
      expect(await pending).toMatchObject({
        code: "REQUEST_TIMEOUT",
        message: expect.stringContaining(reason.message),
      });
      await observed.settled(
        new Promise<never>(() => undefined),
        "BAML summary cancellation",
      );
      expect.soft(visited).toBeLessThan(namedCount + 1);
      expect.soft(observed.replies).toEqual([]);
      expect(recordIds()).toEqual(originalRecords);
    } finally {
      controller.abort();
      await pending;
      Object.defineProperty(Array.prototype, Symbol.iterator, {
        value: iterate,
      });
      Object.defineProperty(Array.prototype, "filter", { value: filter });
      observed.restore();
    }
    await expect(client.ping()).resolves.toEqual({});
    const retry = toolContract("inspect_analysis_view").outputSchema.parse(
      await callStructured(client, request.name, args),
    );
    expect(retry.normalized_result).toMatchObject({
      parent_evidence_id: parent.evidence_id,
      kind: "summary",
      summary: {
        element_count: namedCount + 1,
        named_element_count: namedCount,
        keyed_element_count: 0,
        connection_count: 0,
      },
    });
  },
);

mcpTest(
  "matches CLI, MCP and retained summary for correlated event handlers and rich bindings",
  async ({ mcp }) => {
    const { client, session } = await connectBudgeted(mcp);
    const bytes = bamlDocument(
      baml.assemblyInfo(1, "App, Version=1.0.0.0"),
      baml.typeInfo(0, 1, "App.MainWindow"),
      baml.attributeInfo(
        0,
        knownType("System.Windows.Controls.Primitives.ButtonBase"),
        0,
        "Click",
      ),
      baml.attributeInfo(
        1,
        knownType("System.Windows.Data.Binding"),
        0,
        "ElementName",
      ),
      baml.attributeInfo(
        2,
        knownType("System.Windows.Data.Binding"),
        0,
        "Mode",
      ),
      baml.elementStart(0),
      baml.elementStart(knownType("System.Windows.Controls.Button")),
      baml.defAttribute("SubmitButton", -1),
      baml.connectionId(4),
      baml.routedEvent(0, "Submit_Click"),
      baml.complexStart(knownProperty("ContentControl.Content")),
      baml.elementStart(knownType("System.Windows.Data.Binding")),
      baml.constructorParametersStart(),
      baml.text("Label"),
      baml.constructorParametersEnd(),
      baml.property(1, "SourceBox"),
      baml.property(2, "OneWay"),
      baml.elementEnd(),
      baml.complexEnd(),
      baml.elementEnd(),
      baml.elementEnd(),
    );
    const path = await write("events-bindings.baml", bytes);
    const result = await runCli([command, path, "--json"]);
    expect(result.exitCode, result.stderr).toBe(0);
    const reply = await callStructured(client, operation, {
      path,
      detail: "complete",
    });
    expectCliMcpEvidenceParity(result.json, reply, path);
    const document = completeEvidenceSchema.parse(reply).normalized_result;
    expect(document.event_handlers).toEqual([
      {
        element: 1,
        element_type: "System.Windows.Controls.Button",
        element_name: "SubmitButton",
        connection_id: 4,
        event: "ButtonBase.Click",
        handler: "Submit_Click",
        class_name: "App.MainWindow",
      },
    ]);
    expect(document.bindings).toEqual([
      {
        element: 2,
        property: "ContentControl.Content",
        kind: "Binding",
        path: "Label",
        element_name: "SourceBox",
        mode: "OneWay",
      },
    ]);
    const summary = contract.outputSchema.parse(
      await callStructured(client, operation, { path, detail: "summary" }),
    ).normalized_result;
    if (!("kind" in summary) || summary.kind !== "summary")
      throw new Error("Expected retained BAML summary");
    expect(summary.summary).toMatchObject({
      binding_count: 1,
      event_handler_count: 1,
      connection_count: 1,
    });
    const retained = session.evidenceById(summary.parent_evidence_id);
    expect(bamlDocumentSchema.parse(retained?.normalized_result)).toEqual(
      document,
    );
  },
);
