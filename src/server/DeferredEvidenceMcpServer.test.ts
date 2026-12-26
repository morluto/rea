import { parseMcpToolError } from "../../tests/fixtures/mcpToolError.js";
import { AnalysisSettings } from "../application/AnalysisSettings.js";
import {
  Client,
  InMemoryTransport,
  SdkErrorCode,
} from "@modelcontextprotocol/client";
import type { Tool, ServerContext } from "@modelcontextprotocol/server";
import { afterEach, expect, it, vi } from "vitest";
import { z } from "zod";
import { DISCOVER_TOOLS } from "../contracts/catalog/catalogDiscovery.js";
import { REA_MCP_META_KEY } from "../contracts/toolContractTypes.js";
import { presentAdvertisedOutputSchema } from "../contracts/compactOutputSchema.js";
import { COMPACT_OUTPUT_SCHEMA_PRESENTATION } from "../contracts/mcpSchemaPresentation.js";
import { isRecord } from "../kernel/isRecord.js";
import type { RecordedMcpCatalog } from "../recordedMcpCatalog.js";
import { DeferredEvidenceMcpServer } from "./DeferredEvidenceMcpServer.js";
import { OwnerCancellation } from "../domain/analysisErrorCore.js";
import { waitFor } from "../../tests/support/testWait.js";
import {
  DEFAULT_MCP_TOOLS_LIST_PAGE_BUDGET,
  parseMcpToolsListPageBudget,
  type McpToolsListPageBudget,
} from "../config/mcpToolsListPageBudget.js";
import { ToolResultDelivery } from "./ToolResultDelivery.js";
import { promptArgumentsSchema } from "./promptArguments.js";
import {
  phaseArrival,
  phaseGate,
  type PhaseGate,
} from "../../tests/support/lifecycleHarness.js";

const input = z.strictObject({ n: z.number().int().nonnegative().default(3) });
const output = z.strictObject({ n: z.number().int() });
const familyMeta = { [REA_MCP_META_KEY]: { family: "artifact" } };
const parameters = {
  document: {
    description: "Document name",
    required: true,
    completion: "document" as const,
  },
};
const catalog: RecordedMcpCatalog = {
  version: 1,
  info: { name: "deferred-fixture", version: "1" },
  instructions: "Fixture",
  capabilities: {
    tools: { listChanged: true },
    prompts: { listChanged: true },
    completions: {},
  },
  identity: {
    counts: { cli_commands: 0, mcp_tools: 1, mcp_prompts: 1 },
    digests: {
      tools_sha256: "fixture",
      prompts_sha256: "fixture",
      combined_sha256: "fixture",
    },
  },
  tools: [
    {
      name: "fixture",
      inputSchema: z.toJSONSchema(input, {
        io: "input",
      }) as Tool["inputSchema"],
      outputSchema: z.toJSONSchema(output),
      _meta: familyMeta,
    },
  ],
  toolFamilies: { fixture: "artifact" },
  promptRequirements: { explain: ["fixture"] },
  evidenceReferenceAlternatives: [],
  prompts: [
    {
      name: "explain",
      title: "Explain",
      description: "Explain a document",
      arguments: [
        { name: "document", description: "Document name", required: true },
      ],
      parameters,
    },
  ],
};
const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.();
});

const fixture = async (
  options: {
    readonly startup?: PhaseGate;
    readonly analysisSettings?: AnalysisSettings;
    readonly execute?: () => Promise<void>;
    readonly failClose?: () => boolean;
    readonly failLoad?: boolean;
    readonly invalidOutput?: boolean;
    readonly failAfterTool?: boolean;
    readonly maximumInputElements?: number;
    readonly toolsListPageBudget?: McpToolsListPageBudget;
    readonly evidenceReferenceAlternative?: boolean;
    readonly progressive?: boolean;
    readonly unionOutput?: boolean;
    readonly mode?: "legacy" | "auto";
    readonly outputProfile?: "compact";
    readonly compactOutputSchema?: Record<string, unknown>;
  } = {},
) => {
  const calls = vi.fn<(n: number, context: ServerContext) => void>();
  const validated = vi.fn<(n: number) => void>();
  const canonicalInput = input.superRefine(({ n }) => validated(n));
  const closed = vi.fn();
  let loads = 0;
  const outputValidated = vi.fn<() => void>();
  const canonicalOutput = (
    options.unionOutput
      ? z.union([output, z.strictObject({ message: z.string() })])
      : output
  ).superRefine(() => outputValidated());
  const recorded = {
    ...catalog,
    tools: catalog.tools.map((tool) => ({
      ...tool,
      outputSchema: z.toJSONSchema(canonicalOutput),
    })),
    ...(options.compactOutputSchema === undefined
      ? {}
      : { compactOutputSchemas: { fixture: options.compactOutputSchema } }),
  };
  const server = new DeferredEvidenceMcpServer(
    options.evidenceReferenceAlternative
      ? { ...recorded, evidenceReferenceAlternatives: ["fixture"] }
      : recorded,
    new ToolResultDelivery(1024 * 1024),
    async (target) => {
      loads++;
      target.ownRuntimeCleanup(async () => {
        closed();
        if (options.failClose?.()) throw new Error("cleanup denied");
        await target.closeRuntimeHooks();
      });
      await options.startup?.hold();
      if (options.failLoad) throw new Error("PRIVATE startup cause");
      target.analysisSettings = options.analysisSettings;
      target.materialize(() => {
        target.registerTool(
          "fixture",
          {
            inputSchema: canonicalInput,
            outputSchema: canonicalOutput,
            _meta: familyMeta,
          },
          async (args, context) => {
            calls(args.n, context);
            await options.execute?.();
            return {
              content: [],
              structuredContent: {
                n: options.invalidOutput ? "invalid" : args.n,
              },
            };
          },
        );
        if (options.failAfterTool)
          throw new Error("PRIVATE partial startup failure");
        const completion = target.bindPromptCompletion({
          complete: async () => ["Example"],
        });
        target.registerCanonicalPrompt(
          "explain",
          {
            title: "Explain",
            description: "Explain a document",
            argsSchema: promptArgumentsSchema(
              { arguments: parameters },
              completion,
            ),
          },
          async (args) => ({
            messages: [
              {
                role: "user",
                content: { type: "text", text: String(args.document) },
              },
            ],
          }),
        );
      });
    },
    {
      maximumInputElements: options.maximumInputElements,
      toolsListPageBudget: options.toolsListPageBudget,
      ...(options.outputProfile === undefined
        ? {}
        : { outputProfile: options.outputProfile }),
    },
  );
  const client = new Client(
    { name: "deferred-fixture-client", version: "1" },
    options.mode === undefined
      ? undefined
      : { versionNegotiation: { mode: options.mode } },
  );
  if (options.progressive) server.enableProgressiveCatalog();
  const [clientTransport, serverTransport] =
    InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  cleanups.push(async () => {
    await client.close();
    await server.close();
  });
  return {
    server,
    client,
    serverTransport,
    calls,
    validated,
    outputValidated,
    closed,
    loads: () => loads,
  };
};

it("compacts live discovery output and serves the recorded compact schema", async () => {
  const budget = parseMcpToolsListPageBudget("524288");
  if (!budget.ok) throw budget.error;
  const recordedOutput = {
    type: "object",
    properties: {
      n: { type: "integer", description: "recorded nested guidance" },
    },
    required: ["n"],
    additionalProperties: false,
  };
  const canonical = DISCOVER_TOOLS.outputSchema["~standard"].jsonSchema.output({
    target: "draft-2020-12",
  });
  if (!isRecord(canonical)) throw new Error("discover_tools output schema");
  expect(canonical.type).toBe("object");
  const f = await fixture({
    progressive: true,
    outputProfile: "compact",
    compactOutputSchema: recordedOutput,
    toolsListPageBudget: budget.value,
  });
  expect(f.server.toolsListPageBudget.bytes).toBe(524288);
  const discovery = (await f.client.listTools()).tools.find(
    (tool) => tool.name === "discover_tools",
  );
  expect(discovery?.outputSchema).toEqual(
    presentAdvertisedOutputSchema(
      canonical,
      COMPACT_OUTPUT_SCHEMA_PRESENTATION,
    ),
  );
  expect(discovery?.outputSchema).not.toEqual(canonical);
  const loaded = await f.client.callTool({
    name: "discover_tools",
    arguments: { names: ["fixture"] },
  });
  expect(loaded.isError).not.toBe(true);
  expect(f.loads()).toBe(0);
  expect(
    (await f.client.listTools()).tools.find((tool) => tool.name === "fixture")
      ?.outputSchema,
  ).toEqual(recordedOutput);
});

it("loads cold definitions without initializing analysis and preserves canonical validation and identity", async () => {
  const f = await fixture({ progressive: true });
  const identity = f.server.catalogIdentity;
  expect(identity.digests.combined_sha256).not.toBe(
    catalog.identity.digests.combined_sha256,
  );
  expect(identity.counts.mcp_tools).toBe(2);
  const initial = (await f.client.listTools()).tools;
  expect(initial.map(({ name }) => name)).toEqual(["discover_tools"]);
  expect(initial[0]?._meta?.[REA_MCP_META_KEY]).toBeUndefined();
  const changed = vi.fn();
  f.client.setNotificationHandler("notifications/tools/list_changed", changed);
  const discover = () =>
    f.client.callTool({
      name: "discover_tools",
      arguments: { names: ["fixture"] },
    });
  expect((await discover()).isError).not.toBe(true);
  expect(f.loads()).toBe(0);
  expect(
    (await f.client.listTools()).tools.find(({ name }) => name === "fixture")
      ?._meta,
  ).toEqual(familyMeta);
  expect(f.loads()).toBe(0);
  expect(changed).toHaveBeenCalledTimes(1);
  await discover();
  expect(changed).toHaveBeenCalledTimes(1);
  expect(
    (await f.client.callTool({ name: "fixture", arguments: { n: 1.5 } }))
      .isError,
  ).toBe(true);
  expect(f.loads()).toBe(1);
  expect(f.calls).not.toHaveBeenCalled();
  expect(
    (await f.client.callTool({ name: "fixture", arguments: {} }))
      .structuredContent,
  ).toEqual({ n: 3 });
  expect(
    (await f.client.listTools()).tools.find(({ name }) => name === "fixture")
      ?._meta,
  ).toEqual(familyMeta);
  expect(f.server.catalogIdentity).toEqual(identity);
  expect(changed).toHaveBeenCalledTimes(1);
  const independent = await fixture({ progressive: true });
  expect(
    (await independent.client.listTools()).tools.map(({ name }) => name),
  ).toEqual(["discover_tools"]);
});

it("honors a selected tools/list page budget instead of the default", async () => {
  const parsed = parseMcpToolsListPageBudget("524288");
  if (!parsed.ok) throw parsed.error;
  const selected = await fixture({ toolsListPageBudget: parsed.value });
  expect(selected.server.toolsListPageBudget.bytes).toBe(524288);
  expect(selected.server.toolsListPageBudget.source).toBe("setting");
  const baseline = await fixture();
  expect(baseline.server.toolsListPageBudget).toEqual(
    DEFAULT_MCP_TOOLS_LIST_PAGE_BUDGET,
  );
});

const checkDeferredInputLimit = async (
  evidenceReferenceAlternative: boolean,
) => {
  const f = await fixture({
    maximumInputElements: 3,
    evidenceReferenceAlternative,
  });
  const result = await f.client.callTool({
    name: "fixture",
    arguments: { n: 3, other: [0, 1] },
  });
  const { error } = parseMcpToolError(result);
  expect(error).toMatchObject({
    code: "resource_constraint",
    details: { reported_limits: { max_input_elements: 3 } },
  });
  expect(error.remediation.action.includes("retained-evidence")).toBe(
    evidenceReferenceAlternative,
  );
  expect(f.loads()).toBe(0);
  expect(f.calls).not.toHaveBeenCalled();
  await f.client.ping();
  const admitted = await f.client.callTool({
    name: "fixture",
    arguments: { n: 4 },
  });
  expect(admitted.isError).not.toBe(true);
  expect(admitted.structuredContent).toEqual({ n: 4 });
  expect(f.loads()).toBe(1);
  expect(f.calls).toHaveBeenCalledOnce();
};

it("refuses excess input before loading a deferred runtime, then admits a valid call", async () => {
  await checkDeferredInputLimit(false);
});

it("keeps the connection's paging allowance when the runtime replaces delivery", async () => {
  const { server } = await fixture({ maximumInputElements: 6 });
  expect(server.delivery.canPageRetainedEvidence).toBe(false);
  server.attachRuntime(
    undefined,
    new ToolResultDelivery(16_384),
    catalog.identity,
  );
  expect(server.delivery.canPageRetainedEvidence).toBe(false);
  expect(server.delivery.retainedEvidenceRecovery("fixture").next).toEqual({
    operation: "export_evidence_bundle",
  });
});

it("uses recorded Evidence-reference guidance without loading the deferred runtime", async () => {
  await checkDeferredInputLimit(true);
});

it("discovers without initialization, then shares one canonical runtime and preserves request metadata", async () => {
  const startup = phaseGate();
  const f = await fixture({ startup });
  const before = await f.client.listTools();
  expect(before.tools).toEqual(
    catalog.tools.map(({ outputSchema: _output, ...tool }) => tool),
  );
  expect(before.tools[0]?._meta).toEqual(familyMeta);
  expect((await f.client.listPrompts()).prompts).toEqual(
    catalog.prompts.map(({ parameters: _parameters, ...prompt }) => prompt),
  );
  expect(f.loads()).toBe(0);
  const changed = vi.fn();
  f.client.setNotificationHandler("notifications/tools/list_changed", changed);
  const a = f.client.callTool({
    name: "fixture",
    arguments: {},
    _meta: { caller: "retained" },
  });
  const pending: Promise<unknown>[] = [a];
  try {
    await startup.reached(a, "deferred initialization");
    const b = f.client.callTool({ name: "fixture", arguments: { n: 7 } });
    pending.push(b);
    startup.release();
    expect((await a).structuredContent).toEqual({ n: 3 });
    expect((await b).structuredContent).toEqual({ n: 7 });
    expect(f.loads()).toBe(1);
    expect(f.calls).toHaveBeenCalledWith(
      3,
      expect.objectContaining({
        mcpReq: expect.objectContaining({ _meta: { caller: "retained" } }),
      }),
    );
    expect(await f.client.listTools()).toEqual(before);
    expect(changed).not.toHaveBeenCalled();
    const invalid = await f.client.callTool({
      name: "fixture",
      arguments: { n: 1.5 },
    });
    expect(invalid.isError).toBe(true);
    expect(f.calls).toHaveBeenCalledTimes(2);
  } finally {
    startup.release();
    await Promise.allSettled(pending);
  }
});

it("preserves output validation after deferred registration", async () => {
  const f = await fixture({
    invalidOutput: true,
    outputProfile: "compact",
    compactOutputSchema: { type: "object" },
  });
  const listing = await f.client.listTools();
  for (let i = 0; i < 2; i++) {
    const result = await f.client.callTool({ name: "fixture", arguments: {} });
    expect(parseMcpToolError(result).error).toMatchObject({
      code: "unreadable_output",
      details: { operation: "fixture" },
    });
  }
  expect(f.loads()).toBe(1);
  expect(await f.client.listTools()).toEqual(listing);
});

it.each(["legacy", "auto"] as const)(
  "canonically validates deferred object-union outputs over %s",
  async (mode) => {
    const valid = await fixture({ unionOutput: true, mode });
    const before = await valid.client.listTools();
    expect(
      before.tools.find(({ name }) => name === "fixture")?.outputSchema,
    ).toBeUndefined();
    expect(valid.loads()).toBe(0);
    const success = await valid.client.callTool({
      name: "fixture",
      arguments: { n: 7 },
    });
    expect(success.isError).not.toBe(true);
    expect(success.structuredContent).toEqual({ n: 7 });
    expect(valid.calls).toHaveBeenCalledOnce();
    expect(valid.outputValidated).toHaveBeenCalledOnce();
    expect(await valid.client.listTools()).toEqual(before);

    const invalid = await fixture({
      unionOutput: true,
      invalidOutput: true,
      mode,
    });
    const rejected = await invalid.client.callTool({
      name: "fixture",
      arguments: {},
    });
    expect(invalid.calls).toHaveBeenCalledOnce();
    expect(parseMcpToolError(rejected).error).toMatchObject({
      code: "unreadable_output",
      details: { operation: "fixture" },
    });
    expect(invalid.loads()).toBe(1);
    expect(await invalid.client.listTools()).toEqual(before);
  },
);

it("completes a prompt argument as the first operation", async () => {
  const f = await fixture();
  expect(f.loads()).toBe(0);
  expect(
    (
      await f.client.complete({
        ref: { type: "ref/prompt", name: "explain" },
        argument: { name: "document", value: "Ex" },
      })
    ).completion.values,
  ).toEqual(["Example"]);
  expect(f.loads()).toBe(1);
});

it("retrieves a prompt as the first operation", async () => {
  const f = await fixture();
  expect(f.loads()).toBe(0);
  const result = await f.client.getPrompt({
    name: "explain",
    arguments: { document: "Example" },
  });
  expect(result.messages).toHaveLength(1);
  expect(result.messages[0]?.content).toEqual({
    type: "text",
    text: "Example",
  });
  expect(f.loads()).toBe(1);
});

it("does not execute a tool cancelled while canonical loading is pending", async () => {
  const startup = phaseGate();
  const f = await fixture({ startup });
  const cancelled = phaseArrival();
  const previous = f.serverTransport.onmessage;
  f.serverTransport.onmessage = (message, extra) => {
    previous?.(message, extra);
    if ("method" in message && message.method === "notifications/cancelled")
      cancelled.arrive();
  };
  const controller = new AbortController();
  const pending = f.client.callTool(
    { name: "fixture", arguments: {} },
    { signal: controller.signal },
  );
  const rejected = expect(pending).rejects.toMatchObject({
    code: SdkErrorCode.RequestTimeout,
  });
  try {
    await startup.reached(pending, "cancelled caller initialization");
    controller.abort();
    await cancelled.reached(
      f.server.ensureRuntime(),
      "cancellation notification",
    );
    startup.release();
    await rejected;
    await f.server.ensureRuntime();
    expect(f.calls).not.toHaveBeenCalled();
    expect(
      (await f.client.callTool({ name: "fixture", arguments: {} })).isError,
    ).not.toBe(true);
  } finally {
    controller.abort();
    startup.release();
    await Promise.allSettled([pending, rejected, f.server.ensureRuntime()]);
    if (previous === undefined) delete f.serverTransport.onmessage;
    else f.serverTransport.onmessage = previous;
  }
});

it.each(["cold", "loaded"] as const)(
  "keeps %s deferred requests tracked through execution",
  async (stage) => {
    const executing = phaseGate();
    const f = await fixture({ execute: () => executing.hold() });
    f.server.enableRequestTracking();
    if (stage === "loaded") await f.server.ensureRuntime();
    const pending = f.client.callTool({ name: "fixture", arguments: { n: 7 } });
    try {
      await executing.reached(pending, "deferred execution");
      expect(await f.server.drainRequests(0)).toBe(false);
    } finally {
      executing.release();
      await pending;
    }
    expect(f.validated.mock.calls).toEqual([[7]]);
    expect(f.calls).toHaveBeenCalledTimes(1);
    expect(await f.server.drainRequests(0)).toBe(true);
  },
);

it("releases a cancelled request while its peer still waits for shared loading", async () => {
  const startup = phaseGate();
  const f = await fixture({ startup });
  f.server.enableRequestTracking();
  const observe = vi.spyOn(f.server, "runRequest");
  const cancelled = phaseArrival();
  const previous = f.serverTransport.onmessage;
  f.serverTransport.onmessage = (message, extra) => {
    previous?.(message, extra);
    if ("method" in message && message.method === "notifications/cancelled")
      cancelled.arrive();
  };
  const controller = new AbortController();
  const a = f.client
    .callTool(
      { name: "fixture", arguments: { n: 7 } },
      { signal: controller.signal },
    )
    .catch(() => undefined);
  const pending: Promise<unknown>[] = [a];
  try {
    await startup.reached(a, "shared initialization");
    const b = f.client.callTool({ name: "fixture", arguments: { n: 8 } });
    pending.push(b);
    await waitFor(() => expect(observe).toHaveBeenCalledTimes(2));
    controller.abort();
    await cancelled.reached(
      f.server.ensureRuntime(),
      "peer cancellation notification",
    );
    await waitFor(() =>
      expect(observe.mock.settledResults[0]?.type).toBe("rejected"),
    );
    expect(await f.server.drainRequests(0)).toBe(false);
    expect(f.validated).not.toHaveBeenCalled();
    startup.release();
    await a;
    expect((await b).structuredContent).toEqual({ n: 8 });
    expect(f.validated.mock.calls).toEqual([[8]]);
    expect(await f.server.drainRequests(0)).toBe(true);
    expect(f.calls).toHaveBeenCalledTimes(1);
    expect(f.loads()).toBe(1);
  } finally {
    controller.abort();
    startup.release();
    await Promise.allSettled([...pending, f.server.ensureRuntime()]);
    observe.mockRestore();
    if (previous === undefined) delete f.serverTransport.onmessage;
    else f.serverTransport.onmessage = previous;
  }
});

it("joins late initialization during close and prevents target execution", async () => {
  const startup = phaseGate();
  const f = await fixture({ startup });
  const pending = f.client
    .callTool({ name: "fixture", arguments: {} })
    .catch(() => undefined);
  let closing: Promise<void> | undefined;
  try {
    await startup.reached(pending, "initialization before close");
    closing = f.server.close();
    startup.release();
    await closing;
    await pending;
    expect(f.calls).not.toHaveBeenCalled();
    expect(f.closed).toHaveBeenCalledTimes(1);
    await expect(f.server.ensureRuntime()).rejects.toThrow("closed");
  } finally {
    startup.release();
    await Promise.allSettled([pending, closing]);
  }
});

it("cancels in-flight initialization when the server closes", async () => {
  const startupSignals: AbortSignal[] = [];
  const server = new DeferredEvidenceMcpServer(
    catalog,
    new ToolResultDelivery(1024 * 1024),
    async (_target, signal) => {
      startupSignals.push(signal);
      await new Promise<void>((resolve) => {
        signal.addEventListener("abort", () => resolve(), { once: true });
      });
    },
  );
  const loading = server.ensureRuntime();
  await waitFor(() => expect(startupSignals).toHaveLength(1));
  await server.close();
  await loading;
  expect(startupSignals[0]?.aborted).toBe(true);
  expect(startupSignals[0]?.reason).toBe(OwnerCancellation.ownerClosed);
});

it("retains failed cleanup for retry without loading a replacement runtime", async () => {
  let denied = true;
  const f = await fixture({ failClose: () => denied });
  const callResult = await f.client.callTool({
    name: "fixture",
    arguments: {},
  });
  expect(callResult.isError).not.toBe(true);
  await expect(f.server.close()).rejects.toThrow("cleanup");
  await expect(f.server.ensureRuntime()).rejects.toThrow("closed");
  denied = false;
  await f.server.close();
  expect(f.closed).toHaveBeenCalledTimes(2);
  expect(f.loads()).toBe(1);
});

it("runs every deferred close hook and keeps failures available for retry", async () => {
  const f = await fixture();
  await f.server.ensureRuntime();
  let failing = true;
  const first = new Error("first close hook failed");
  const second = new Error("second close hook failed");
  const completed: string[] = [];
  f.server.registerCloseHook(() => {
    if (failing) throw first;
    return Promise.resolve();
  });
  f.server.registerCloseHook(async () => {
    await Promise.resolve();
    completed.push("second");
    if (failing) throw second;
  });

  const result: unknown = await f.server
    .close()
    .catch((cause: unknown) => cause);
  failing = false;
  await f.server.close();

  expect(result).toBeInstanceOf(AggregateError);
  expect((result as AggregateError).errors).toEqual([
    expect.objectContaining({ errors: [first, second] }),
  ]);
  expect(completed).toEqual(["second", "second"]);
  expect(f.loads()).toBe(1);
});

it("keeps startup failures redacted and owns partial cleanup", async () => {
  const f = await fixture({ failLoad: true });
  const result = await f.client.callTool({ name: "fixture", arguments: {} });
  expect(result.isError).toBe(true);
  expect(JSON.stringify(result)).not.toContain("PRIVATE");
  await f.server.close();
  expect(f.closed).toHaveBeenCalledTimes(1);
});

it("closes an unused instance without constructing the runtime", async () => {
  const f = await fixture();
  await f.client.listTools();
  await f.server.close();
  expect(f.loads()).toBe(0);
  expect(f.closed).not.toHaveBeenCalled();
});

it("never executes a partially registered handler after initialization fails", async () => {
  const f = await fixture({ failAfterTool: true });
  const first = await f.client.callTool({ name: "fixture", arguments: {} });
  const retry = await f.client.callTool({ name: "fixture", arguments: {} });
  expect(first.isError).toBe(true);
  expect(retry.isError).toBe(true);
  expect(f.calls).not.toHaveBeenCalled();
  expect(f.loads()).toBe(1);
  await f.server.close();
  expect(f.closed).toHaveBeenCalledTimes(1);
});

it("keeps one accepted settings snapshot through a deferred handler while the next call sees updates", async () => {
  const settings = new AnalysisSettings({});
  const handler = phaseGate();
  const seen: Array<number | undefined> = [];
  const f = await fixture({
    analysisSettings: settings,
    execute: async () => {
      await handler.hold();
      seen.push(settings.read().overrides["asar.max_header_bytes"]);
    },
  });
  const pending = f.client.callTool({ name: "fixture", arguments: {} });
  try {
    await handler.reached(pending, "settings snapshot handler entry");
    expect(
      settings.update({
        changes: [
          { setting: "asar.max_header_bytes", action: "set", value: 33554432 },
        ],
      }).ok,
    ).toBe(true);
  } finally {
    handler.release();
    await Promise.allSettled([pending]);
  }
  expect((await pending).isError).not.toBe(true);
  const second = await f.client.callTool({ name: "fixture", arguments: {} });
  expect(second.isError).not.toBe(true);
  expect(seen).toEqual([undefined, 33554432]);
});

it("suggests advertised deferred tools for an unknown tool call without loading the runtime", async () => {
  const f = await fixture();
  let message = "";
  try {
    await f.client.callTool({ name: "fixture-call", arguments: {} });
    expect.unreachable("expected unknown tool call to fail");
  } catch (error) {
    expect(error).toMatchObject({ code: -32602 });
    message = error instanceof Error ? error.message : String(error);
  }
  expect(message).toContain("Closest advertised tool: fixture.");
  expect(f.loads()).toBe(0);
  expect(f.calls).not.toHaveBeenCalled();
});
