import { textBytes } from "../../support/mcp/toolResult.js";
import type { Client } from "@modelcontextprotocol/client";
import { randomBytes } from "node:crypto";
import { readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { createCli } from "../../../src/cli.js";

import {
  DEFAULT_AGENT_RESULT_BUDGET_BYTES,
  MINIMUM_AGENT_RESULT_BUDGET_BYTES,
} from "../../../src/domain/analysisResourceLimits.js";
import {
  AGENT_RESULT_BUDGET_SETTING,
  EVIDENCE_OUTPUT_PLACEHOLDER,
} from "../../../src/domain/agentResultBudget.js";
import {
  createEvidence,
  parseEvidence,
  type Evidence,
} from "../../../src/domain/evidence.js";
import { unknownTarget } from "../../../src/domain/targetIdentity.js";
import * as jsonSerialization from "../../../src/domain/jsonSerialization.js";
import { createServer } from "../../../src/server/createServer.js";
import { ToolResultDelivery } from "../../../src/server/ToolResultDelivery.js";
import { publishCliAnalysisEvidence } from "../../../src/cli/analysisEvidenceDelivery.js";
import { withCliEvidencePublication } from "../../../src/cli/cliEvidencePublication.js";
import { createByteEntropyService } from "../../../src/composition/binaryDiagnostics/byteEntropy.js";
import { inspectAnalysisView } from "../../../src/application/analysisView/AnalysisViewService.js";
import { createTestBinarySession } from "../../fixtures/binarySession.js";
import { createDeferred } from "../../fixtures/deferred.js";
import { connectFixtureClient } from "../../support/mcp/mcpFixture.js";
import { observeToolCall } from "../../support/mcpToolCallObserver.js";
import { clientProjections } from "../../fixtures/mcpClientProjection.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { parseMcpToolError } from "../../fixtures/mcpToolError.js";
import { connectBudgetedLayout } from "./budgetedLayout.js";

const connect = async (
  overrides: Record<string, string> = {},
  delivery?: ToolResultDelivery,
  retained?: Evidence,
) => {
  const session = createTestBinarySession(() => {
    throw new Error("Entropy inspection must not start a deep provider");
  });
  if (retained !== undefined)
    expect(session.recordEvidence(retained).ok).toBe(true);
  const {
    REA_AGENT_RESULT_BUDGET_BYTES: _seed,
    REA_MCP_TOOL_FAMILIES: _families,
    REA_MCP_MAX_INPUT_ELEMENTS: _inputLimit,
    ...environment
  } = process.env;
  const server = createServer(
    { kind: "session", session },
    {
      environment: { ...environment, ...overrides },
      ...(delivery && { delivery }),
    },
  );
  const resources: Array<{ close(): Promise<void> }> = [];
  onTestFinished(async () => {
    for (const resource of resources) await resource.close();
    await session.close();
  });
  const client = await connectFixtureClient(
    server,
    { name: "agent-result-budget", version: "1" },
    resources,
  );
  return client;
};

const setAgentResultBudgetAtRuntime = async (
  client: Client,
  budget: number,
) => {
  const lowered = await client.callTool({
    name: "update_analysis_settings",
    arguments: {
      changes: [
        {
          setting: AGENT_RESULT_BUDGET_SETTING,
          action: "set",
          value: budget,
        },
      ],
    },
  });
  expect(lowered.isError).not.toBe(true);
};

const entropyTarget = async (bytes: number) => {
  const root = await createTestTempDirectory("rea-agent-budget-");
  const path = join(root, "bytes");
  await writeFile(path, randomBytes(bytes));
  return { path, block_size: 256 };
};

type Delivery = {
  readonly kind: string;
  readonly budget_bytes: number;
  readonly budget_source: string;
  readonly complete_bytes: number;
  readonly evidence_id: string;
  readonly retained: string;
  readonly note: string;
  readonly next?: {
    readonly operation: string;
    readonly arguments: {
      readonly source: Record<string, string>;
      readonly view: Record<string, unknown>;
    };
  };
};

type Link = {
  readonly type: "resource_link";
  readonly uri: string;
  readonly name: string;
  readonly mimeType: string;
  readonly size: number;
};

const deliveryOf = (result: {
  readonly content?: unknown;
  readonly structuredContent?: unknown;
  readonly _meta?: Record<string, unknown> | undefined;
}): Delivery & { readonly summary: Evidence; readonly link: Link } => {
  const blocks = result.content as { type: string }[];
  expect(blocks.map(({ type }) => type)).toEqual(["text", "resource_link"]);
  const { summary, delivery } = clientProjections(result) as {
    readonly summary: unknown;
    readonly delivery: Delivery;
  };
  expect(Object.keys(result._meta ?? {})).not.toContain(
    "rea/agent-budget-delivery",
  );
  return {
    ...delivery,
    summary: parseEvidence(summary),
    link: blocks[1] as unknown as Link,
  };
};

type EvidenceJsonPage = {
  readonly text: string;
  readonly coverage: { readonly next_offset: number | null };
};

const pageEvidenceJson = async (
  client: Client,
  next: NonNullable<Delivery["next"]>,
  budgetBytes = DEFAULT_AGENT_RESULT_BUDGET_BYTES,
): Promise<string> => {
  const pages: string[] = [];
  let offset: number | null = 0;
  while (offset !== null) {
    const page = await client.callTool({
      name: next.operation,
      arguments: {
        ...next.arguments,
        view: { ...next.arguments.view, offset },
      },
    });
    if (page.isError) throw new Error(JSON.stringify(page.structuredContent));
    expect(textBytes(page.content)).toBeLessThanOrEqual(budgetBytes);
    const result = parseEvidence(page.structuredContent)
      .normalized_result as unknown as EvidenceJsonPage;
    pages.push(result.text);
    offset = result.coverage.next_offset;
  }
  return pages.join("");
};

it.each([
  ["artifact", undefined, undefined],
  ["artifact,session", undefined, "export_evidence_bundle"],
  ["artifact,application", undefined, "inspect_analysis_view"],
  ["artifact,application", "6", undefined],
  ["artifact,application,session", "6", "export_evidence_bundle"],
  ["artifact,application", "7", "inspect_analysis_view"],
] as const)(
  "offers recovery for an oversized error in the %s catalog with input limit %s",
  async (families, inputLimit, operation) => {
    const client = await connect(
      {
        REA_MCP_TOOL_FAMILIES: families,
        ...(inputLimit === undefined
          ? {}
          : { REA_MCP_MAX_INPUT_ELEMENTS: inputLimit }),
      },
      new ToolResultDelivery(4096),
    );
    const { tools } = await client.listTools();
    const names = new Set(tools.map(({ name }) => name));
    const result = await client.callTool({
      name: "inspect_artifact",
      arguments: { path: "unused", ["x".repeat(16_384)]: true },
    });
    const { error } = parseMcpToolError(result);
    expect(error).toMatchObject({
      code: "resource_constraint",
      details: {
        reported_limits: {
          boundary: "mcp-response",
          evidence_reference: {
            kind: "retained-evidence",
            evidence_id: expect.any(String),
          },
        },
      },
    });
    expect(names.has("inspect_analysis_view")).toBe(
      families.split(",").includes("application"),
    );
    expect(names.has("export_evidence_bundle")).toBe(
      families.split(",").includes("session"),
    );
    for (const tool of ["inspect_analysis_view", "export_evidence_bundle"])
      expect(error.remediation.action.includes(tool)).toBe(operation === tool);
    if (operation === undefined)
      expect(error.details).not.toHaveProperty(
        "reported_limits.next_operation",
      );
    else
      expect(error.details).toHaveProperty(
        "reported_limits.next_operation",
        operation,
      );
    if (operation !== "inspect_analysis_view") {
      expect(error.details).not.toHaveProperty("reported_limits.continuation");
      return;
    }
    expect(error.details).toMatchObject({
      reported_limits: {
        continuation: {
          name: operation,
          arguments: {
            source: {
              kind: "retained-evidence",
              evidence_id: expect.any(String),
            },
            view: { kind: "evidence-json", offset: 0 },
            retain_page: false,
          },
        },
      },
    });
  },
);

it("stops encoding a retained resource when its MCP read is cancelled", async () => {
  const client = await connect();
  const delivered = await client.callTool({
    name: "inspect_byte_entropy",
    arguments: await entropyTarget(1024 * 1024),
  });
  const { uri } = deliveryOf(delivered).link;
  const opts = { cacheMode: "bypass" } as const;
  const complete = await client.readResource({ uri }, opts);
  const controller = new AbortController();
  const serializationFinished = createDeferred<boolean>();
  const jsonParts = jsonSerialization.jsonParts;
  const serialize = vi.spyOn(jsonSerialization, "jsonParts");
  serialize.mockImplementationOnce(function* (value, pretty) {
    setImmediate(() => controller.abort());
    let exhausted = false;
    try {
      yield* jsonParts(value, pretty);
      exhausted = true;
    } finally {
      serializationFinished.resolve(exhausted);
    }
  });
  try {
    const outcome = await client
      .readResource({ uri }, { ...opts, signal: controller.signal })
      .then(
        () => "fulfilled",
        () => "rejected",
      );
    expect(outcome).toBe("rejected");
    expect(await serializationFinished.promise).toBe(false);
  } finally {
    serialize.mockRestore();
  }
  expect(await client.readResource({ uri }, opts)).toEqual(complete);
});

it("stops sizing retained Evidence when its tool call is cancelled", async () => {
  const request = {
    name: "inspect_byte_entropy",
    arguments: await entropyTarget(1024 * 1024),
  };
  const reference = await connect();
  const control = deliveryOf(await reference.callTool(request));
  const client = await connect(
    {},
    new ToolResultDelivery(Math.floor(control.complete_bytes * 1.75) + 1024),
  );
  const controller = new AbortController();
  const scanFinished = createDeferred<boolean>();
  const observed = observeToolCall(request.name, { kind: "none" });
  let scannedEvidenceId: unknown;
  const jsonParts = jsonSerialization.jsonParts;
  const serialize = vi.spyOn(jsonSerialization, "jsonParts");
  serialize.mockImplementation(function* (value, pretty) {
    if (
      value === null ||
      typeof value !== "object" ||
      !("operation" in value) ||
      value.operation !== request.name ||
      !("evidence_id" in value)
    ) {
      yield* jsonParts(value, pretty);
      return;
    }
    scannedEvidenceId = value.evidence_id;
    setImmediate(() => controller.abort());
    let exhausted = false;
    try {
      yield* jsonParts(value, pretty);
      exhausted = true;
    } finally {
      scanFinished.resolve(exhausted);
    }
  });
  try {
    const outcome = await client
      .callTool(request, { signal: controller.signal })
      .then(
        () => "fulfilled",
        () => "rejected",
      );
    expect(scannedEvidenceId).toBe(control.evidence_id);
    expect(await scanFinished.promise).toBe(false);
    expect(outcome).toBe("rejected");
    await observed.settled(new Promise<never>(() => undefined), request.name);
    expect(observed.replies).toEqual([]);
  } finally {
    serialize.mockRestore();
    observed.restore();
  }
  await expect(client.ping()).resolves.toEqual({});
  const resource = { uri: control.link.uri };
  const options = { cacheMode: "bypass" } as const;
  expect(await client.readResource(resource, options)).toEqual(
    await reference.readResource(resource, options),
  );
  expect(deliveryOf(await client.callTool(request)).link).toEqual(control.link);
});

it("stops a cancelled first Evidence JSON page before caching the record", async () => {
  const client = await connect();
  const delivered = await client.callTool({
    name: "inspect_byte_entropy",
    arguments: await entropyTarget(1024 * 1024),
  });
  const { evidence_id, link } = deliveryOf(delivered);
  const complete = await client.readResource(
    { uri: link.uri },
    { cacheMode: "bypass" },
  );
  const contents = complete.contents[0];
  if (!contents || !("text" in contents))
    throw new Error("Missing Evidence JSON");
  const request = {
    name: "inspect_analysis_view",
    arguments: {
      source: { kind: "retained-evidence", evidence_id },
      view: { kind: "evidence-json", offset: 0, limit: 1 },
      retain_page: false,
    },
  };
  const controller = new AbortController();
  const scanFinished = createDeferred<boolean>();
  const jsonParts = jsonSerialization.jsonParts;
  let scans = 0;
  const serialize = vi.spyOn(jsonSerialization, "jsonParts");
  serialize.mockImplementation(function* (value, pretty) {
    if (
      value === null ||
      typeof value !== "object" ||
      !("evidence_id" in value) ||
      value.evidence_id !== evidence_id ||
      ++scans !== 1
    ) {
      yield* jsonParts(value, pretty);
      return;
    }
    setImmediate(() => controller.abort());
    let exhausted = false;
    try {
      yield* jsonParts(value, pretty);
      exhausted = true;
    } finally {
      scanFinished.resolve(exhausted);
    }
  });
  try {
    const outcome = await client
      .callTool(request, { signal: controller.signal })
      .then(
        () => "fulfilled",
        () => "rejected",
      );
    expect(outcome).toBe("rejected");
    expect(await scanFinished.promise).toBe(false);
    const retry = await client.callTool(request);
    expect(
      parseEvidence(retry.structuredContent).normalized_result,
    ).toMatchObject({
      text: contents.text.slice(0, 1),
      coverage: { examined: 1, total: contents.text.length, next_offset: 1 },
    });
    expect(scans).toBe(2);
  } finally {
    serialize.mockRestore();
  }
});

it("delivers a retained summary with a cursor when complete Evidence exceeds the agent budget", async () => {
  const client = await connect();
  const input = await entropyTarget(1024 * 1024);

  const delivered = await client.callTool({
    name: "inspect_byte_entropy",
    arguments: input,
  });
  expect(delivered.isError).not.toBe(true);
  expect(textBytes(delivered.content)).toBeLessThanOrEqual(
    DEFAULT_AGENT_RESULT_BUDGET_BYTES,
  );
  const delivery = deliveryOf(delivered);
  const { summary } = delivery;
  expect(summary.operation).toBe("inspect_analysis_view");
  const view = summary.normalized_result as {
    readonly kind: string;
    readonly parent_operation: string;
    readonly parent_evidence_id: string;
    readonly summary: { readonly block_count: number };
  };
  expect(view).toMatchObject({
    kind: "summary",
    parent_operation: "inspect_byte_entropy",
    summary: { block_count: 4096 },
  });
  expect(delivery).toMatchObject({
    kind: "agent-budget-summary",
    budget_bytes: DEFAULT_AGENT_RESULT_BUDGET_BYTES,
    evidence_id: view.parent_evidence_id,
    retained: "session",
    next: {
      operation: "inspect_analysis_view",
      arguments: {
        source: {
          kind: "retained-evidence",
          evidence_id: view.parent_evidence_id,
        },
        view: { kind: "evidence-json", offset: 0 },
      },
    },
  });

  const explicit = await client.callTool({
    name: "inspect_byte_entropy",
    arguments: { ...input, detail: "summary" },
  });
  expect(parseEvidence(explicit.structuredContent).evidence_id).toBe(
    summary.evidence_id,
  );
  const summaryRecord = await client.callTool({
    name: "inspect_analysis_view",
    arguments: {
      source: { kind: "retained-evidence", evidence_id: summary.evidence_id },
      view: { kind: "evidence-json", offset: 0 },
    },
  });
  expect(summaryRecord.isError).not.toBe(true);

  const complete = await client.callTool({
    name: "inspect_byte_entropy",
    arguments: { ...input, detail: "complete" },
  });
  expect(complete.isError).not.toBe(true);
  const completeEvidence: Evidence = parseEvidence(complete.structuredContent);
  expect(completeEvidence.operation).toBe("inspect_byte_entropy");
  expect(completeEvidence.evidence_id).toBe(view.parent_evidence_id);
  expect(complete.content).toHaveLength(1);
  expect(textBytes(complete.content)).toBe(delivery.complete_bytes);

  const joined = await pageEvidenceJson(client, delivery.next!);
  expect(joined).toBe(JSON.stringify(complete.structuredContent));
  expect(JSON.parse(joined)).toEqual(complete.structuredContent);

  expect(delivery.link).toEqual({
    type: "resource_link",
    uri: `rea://evidence/${view.parent_evidence_id}`,
    name: "complete-evidence",
    title: `Complete inspect_byte_entropy Evidence (${String(delivery.complete_bytes)} bytes)`,
    mimeType: "application/json",
    size: delivery.complete_bytes,
  });
  const read = await client.readResource({ uri: delivery.link.uri });
  expect(read.contents).toHaveLength(1);
  const [contents] = read.contents as {
    uri: string;
    mimeType: string;
    text: string;
  }[];
  expect(contents).toMatchObject({
    uri: delivery.link.uri,
    mimeType: "application/json",
  });
  expect(contents!.text).toBe(joined);
  expect(Buffer.byteLength(contents!.text)).toBe(delivery.link.size);
});

it.each([
  { budget: MINIMUM_AGENT_RESULT_BUDGET_BYTES, source: "setting" },
  { budget: MINIMUM_AGENT_RESULT_BUDGET_BYTES, source: "runtime" },
] as const)(
  "refuses an over-budget summary and binds the $source budget of $budget bytes",
  async ({ budget, source }) => {
    const client = await connect(
      source === "setting"
        ? { REA_AGENT_RESULT_BUDGET_BYTES: String(budget) }
        : {},
    );
    if (source === "runtime")
      await setAgentResultBudgetAtRuntime(client, budget);
    const input = await entropyTarget(256 * 1024);
    const delivered = await client.callTool({
      name: "inspect_byte_entropy",
      arguments: input,
    });
    expect(delivered.isError).toBe(true);
    const refused = parseMcpToolError(delivered).error;
    const details = refused.details as {
      readonly reported_limits: { readonly agent_budget: Delivery };
      readonly limit: Record<string, unknown>;
      readonly refusal: Record<string, unknown>;
    };
    expect(refused.code).toBe("resource_constraint");
    expect(details.limit).toMatchObject({
      setting: AGENT_RESULT_BUDGET_SETTING,
      effective_value: budget,
      unit: "bytes",
      source,
      applies_at: "next_operation",
    });
    expect(details.refusal).toMatchObject({
      kind: "adjustable_budget",
      setting: AGENT_RESULT_BUDGET_SETTING,
      effective_value: budget,
      source,
    });
    const delivery = details.reported_limits.agent_budget;
    expect(delivery).toMatchObject({
      budget_bytes: budget,
      budget_source: source,
    });
    const complete = await client.callTool({
      name: "inspect_byte_entropy",
      arguments: { ...input, detail: "complete" },
    });
    expect(complete.isError).not.toBe(true);
    const joined = await pageEvidenceJson(client, delivery.next!, budget);
    expect(joined).toBe(JSON.stringify(complete.structuredContent));
  },
);

it("delivers and pages a summary that fits the runtime budget", async () => {
  const client = await connect();
  await setAgentResultBudgetAtRuntime(client, 12_000);
  const input = await entropyTarget(256 * 1024);
  const delivered = await client.callTool({
    name: "inspect_byte_entropy",
    arguments: input,
  });
  expect(delivered.isError).not.toBe(true);
  const delivery = deliveryOf(delivered);
  expect(delivery).toMatchObject({
    budget_bytes: 12_000,
    budget_source: "runtime",
  });
  const complete = await client.callTool({
    name: "inspect_byte_entropy",
    arguments: { ...input, detail: "complete" },
  });
  expect(complete.isError).not.toBe(true);
  const joined = await pageEvidenceJson(client, delivery.next!, 12_000);
  expect(joined).toBe(JSON.stringify(complete.structuredContent));
});

it("advertises the summary result in the compact output schema the client validates", async () => {
  const client = await connect({ REA_MCP_OUTPUT_SCHEMA_PROFILE: "compact" });
  const { tools } = await client.listTools();
  expect(
    tools.find(({ name }) => name === "inspect_byte_entropy")?.outputSchema,
  ).toMatchObject({ type: "object" });
  const delivered = await client.callTool({
    name: "inspect_byte_entropy",
    arguments: await entropyTarget(1024 * 1024),
  });
  expect(delivered.isError).not.toBe(true);
  expect(deliveryOf(delivered).summary.operation).toBe("inspect_analysis_view");
});

it("serves retained Evidence by template only, and refuses an ID this session does not retain", async () => {
  const client = await connect();
  expect(client.getServerCapabilities()?.resources).toBeDefined();
  const templates = await client.listResourceTemplates();
  expect(templates.resourceTemplates).toEqual([
    expect.objectContaining({
      name: "retained-evidence",
      uriTemplate: "rea://evidence/{evidence_id}",
      mimeType: "application/json",
    }),
  ]);
  expect((await client.listResources()).resources).toEqual([]);

  const fitting = await client.callTool({
    name: "inspect_byte_entropy",
    arguments: await entropyTarget(4096),
  });
  expect(fitting.isError).not.toBe(true);
  expect(
    (fitting.content as { type: string }[]).map(({ type }) => type),
  ).toEqual(["text"]);
  const retained = parseEvidence(fitting.structuredContent);
  const read = await client.readResource({
    uri: `rea://evidence/${retained.evidence_id}`,
  });
  expect((read.contents[0] as { text: string }).text).toBe(
    JSON.stringify(fitting.structuredContent),
  );

  const other = await connect();
  const cleared = await connect();
  const before = await cleared.callTool({
    name: "inspect_byte_entropy",
    arguments: await entropyTarget(4096),
  });
  const clearedUri = `rea://evidence/${parseEvidence(before.structuredContent).evidence_id}`;
  expect(
    (await cleared.readResource({ uri: clearedUri })).contents,
  ).toHaveLength(1);
  const reset = await cleared.callTool({
    name: "reset_investigation",
    arguments: {},
  });
  expect(reset.isError).not.toBe(true);
  for (const [reader, uri] of [
    [client, `rea://evidence/ev_${"0".repeat(64)}`],
    [other, `rea://evidence/${retained.evidence_id}`],
    [cleared, clearedUri],
  ] as const)
    await expect(reader.readResource({ uri })).rejects.toMatchObject({
      code: -32602,
      message: expect.stringContaining("is not retained in this MCP session"),
    });
});

it.each([
  ["full", undefined, undefined, "inspect_analysis_view", true],
  ["full", "session", undefined, "export_evidence_bundle", true],
  ["full", "artifact", undefined, undefined, false],
  ["full", undefined, "1", "export_evidence_bundle", true],
  ["full", "application", "6", undefined, false],
  ["full", "application", "7", "inspect_analysis_view", false],
  ["hot-cold", undefined, "1", "export_evidence_bundle", true],
] as const)(
  "offers resource recovery from the %s profile with families %s and input limit %s",
  async (profile, families, inputLimit, operation, listsBundle) => {
    const evidence = createEvidence(
      unknownTarget("not-observed"),
      { id: "fixture", name: "Fixture", version: "1" },
      {
        operation: "fixture_observation",
        parameters: {},
        result: "a".repeat(16_384),
      },
    );
    const client = await connect(
      {
        REA_MCP_TOOL_CATALOG_PROFILE: profile,
        REA_AGENT_RESULT_BUDGET_BYTES: String(
          MINIMUM_AGENT_RESULT_BUDGET_BYTES,
        ),
        ...(families === undefined ? {} : { REA_MCP_TOOL_FAMILIES: families }),
        ...(inputLimit === undefined
          ? {}
          : { REA_MCP_MAX_INPUT_ELEMENTS: inputLimit }),
      },
      new ToolResultDelivery(12_288, {
        agentBudgetSeed: String(MINIMUM_AGENT_RESULT_BUDGET_BYTES),
      }),
      evidence,
    );
    const { tools } = await client.listTools();
    if (operation !== undefined)
      expect(tools.some(({ name }) => name === operation)).toBe(
        profile !== "hot-cold",
      );
    const refusal = await client
      .readResource({
        uri: `rea://evidence/${evidence.evidence_id}`,
      })
      .then(
        () => {
          throw new Error("Expected the read to exceed the response budget");
        },
        (cause: unknown) => cause,
      );
    expect(refusal).toMatchObject({
      code: -32600,
      data: { reason: "response-budget", constraint: "receive-buffer" },
    });
    if (operation === "inspect_analysis_view") {
      const next = {
        operation,
        arguments: {
          source: {
            kind: "retained-evidence",
            evidence_id: evidence.evidence_id,
          },
          view: { kind: "evidence-json", offset: 0 },
          retain_page: false,
        },
      };
      expect(refusal).toHaveProperty("data.next", next);
      expect(await pageEvidenceJson(client, next, 11_264)).toBe(
        JSON.stringify(evidence),
      );
    } else if (operation === "export_evidence_bundle") {
      expect(refusal).toMatchObject({
        message: expect.stringContaining(operation),
        data: { next: { operation } },
      });
      const path = join(
        await createTestTempDirectory("rea-resource-export-"),
        "bundle.json",
      );
      const request = { name: operation, arguments: { path } };
      if (profile === "hot-cold") {
        await expect(client.callTool(request)).rejects.toMatchObject({
          message: expect.stringContaining(
            `query: ${JSON.stringify(operation)}`,
          ),
        });
        const discovered = await client.callTool({
          name: "discover_tools",
          arguments: { query: operation },
        });
        expect(discovered.isError).not.toBe(true);
        expect(discovered.structuredContent).toMatchObject({
          tools: expect.arrayContaining([
            expect.objectContaining({ name: operation }),
          ]),
        });
      }
      const saved = await client.callTool(request);
      expect(saved.isError).not.toBe(true);
      expect(JSON.parse(await readFile(path, "utf8"))).toMatchObject({
        records: [{ evidence_id: evidence.evidence_id }],
      });
    } else {
      expect(refusal).toMatchObject({
        message: expect.stringContaining("The Evidence remains retained"),
      });
      expect(refusal).not.toHaveProperty("data.next");
    }
    const missing = client.readResource({
      uri: `rea://evidence/ev_${"0".repeat(64)}`,
    });
    if (listsBundle)
      await expect(missing).rejects.toThrow("get_evidence_bundle");
    else await expect(missing).rejects.not.toThrow("get_evidence_bundle");
  },
);

it("delivers complete Evidence when automatic summary paging cannot fit the input allowance", async () => {
  const client = await connect({
    REA_MCP_MAX_INPUT_ELEMENTS: "6",
    REA_AGENT_RESULT_BUDGET_BYTES: "12000",
  });
  const delivered = await client.callTool({
    name: "inspect_byte_entropy",
    arguments: await entropyTarget(256 * 1024),
  });
  expect(delivered.isError).not.toBe(true);
  expect(parseEvidence(delivered.structuredContent).operation).toBe(
    "inspect_byte_entropy",
  );
});

it("refuses a retained Evidence URI whose template variable is not valid percent-encoding", async () => {
  const client = await connect();
  for (const uri of ["rea://evidence/%E0%A4%A", "rea://evidence/ev_%ZZ"]) {
    await expect(client.readResource({ uri })).rejects.toMatchObject({
      code: -32602,
      message: expect.stringContaining(
        `Resource URI ${uri} is not valid percent-encoding.`,
      ),
      data: { uri, reason: "invalid_uri" },
    });
  }
});

it("delivers complete Evidence that fits, and follows a runtime budget override", async () => {
  const client = await connect();
  const small = await entropyTarget(4096);
  const fitting = await client.callTool({
    name: "inspect_byte_entropy",
    arguments: small,
  });
  expect(parseEvidence(fitting.structuredContent).operation).toBe(
    "inspect_byte_entropy",
  );

  const large = await entropyTarget(1024 * 1024);
  const updated = await client.callTool({
    name: "update_analysis_settings",
    arguments: {
      changes: [
        {
          setting: AGENT_RESULT_BUDGET_SETTING,
          action: "set",
          value: 10 * 1024 * 1024,
        },
      ],
    },
  });
  expect(updated.isError).not.toBe(true);
  const raised = await client.callTool({
    name: "inspect_byte_entropy",
    arguments: large,
  });
  expect(parseEvidence(raised.structuredContent).operation).toBe(
    "inspect_byte_entropy",
  );
});

it("budgets tools whose SDK schema defers validation to the application", async () => {
  const { client, target } = await connectBudgetedLayout(
    "agent-result-budget-layout",
  );
  const lowered = await client.callTool({
    name: "update_analysis_settings",
    arguments: {
      changes: [
        {
          setting: AGENT_RESULT_BUDGET_SETTING,
          action: "set",
          value: MINIMUM_AGENT_RESULT_BUDGET_BYTES,
        },
      ],
    },
  });
  expect(lowered.isError).not.toBe(true);
  const complete = await client.callTool({
    name: "inspect_binary_layout",
    arguments: { ...target, detail: "complete" },
  });
  expect(textBytes(complete.content)).toBeGreaterThan(
    MINIMUM_AGENT_RESULT_BUDGET_BYTES,
  );
  const budgeted = await client.callTool({
    name: "inspect_binary_layout",
    arguments: target,
  });
  expect(budgeted.isError).not.toBe(true);
  const delivery = deliveryOf(budgeted);
  expect(delivery.summary.operation).toBe("inspect_analysis_view");
  expect(delivery).toMatchObject({
    budget_bytes: MINIMUM_AGENT_RESULT_BUDGET_BYTES,
    evidence_id: parseEvidence(complete.structuredContent).evidence_id,
  });
});

it("writes nothing for CLI overflow with --no-retain and names both rerun commands", async () => {
  const input = await entropyTarget(1024 * 1024);
  const home = await createTestTempDirectory("rea-agent-budget-home-");
  const temporary = await createTestTempDirectory("rea-agent-budget-tmp-");
  const cache = await createTestTempDirectory("rea-agent-budget-cache-");
  const environment = {
    HOME: home,
    TMPDIR: temporary,
    XDG_CACHE_HOME: cache,
    XDG_STATE_HOME: cache,
    PATH: process.env.PATH ?? "/usr/bin:/bin",
  };
  const argv = [
    "inspect-byte-entropy",
    input.path,
    "--block-size",
    "256",
    "--json",
    "--no-retain",
  ];
  let stdout = "";
  let exitCode = 0;
  await createCli(environment).serve([...argv], {
    env: environment,
    exit: (code) => {
      exitCode = code;
    },
    stdout: (text) => {
      stdout += text;
    },
  });
  expect(exitCode, stdout).toBe(0);
  const output = JSON.parse(stdout) as {
    readonly summary: unknown;
    readonly delivery: Delivery & {
      readonly rerun: {
        readonly complete: readonly string[];
        readonly retained: readonly string[];
      };
    };
    readonly evidence_bundle?: unknown;
  };
  expect(parseEvidence(output.summary).operation).toBe("inspect_analysis_view");
  expect(output.evidence_bundle).toBeUndefined();
  expect(output.delivery).toMatchObject({ retained: "not-retained" });
  expect(output.delivery.rerun).toEqual({
    complete: ["--detail", "complete"],
    retained: ["--evidence_output", EVIDENCE_OUTPUT_PLACEHOLDER],
  });
  expect(JSON.stringify(output.delivery)).not.toContain(input.path);
  expect(output.delivery.note).toContain("--detail complete");
  expect(output.delivery.note).toContain("--evidence_output");
  for (const directory of [home, temporary, cache])
    expect(await readdir(directory)).toEqual([]);
  expect(await readdir(join(input.path, ".."))).toEqual(["bytes"]);
});

it("keeps admission refusals unchanged by the delivery budget", async () => {
  const client = await connect();
  const input = await entropyTarget(256 * 32_769);
  for (const detail of [undefined, "complete"] as const) {
    const refused = await client.callTool({
      name: "inspect_byte_entropy",
      arguments: detail === undefined ? input : { ...input, detail },
    });
    expect(refused.isError).toBe(true);
    const [first] = refused.content as { type: string; text: string }[];
    expect(JSON.parse(first!.text)).toMatchObject({
      error: { code: "resource_constraint" },
    });
  }
});

it("delivers a target failure unchanged by the delivery budget", async () => {
  const client = await connect();
  const updated = await client.callTool({
    name: "update_analysis_settings",
    arguments: {
      changes: [
        {
          setting: AGENT_RESULT_BUDGET_SETTING,
          action: "set",
          value: MINIMUM_AGENT_RESULT_BUDGET_BYTES,
        },
      ],
    },
  });
  expect(updated.isError).not.toBe(true);
  const root = await createTestTempDirectory("rea-agent-budget-failure-");
  const path = join(root, "not-rust");
  await writeFile(path, randomBytes(4096));
  const omitted = await client.callTool({
    name: "inspect_rust_binary",
    arguments: { path },
  });
  const complete = await client.callTool({
    name: "inspect_rust_binary",
    arguments: { path, detail: "complete" },
  });
  expect(omitted.isError).toBe(true);
  const [first] = omitted.content as { type: string; text: string }[];
  expect(JSON.parse(first!.text)).toMatchObject({
    error: { code: "unsupported_target" },
  });
  expect(JSON.parse(first!.text).error.details).not.toHaveProperty(
    "partial_observation_delivery",
  );
  expect(omitted).toEqual(complete);
});

it("delivers the same over-budget summary through CLI publication, with complete Evidence in the bundle", async () => {
  const input = await entropyTarget(1024 * 1024);
  const inspected = await createByteEntropyService().inspect(input);
  if (!inspected.ok) throw inspected.error;
  const complete = inspected.value;
  const publish = (
    detail: "complete" | "summary" | undefined,
    evidenceOutput?: string,
  ) =>
    publishCliAnalysisEvidence(inspected, {
      operation: "inspect_byte_entropy",
      signal: new AbortController().signal,
      detail,
      evidenceOutput,
    }).then(({ value }) => value);

  const unretained = (await publish(undefined)) as {
    readonly summary: unknown;
    readonly delivery: Delivery;
  };
  const unretainedSummary = parseEvidence(unretained.summary);
  expect(unretainedSummary.operation).toBe("inspect_analysis_view");
  expect(
    (unretainedSummary.normalized_result as { parent_evidence_id: string })
      .parent_evidence_id,
  ).toBe(complete.evidence_id);
  expect(unretained.delivery).toMatchObject({
    retained: "not-retained",
    evidence_id: complete.evidence_id,
  });
  expect(unretained.delivery.next).toBeUndefined();
  expect(parseEvidence(await publish("complete")).evidence_id).toBe(
    complete.evidence_id,
  );
  const seeded = (await withCliEvidencePublication(() => publish(undefined), {
    agentBudgetSeed: "8192",
  })) as { readonly delivery: Delivery & { readonly budget_source: string } };
  expect(seeded.delivery).toMatchObject({
    budget_bytes: 8192,
    budget_source: "setting",
  });

  const bundle = join(
    await createTestTempDirectory("rea-agent-budget-bundle-"),
    "evidence.json",
  );
  const published = (await publish(undefined, bundle)) as {
    readonly summary: Evidence;
    readonly evidence_bundle: { readonly path: string };
    readonly delivery: Delivery;
  };
  expect(published.summary.operation).toBe("inspect_analysis_view");
  expect(published.evidence_bundle.path).toBe(bundle);
  expect(published.delivery.next?.arguments.source).toEqual({
    kind: "evidence-file",
    path: bundle,
    evidence_id: complete.evidence_id,
  });
  const page = await inspectAnalysisView({
    ...published.delivery.next!.arguments,
    view: { kind: "evidence-json", offset: 0, limit: 1_048_576 },
  });
  if (!page.ok) throw page.error;
  const { text } = page.value.normalized_result as unknown as EvidenceJsonPage;
  expect(JSON.parse(text)).toEqual(JSON.parse(JSON.stringify(complete)));
});
