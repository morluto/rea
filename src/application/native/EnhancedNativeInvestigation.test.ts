import { AnalysisCleanupLease } from "../../resources/AnalysisCleanupLease.js";
import { describe, expect, it } from "vitest";
import { z } from "zod";

import {
  createAnalysisExecution,
  type AnalysisExecution,
  type AnalysisOperation,
} from "../../ports/AnalysisProvider.js";
import type { AnalysisError } from "../../domain/analysisErrorBase.js";
import {
  AnalysisCancelledError,
  AnalysisCapabilityUnavailableError,
  AnalysisOutputError,
} from "../../domain/analysisErrorCore.js";
import { EnhancedTools } from "../EnhancedTools.js";
import {
  nativeInvestigationGraphSchema,
  nativeInvestigationTraceSchema,
} from "../../domain/native/nativeInvestigationGraph.js";
import { err, ok } from "../../domain/result.js";
import type { Result } from "../../domain/result.js";

const target = "a".repeat(64);
const provider = { id: "fixture", name: "Fixture", version: "1" };
const methodName = "-[BuildViewController buildTapped:]";
const methodSymbol = {
  primary: true,
  dynamic: false,
  external: false,
  type: "function",
  source: "user_defined",
};
const methodInventoryEntry = {
  address: "0x1000",
  value: methodName,
  symbol: methodSymbol,
};

const evidence = [
  {
    kind: "interface_builder_resource" as const,
    description: "Fixture UI archive",
    location: { address: null, file_offset: null },
    artifact_path: null,
    artifact_sha256: null,
  },
];
type InputGraph = z.input<typeof nativeInvestigationGraphSchema>;
type InputNode = InputGraph["nodes"][number];
const node = (
  id: string,
  kind: InputNode["kind"],
  name: string,
  facts: Partial<Pick<InputNode, "attributes" | "location">> = {},
): InputNode => ({
  id,
  kind,
  name,
  location: null,
  attributes: {},
  evidence,
  ...facts,
});
const edge = (
  id: string,
  from: string,
  to: string,
  relation: InputGraph["edges"][number]["relation"],
) => ({
  id,
  from,
  to,
  relation,
  resolution: "observed" as const,
  evidence,
  limitations: [],
});

const graph = {
  target_sha256: target,
  provider: {
    id: provider.id,
    version: provider.version,
    tool_version: "fixture",
  },
  nodes: [
    node("button", "control", "Build", {
      attributes: {
        class_name: "UIButton",
        interface_builder_object_id: "ib-42",
      },
    }),
    node("action", "action", "buildTapped:", {
      attributes: { selector: "buildTapped:" },
    }),
    node("controller", "view_controller", "BuildViewController", {
      attributes: { class_name: "BuildViewController" },
    }),
    node("selector", "objc_selector", "buildTapped:"),
  ],
  edges: [
    edge("button-action", "button", "action", "target_action"),
    edge("action-selector", "action", "selector", "target_action"),
    edge("action-controller", "action", "controller", "target_action"),
  ],
  coverage: [],
  truncated: false,
};

const execution = (
  operation: AnalysisOperation,
  result: unknown,
  sha256 = target,
) =>
  ok(
    createAnalysisExecution(result, provider, {
      subject: {
        sha256,
        path: "/fixture.app",
        format: "mach-o",
        architecture: "arm64",
      },
    }),
  );

const testAnalysis = (
  overrides: Partial<
    Record<
      AnalysisOperation,
      (
        parameters: Readonly<Record<string, unknown>>,
      ) => Result<AnalysisExecution, AnalysisError>
    >
  > = {},
  uiGraph: z.input<typeof nativeInvestigationGraphSchema> = graph,
) => ({
  execute: async (
    operation: AnalysisOperation,
    parameters: Readonly<Record<string, unknown>>,
  ): Promise<Result<AnalysisExecution, AnalysisError>> => {
    const override = overrides[operation];
    if (override !== undefined) return override(parameters);
    switch (operation) {
      case "procedure_address":
        return err(
          new AnalysisCapabilityUnavailableError(
            "fixture",
            operation,
            "Seed not available",
          ),
        );
      case "procedure_references":
        return err(
          new AnalysisCapabilityUnavailableError(
            "fixture",
            operation,
            "No typed reference reader in fixture",
          ),
        );
      case "inspect_native_dispatch_metadata":
        return err(
          new AnalysisCapabilityUnavailableError(
            "fixture",
            operation,
            "No binary metadata reader in fixture",
          ),
        );
      case "decode_interface_builder":
        return execution(operation, {
          target_sha256: target,
          documents: [
            {
              relative_path: "Base.lproj/Main.nib",
              archive_sha256: "b".repeat(64),
              document_kind: "nib",
              object_count: 4,
              connection_count: 3,
              hierarchy_complete: true,
            },
          ],
          graph: uiGraph,
          limitations: [],
        });
      case "list_names":
        return execution(operation, [
          { address: "0x1000", value: "-[BuildViewController buildTapped:]" },
        ]);
      case "procedure_callees":
        return execution(
          operation,
          parameters.procedure === "0x1000" ? ["0x2000"] : [],
        );
      default:
        throw new Error(`Unexpected provider operation: ${operation}`);
    }
  },
});

const traceUi = (
  overrides: Parameters<typeof testAnalysis>[0] = {},
  parameters: Readonly<Record<string, unknown>> = { action: "buildTapped:" },
  uiGraph: InputGraph = graph,
) =>
  new EnhancedTools(testAnalysis(overrides, uiGraph)).execute(
    "trace_native_ui_action",
    parameters,
  );

const parsedTrace = async (...args: Parameters<typeof traceUi>) => {
  const result = await traceUi(...args);
  if (!result.ok) throw result.error;
  return nativeInvestigationTraceSchema.parse(result.value);
};

describe("native UI action trace", () => {
  it("retains Hopper targetless call evidence alongside fallback callee routes", async () => {
    const trace = await parsedTrace(
      {
        procedure_address: () => execution("procedure_address", "0x1000"),
        procedure_references: (parameters) =>
          ok(
            createAnalysisExecution(
              {
                reference_kinds_available: false,
                references: [],
                unresolved_calls:
                  parameters.procedure === "0x1000"
                    ? [{ address: "0x1008", reason: "No static target" }]
                    : [],
              },
              { id: "hopper", name: "Hopper", version: "fixture" },
            ),
          ),
      },
      { action: "0x1000" },
    );
    expect(trace.edges).toContainEqual(
      expect.objectContaining({
        relation: "provider_call",
        to: "native:function:0x2000",
      }),
    );
    expect(trace.unresolved).toContainEqual(
      expect.objectContaining({
        from: "native:function:0x1000",
        to: null,
        reason: "No static target",
        evidence: [
          expect.objectContaining({
            description: "Hopper reported an unresolved call: No static target",
            location: { address: "0x1008", file_offset: null },
            artifact_sha256: target,
          }),
        ],
      }),
    );
  });
  it("carries source-owned reference limitations into trace output without changing coverage", async () => {
    const limitation = "SEH handler targets may be outside the function body.";
    const run = async (limitations: readonly string[]) => {
      const trace = await parsedTrace(
        {
          procedure_address: () => execution("procedure_address", "0x1000"),
          procedure_references: () =>
            ok(
              createAnalysisExecution(
                {
                  reference_kinds_available: false,
                  references: [],
                  unresolved_calls: [],
                },
                { id: "ghidra", name: "Ghidra", version: "fixture" },
                { limitations },
              ),
            ),
          procedure_callees: (parameters) =>
            execution(
              "procedure_callees",
              parameters.procedure === "0x1000" ? ["0x2000"] : [],
            ),
        },
        { action: "0x1000" },
      );
      return trace;
    };

    const withSourceLimitation = await run([limitation]);
    const withoutSourceLimitation = await run([]);

    expect(withSourceLimitation.limitations).toContain(
      `Ghidra (ghidra fixture) procedure_references: ${limitation}`,
    );
    expect(
      withSourceLimitation.limitations.filter((entry) =>
        entry.endsWith(`procedure_references: ${limitation}`),
      ),
    ).toHaveLength(1);
    expect(withSourceLimitation.coverage).toEqual(
      withoutSourceLimitation.coverage,
    );
    expect(withSourceLimitation.coverage).toContainEqual(
      expect.objectContaining({
        facet: "static_native_calls",
        status: "partial",
      }),
    );
  });
});

describe("native UI action seed resolution", () => {
  it("accepts an explicit native seed without an authored UI connection", async () => {
    const result = await traceUi(
      {
        procedure_address: () => execution("procedure_address", "0x1000"),
      },
      { action: "0x1000" },
    );
    expect(result).toMatchObject({
      ok: true,
      value: {
        start: "native:function:0x1000",
        nodes: expect.arrayContaining([
          expect.objectContaining({ id: "native:function:0x2000" }),
        ]),
      },
    });
  });
  it.each(["", null, 0, { address: "0x1000" }])(
    "rejects a malformed provider canonical seed address: %j",
    async (address) => {
      let traversed = false;
      const result = await traceUi(
        {
          procedure_address: () => execution("procedure_address", address),
          procedure_callees: () => {
            traversed = true;
            return execution("procedure_callees", []);
          },
        },
        { action: "missing-selector" },
      );

      expect(result).toMatchObject({
        ok: false,
        error: {
          _tag: "AnalysisOutputError",
          operation: "procedure_address",
          reason: "provider returned no canonical procedure address",
        },
      });
      expect(traversed).toBe(false);
    },
  );
  it("builds the evidence path from provider names with declared symbol facts", async () => {
    const tools = new EnhancedTools(
      testAnalysis({
        list_names: () => execution("list_names", [methodInventoryEntry]),
      }),
    );
    const result = await tools.execute("trace_native_ui_action", {
      action: "buildTapped:",
    });
    if (!result.ok) throw result.error;
    const trace = nativeInvestigationTraceSchema.parse(result.value);
    expect(trace.start).toBe("action");
    expect(trace.nodes.map(({ id }) => id)).toContain("native:function:0x1000");
    expect(trace.nodes.map(({ id }) => id)).toContain("native:function:0x2000");
    expect(trace.edges).toContainEqual(
      expect.objectContaining({
        relation: "objc_dispatch",
        resolution: "inferred",
      }),
    );
    expect(trace.edges).toContainEqual(
      expect.objectContaining({
        relation: "provider_call",
        to: "native:function:0x2000",
      }),
    );
    expect(trace.coverage).toContainEqual(
      expect.objectContaining({
        facet: "cross_function_value_flow",
        status: "unsupported",
      }),
    );
  });
});

describe("native dispatch candidate identity", () => {
  it.each([
    ["0x1000", "0x3000"],
    ["ram:0x1000", "rom:0x1000"],
  ])(
    "keeps same-selector implementation alternatives unresolved: %j and %j",
    async (left, right) => {
      for (const addresses of [
        [left, right],
        [right, left],
      ]) {
        const trace = await parsedTrace({
          list_names: () =>
            execution(
              "list_names",
              addresses.map((address) => ({
                ...methodInventoryEntry,
                address,
              })),
            ),
        });
        const dispatch = trace.unresolved.find(
          ({ relation }) => relation === "objc_dispatch",
        );
        expect(dispatch).toMatchObject({
          to: null,
          resolution: "unresolved",
          reason: "selector_has_multiple_candidate_implementations",
        });
        expect(
          dispatch?.evidence.map(({ location }) => location.address),
        ).toEqual(expect.arrayContaining(addresses));
      }
    },
  );

  it("uses one canonical function node for equivalent coordinate spellings", async () => {
    const addresses = ["0x1000", "0X001000"];
    for (const ordered of [addresses, [...addresses].reverse()]) {
      const trace = await parsedTrace({
        list_names: () =>
          execution(
            "list_names",
            ordered.map((address) => ({ ...methodInventoryEntry, address })),
          ),
      });
      const dispatch = trace.edges.find(
        ({ relation }) => relation === "objc_dispatch",
      );
      expect(dispatch).toMatchObject({
        to: "native:function:0x1000",
        resolution: "inferred",
      });
      expect(
        dispatch?.evidence.map(({ location }) => location.address),
      ).toEqual(expect.arrayContaining(addresses));
    }
  });
});

describe("native UI action selector origin", () => {
  it("marks provider-reported function addresses as derived and the action seed as caller-supplied", async () => {
    const inner = testAnalysis({
      procedure_address: () => execution("procedure_address", "0x1000"),
    });
    const recorded: { operation: string; origin: unknown }[] = [];

    const result = await new EnhancedTools({
      execute: async (operation, parameters, options) => {
        recorded.push({ operation, origin: options?.selectorOrigin });
        return inner.execute(operation, parameters);
      },
    }).execute("trace_native_ui_action", { action: "0x1000" });

    expect(result.ok, "the trace completes").toBe(true);
    expect(
      recorded
        .filter(({ operation }) => operation === "procedure_address")
        .map(({ origin }) => origin),
      "the caller's action seed carries no provider origin",
    ).toEqual([undefined]);
    const probes = recorded.filter(
      ({ operation }) =>
        operation === "procedure_references" ||
        operation === "procedure_callees",
    );
    expect(probes.length, "relationships were probed").toBeGreaterThan(0);
    expect(
      probes.every(({ origin }) => origin === "provider"),
      "every relationship probe uses a provider-reported address",
    ).toBe(true);
  });
});

describe("bounded native UI tracing", () => {
  it("continues handler traversal from its own depth when another UI branch is deeper", async () => {
    const deepGraph = {
      ...graph,
      nodes: [
        ...graph.nodes,
        node("view", "view", "Container"),
        node("nested-view", "view", "Nested container"),
      ],
      edges: [
        ...graph.edges,
        edge("controller-view", "controller", "view", "contains"),
        edge("view-nested-view", "view", "nested-view", "contains"),
      ],
    };
    const result = await traceUi(
      {},
      { action: "buildTapped:", max_depth: 3 },
      deepGraph,
    );

    if (!result.ok) throw result.error;
    expect(
      nativeInvestigationTraceSchema
        .parse(result.value)
        .nodes.map(({ id }) => id),
    ).toContain("native:function:0x2000");
  });

  it("returns a typed input error for malformed direct metadata requests", async () => {
    const result = await new EnhancedTools(testAnalysis()).execute(
      "inspect_native_dispatch_metadata",
      { max_records: 0 },
    );

    expect(result).toMatchObject({
      ok: false,
      error: { _tag: "AnalysisInputError" },
    });
  });
});

describe("native dispatch inventory", () => {
  it.each([
    { label: "plain value", entry: { address: "0x1000", value: methodName } },
    { label: "value with symbol facts", entry: methodInventoryEntry },
  ])(
    "binds $label inventory to the target without overstating dispatch coverage",
    async ({ entry }) => {
      const result = await new EnhancedTools(
        testAnalysis({
          list_names: () => execution("list_names", [entry]),
        }),
      ).execute("inspect_native_dispatch_metadata", { max_records: 10 });

      expect(result).toMatchObject({
        ok: true,
        value: {
          target_sha256: target,
          provider,
          result: {
            objc_dispatch_implementations: [
              {
                class_name: "BuildViewController",
                selector: "buildTapped:",
                implementation_address: "0x1000",
                decode: { status: "partial", reason: "symbol_name_only" },
              },
            ],
            coverage: expect.arrayContaining([
              expect.objectContaining({
                facet: "objc_dispatch_implementations",
                status: "partial",
              }),
              expect.objectContaining({
                facet: "swift_dispatch_tables",
                status: "unsupported",
              }),
              expect.objectContaining({
                facet: "relative_pointers",
                status: "unsupported",
              }),
            ]),
          },
        },
      });
    },
  );

  it.each([
    {
      label: "legacy name with symbol facts",
      entry: { address: "0x1000", name: methodName, symbol: methodSymbol },
    },
    {
      label: "malformed symbol flag",
      entry: {
        ...methodInventoryEntry,
        symbol: { ...methodSymbol, primary: "true" },
      },
    },
    {
      label: "unknown symbol source",
      entry: {
        ...methodInventoryEntry,
        symbol: { ...methodSymbol, source: "unknown" },
      },
    },
    {
      label: "incomplete symbol",
      entry: { ...methodInventoryEntry, symbol: { primary: true } },
    },
    {
      label: "malformed legacy symbol",
      entry: { address: "0x1000", name: methodName, symbol: null },
    },
    {
      label: "malformed address",
      entry: { ...methodInventoryEntry, address: 4096 },
    },
    {
      label: "malformed value with a legacy name",
      entry: { ...methodInventoryEntry, value: 42, name: methodName },
    },
  ])(
    "rejects $label inventory in both dispatch consumers",
    async ({ entry }) => {
      const tools = new EnhancedTools(
        testAnalysis({
          list_names: () => execution("list_names", [entry]),
        }),
      );
      for (const [operation, parameters] of [
        ["inspect_native_dispatch_metadata", { max_records: 10 }],
        ["trace_native_ui_action", { action: "buildTapped:" }],
      ] as const) {
        expect(await tools.execute(operation, parameters)).toMatchObject({
          ok: false,
          error: {
            _tag: "AnalysisOutputError",
            operation: "list_names",
            reason: "Provider returned an invalid name inventory",
          },
        });
      }
    },
  );

  it("accepts an inventory row with an undeclared provider field in both dispatch consumers", async () => {
    const tools = new EnhancedTools(
      testAnalysis({
        list_names: () =>
          execution("list_names", [
            { ...methodInventoryEntry, provider_rank: 1 },
          ]),
      }),
    );
    for (const [operation, parameters] of [
      ["inspect_native_dispatch_metadata", { max_records: 10 }],
      ["trace_native_ui_action", { action: "buildTapped:" }],
    ] as const) {
      const result = await tools.execute(operation, parameters);
      expect(result.ok ? null : result.error._tag).not.toBe(
        "AnalysisOutputError",
      );
    }
  });
});

describe("native UI query outcomes", () => {
  it("resolves a control object ID through its authored action edge", async () => {
    const tools = new EnhancedTools(testAnalysis());
    const result = await tools.execute("trace_native_ui_action", {
      action: "ib-42",
    });
    if (!result.ok) throw result.error;
    expect(result.value).toMatchObject({ start: "action" });
  });

  it("rejects UI and native observations with different target identities", async () => {
    const tools = new EnhancedTools(
      testAnalysis({
        list_names: () => execution("list_names", [], "c".repeat(64)),
      }),
    );
    const result = await tools.execute("trace_native_ui_action", {
      action: "buildTapped:",
    });
    expect(result).toMatchObject({
      ok: false,
      error: {
        _tag: "AnalysisOutputError",
        operation: "decode_interface_builder",
      },
    });
  });

  it("returns candidates and a reason for an ambiguous selector", async () => {
    const duplicateGraph = {
      ...graph,
      nodes: [
        ...graph.nodes,
        {
          ...graph.nodes[1],
          id: "second-action",
        },
      ],
    };
    const tools = new EnhancedTools(
      testAnalysis({
        decode_interface_builder: () =>
          execution("decode_interface_builder", {
            target_sha256: target,
            documents: [],
            graph: duplicateGraph,
            limitations: [],
          }),
      }),
    );
    const result = await tools.execute("trace_native_ui_action", {
      action: "buildTapped:",
    });
    if (!result.ok) throw result.error;
    expect(result.value).toMatchObject({
      reason: "action_selector_matches_multiple_ui_connections",
      nodes: [{ id: "action" }, { id: "second-action" }],
    });
  });

  it("retains decoder truncation coverage when the action is absent", async () => {
    const boundedGraph = {
      ...graph,
      coverage: [
        {
          facet: "objects:Main.nib",
          status: "partial" as const,
          reason: "object_limit_reached",
          examined: 2,
          omitted: 1,
        },
      ],
      truncated: true,
    };
    const result = await traceUi(
      {},
      { action: "missing-selector" },
      boundedGraph,
    );

    expect(result).toMatchObject({ ok: true, value: { truncated: true } });
    if (!result.ok) return;
    expect(result.value).toHaveProperty("coverage");
    expect(result.value).toMatchObject({
      coverage: expect.arrayContaining([
        expect.objectContaining({
          facet: "objects:Main.nib",
          status: "partial",
          reason: "object_limit_reached",
        }),
      ]),
    });
  });

  it("returns native seed resolution failures instead of reporting not found", async () => {
    const result = await traceUi(
      {
        procedure_address: () =>
          err(
            new AnalysisOutputError(
              "procedure_address",
              "invalid address response",
            ),
          ),
      },
      { action: "missing-selector" },
    );

    expect(result).toMatchObject({
      ok: false,
      error: { _tag: "AnalysisOutputError", operation: "procedure_address" },
    });
  });

  it("returns cancellation instead of a successful trace during callee expansion", async () => {
    const result = await traceUi({
      procedure_callees: () =>
        err(new AnalysisCancelledError("procedure_callees")),
    });

    expect(result).toMatchObject({
      ok: false,
      error: { _tag: "AnalysisCancelledError", operation: "procedure_callees" },
    });
  });

  it("reports only callees left unprocessed by the edge limit", async () => {
    const trace = await parsedTrace(
      {
        procedure_callees: (parameters) =>
          execution(
            "procedure_callees",
            parameters.procedure === "0x1000"
              ? ["0x2000", "0x2001", "0x2002"]
              : [],
          ),
      },
      {
        action: "buildTapped:",
        max_depth: 4,
        max_edges: 5,
      },
    );

    expect(trace).toMatchObject({
      coverage: expect.arrayContaining([
        expect.objectContaining({
          facet: "static_native_calls",
          status: "partial",
          omitted: 1,
        }),
      ]),
    });
  });
});

describe("native UI trace boundaries", () => {
  it("retains unresolved dispatch evidence during callee expansion", async () => {
    const trace = await parsedTrace({
      list_names: () => execution("list_names", []),
    });

    expect(trace).toMatchObject({
      unresolved: [
        expect.objectContaining({
          relation: "objc_dispatch",
          resolution: "unresolved",
        }),
      ],
    });
  });

  it("returns cancellation when archive decoding is cancelled", async () => {
    const result = await traceUi({
      decode_interface_builder: () =>
        err(new AnalysisCancelledError("decode_interface_builder")),
    });

    expect(result).toMatchObject({
      ok: false,
      error: {
        _tag: "AnalysisCancelledError",
        operation: "decode_interface_builder",
      },
    });
  });

  it("matches a handler listed after 5,000 unrelated names", async () => {
    const names = Array.from({ length: 5_000 }, (_, index) => ({
      address: `0x${(index + 1).toString(16)}`,
      value: `unrelated_symbol_${index}`,
    }));
    names.push({
      address: "0x2000",
      value: "-[BuildViewController buildTapped:]",
    });
    const trace = await parsedTrace({
      list_names: () => execution("list_names", names),
    });

    expect(trace).toMatchObject({
      nodes: expect.arrayContaining([
        expect.objectContaining({ id: "native:function:0x2000" }),
      ]),
    });
  });

  it("counts edges removed with nodes in bounded graph coverage", async () => {
    const trace = await parsedTrace(
      {},
      { action: "missing-selector", max_nodes: 1 },
    );

    expect(trace).toMatchObject({
      coverage: expect.arrayContaining([
        expect.objectContaining({
          facet: "interface_builder_graph",
          status: "partial",
          omitted: 8,
        }),
      ]),
    });
  });
});

it("retains both initial cleanup owners until each lease releases", async () => {
  const failure = (operation: string, resource: string) =>
    new AnalysisCapabilityUnavailableError(
      provider.id,
      operation,
      "unavailable",
      { cleanup: { reason: "release failed", resources: [resource] } },
    );
  const ui = failure("decode_interface_builder", "ui-owner");
  const metadata = failure(
    "inspect_native_dispatch_metadata",
    "metadata-owner",
  );
  const uiLease = new AnalysisCleanupLease(async () => {}, ["ui-owner"]);
  const metadataLease = new AnalysisCleanupLease(async () => {}, [
    "metadata-owner",
  ]);
  uiLease.bindCleanupError(ui);
  metadataLease.bindCleanupError(metadata);
  const result = await traceUi(
    {
      decode_interface_builder: () => err(ui),
      inspect_native_dispatch_metadata: () => err(metadata),
    },
    { action: "0x1000" },
  );
  if (result.ok) throw new Error("Expected cleanup error");
  expect(result.error.cleanupPrimary).toBe(metadata);
  expect(result.error.cleanupResources).toEqual(
    expect.arrayContaining(["ui-owner", "metadata-owner"]),
  );
  await uiLease.release();
  expect(result.error.cleanupIncomplete).toBe(true);
  expect(result.error.cleanupResources).toEqual(["metadata-owner"]);
  await metadataLease.release();
  expect(result.error.cleanupIncomplete).toBe(false);
  expect(result.error.cleanupResources).toEqual([]);
  expect(result.error.cleanupPrimary).toBe(metadata);
});

it.each([
  { max_depth: 4, truncated: true, reason: "source_graph_truncated" },
  { max_depth: 0, truncated: true, reason: "max_depth_reached" },
  { max_depth: 0, truncated: false, reason: "max_depth_reached" },
])(
  "retains decoder coverage alongside $reason (source truncated: $truncated)",
  async ({ max_depth, truncated, reason }) => {
    const coverage = {
      facet: "objects:Main.nib",
      status: "partial" as const,
      reason: "object_limit_reached",
      examined: 2,
      omitted: 1,
    };
    const trace = await parsedTrace(
      {
        list_names: () => execution("list_names", []),
      },
      {
        action: "buildTapped:",
        max_depth,
      },
      { ...graph, truncated, coverage: [coverage] },
    );
    expect(trace).toMatchObject({ truncated: true, reason });
    expect(trace).toHaveProperty(
      "coverage",
      expect.arrayContaining([coverage]),
    );
    if (truncated)
      expect(trace.limitations).toContain(
        "The supplied graph was truncated; relationships omitted from that source remain unknown.",
      );
    else
      expect(trace.limitations).not.toContain(
        "The supplied graph was truncated; relationships omitted from that source remain unknown.",
      );
  },
);

it("retains measured UI output bounds without guessing a source truncation cause", async () => {
  const trace = await parsedTrace(
    {
      list_names: () => execution("list_names", []),
    },
    { action: "buildTapped:", max_edges: 1 },
  );
  expect(trace).toMatchObject({
    truncated: true,
    reason: "native_trace_output_bound_reached",
  });
  expect(trace.limitations).not.toContain(
    "The supplied graph was truncated; relationships omitted from that source remain unknown.",
  );
  expect(trace.coverage).toContainEqual(
    expect.objectContaining({
      facet: "interface_builder_graph",
      status: "partial",
      reason: "native_trace_output_bounds_reached",
    }),
  );
  expect(
    trace.coverage.find(({ facet }) => facet === "interface_builder_graph")
      ?.omitted,
  ).toBeGreaterThan(0);
});

it.each([
  { extraUiBranch: false, reason: "native_call_traversal_bound_reached" },
  { extraUiBranch: true, reason: "max_depth_reached" },
])(
  "retains measured native and UI cutoffs (UI branch: $extraUiBranch)",
  async ({ extraUiBranch, reason }) => {
    const uiGraph = extraUiBranch
      ? {
          ...graph,
          nodes: [
            ...graph.nodes,
            ...["nested", "deeper"].map((id) => ({ ...graph.nodes[0]!, id })),
          ],
          edges: [
            ...graph.edges,
            ...[
              { from: "controller", to: "nested" },
              { from: "nested", to: "deeper" },
            ].map(({ from, to }) => ({
              ...graph.edges[0]!,
              id: `${from}:${to}`,
              from,
              to,
              relation: "contains" as const,
            })),
          ],
        }
      : graph;
    const trace = await parsedTrace(
      {
        list_names: () => execution("list_names", [methodInventoryEntry]),
      },
      {
        action: "buildTapped:",
        max_depth: 2,
      },
      uiGraph,
    );
    expect(trace).toMatchObject({ truncated: true, reason });
    expect(trace).toHaveProperty(
      "coverage",
      expect.arrayContaining([
        expect.objectContaining({ facet: "static_native_calls", omitted: 1 }),
      ]),
    );
    if (extraUiBranch)
      expect(trace).toHaveProperty(
        "limitations",
        expect.arrayContaining([
          "Native call expansion stopped at a traversal bound.",
        ]),
      );
  },
);

it("keeps a complete UI graph trace untruncated when no bound is reached", async () => {
  const trace = await parsedTrace({
    list_names: () => execution("list_names", []),
  });
  expect(trace).toMatchObject({ truncated: false, reason: null });
  expect(trace).toHaveProperty(
    "limitations",
    expect.not.arrayContaining([
      "The supplied graph was truncated; relationships omitted from that source remain unknown.",
    ]),
  );
});

describe("native UI action archive coverage", () => {
  it("keeps archive coverage unknown when the decoder did not report it", async () => {
    const trace = async (
      coverage: z.input<typeof nativeInvestigationGraphSchema>["coverage"],
    ) => {
      const trace = await parsedTrace(
        {},
        { action: "missing-selector" },
        { ...graph, coverage },
      );
      return trace.coverage.filter(
        ({ facet }) => facet === "interface_builder_archives",
      );
    };
    expect(await trace([])).toEqual([
      {
        facet: "interface_builder_archives",
        status: "unknown",
        reason: "archive_decode_coverage_not_reported",
        examined: 1,
        omitted: null,
      },
    ]);
    const reported = {
      facet: "archive_decode",
      status: "partial" as const,
      reason: "archive_decode_failed",
      examined: 2,
      omitted: 1,
    };
    expect(await trace([reported])).toEqual([
      { ...reported, facet: "interface_builder_archives" },
    ]);
  });
});

describe("object-match action resolution and graph node depths", () => {
  it("resolves an Interface Builder object ID to its action and computes exact DAG expansion depths", async () => {
    const deepDiamondGraph = {
      ...graph,
      nodes: [
        ...graph.nodes,
        node(
          "native:function:0x1000",
          "function",
          "BuildViewController buildTapped:",
          { location: { address: "0x1000", file_offset: null } },
        ),
        node("helper-a", "function", "helperA", {
          location: { address: "0x2000", file_offset: null },
        }),
        node("helper-b", "function", "helperB", {
          location: { address: "0x3000", file_offset: null },
        }),
      ],
      edges: [
        ...graph.edges,
        {
          ...edge(
            "dispatch-direct",
            "selector",
            "native:function:0x1000",
            "objc_dispatch",
          ),
          resolution: "resolved" as const,
        },
        edge("fn-a", "native:function:0x1000", "helper-a", "direct_call"),
        edge("a-b", "helper-a", "helper-b", "direct_call"),
        edge("selector-a", "selector", "helper-a", "direct_call"),
      ],
    };
    const diamondTools = () =>
      new EnhancedTools(
        testAnalysis(
          {
            list_names: () => execution("list_names", [methodInventoryEntry]),
            procedure_callees: (params) =>
              execution(
                "procedure_callees",
                params.procedure === "0x3000" ? ["0x4000"] : [],
              ),
          },
          deepDiamondGraph,
        ),
      );
    const atDepth3 = await diamondTools().execute("trace_native_ui_action", {
      action: "button",
      max_depth: 3,
    });
    if (!atDepth3.ok) throw atDepth3.error;
    const parsed3 = nativeInvestigationTraceSchema.parse(atDepth3.value);
    expect(parsed3.start).toBe("action");
    expect(parsed3.truncated).toBe(true);
    expect(parsed3.nodes.map(({ id }) => id)).toEqual(
      expect.arrayContaining([
        "action",
        "native:function:0x1000",
        "helper-a",
        "helper-b",
      ]),
    );
    expect(parsed3.nodes.map(({ id }) => id)).not.toContain(
      "native:function:0x4000",
    );

    const atDepth4 = await diamondTools().execute("trace_native_ui_action", {
      action: "button",
      max_depth: 4,
    });
    if (!atDepth4.ok) throw atDepth4.error;
    const parsed4 = nativeInvestigationTraceSchema.parse(atDepth4.value);
    expect(parsed4.nodes.map(({ id }) => id)).toContain(
      "native:function:0x4000",
    );
  });
});
