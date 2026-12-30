import { createAnalysisExecutionEvidence } from "../../domain/analysisObservation.js";
import { describe, expect, it } from "vitest";
import { traceNativeValues as traceNativeValuesCore } from "./NativeValueTrace.js";
import { executeComposedWorkflow } from "../WorkflowEvidence.js";
import {
  createAnalysisExecution,
  type AnalysisOperationPort,
} from "../../ports/AnalysisProvider.js";
import { ghidraFunctionDossier } from "../../domain/ghidraValues.fixture.js";
import { functionDossierSchema } from "../../domain/native/functionDossier.js";
import { jsonValueSchema } from "../../domain/jsonValue.js";
import { nativeValueTraceSchema } from "../../domain/native/nativeValueTrace.js";
import {
  AnalysisCancelledError,
  AnalysisOutputError,
  AnalysisInputError,
  AnalysisResourceConstraintError,
} from "../../domain/analysisErrorCore.js";
import { NoBinaryOpenError } from "../../domain/configurationErrors.js";
import { ok, err } from "../../domain/result.js";
import {
  EXPECTED_UNRECORDED_VALUE_FLOW,
  nativeFlowDossier,
  pcodeOperation as node,
  pcodeScalar as scalar,
  staticValueGraph,
  valueTraceDiamond,
  valueTraceUnboundArguments,
  valueTraceProvider as provider,
  valueTraceSubject as subject,
} from "./NativeValueTrace.fixture.js";

const traceNativeValues: typeof traceNativeValuesCore = async (
  source,
  parameters,
  signal,
) => {
  const result = await executeComposedWorkflow(source, (observed) =>
    traceNativeValuesCore(observed, parameters, signal),
  );
  return result.ok ? ok(result.value.result) : result;
};

it("does not return a source ID without an Evidence owner", async () => {
  const result = await traceNativeValuesCore(valueTraceDiamond().port, {
    procedure: "0x1000",
  });
  expect(result.ok).toBe(false);
  if (!result.ok)
    expect(result.error._tag).toBe("AnalysisCapabilityUnavailableError");
});

const budgetUnknown = (procedure: string, reason: string) => ({
  procedure,
  address: null,
  reason,
});

const traced = async (
  port: AnalysisOperationPort,
  request: Record<string, unknown>,
) => {
  const result = await traceNativeValues(port, request);
  if (!result.ok) throw result.error;
  return nativeValueTraceSchema.parse(result.value);
};

const value = [{ ordinal: 0, name: "value", data_type: "/int" }];

const { port: analysis } = staticValueGraph(
  {
    "0x1000": { operations: [node("call", "0x1000", "CALL")] },
    "0x2000": {
      operations: [node("return", "0x2000", "RETURN")],
      parameters: value,
      parameter_uses: [{ ordinal: 0, use: "return", input_index: 1 }],
    },
  },
  { "0x1000": [{ destination: "0x2000", status: "direct" }] },
);

const singleProcedure = (
  facts: Parameters<typeof staticValueGraph>[0][string],
) => staticValueGraph({ "0x1000": facts }, {}).port;

const withoutValueFlow = (
  native_value_flow: Exclude<
    ReturnType<typeof functionDossierSchema.parse>["native_value_flow"],
    { available: true }
  >,
) => {
  const base = functionDossierSchema.parse(ghidraFunctionDossier());
  const port: AnalysisOperationPort = {
    execute: async () =>
      ok(
        createAnalysisExecution({ ...base, native_value_flow }, provider, {
          subject,
        }),
      ),
  };
  return { port, address: base.procedure.address };
};

describe("native value trace seed admission", () => {
  it("preserves the exact abort reason before attempting a seed", async () => {
    const reason = { request: "cancel before native trace" };
    const attempted: unknown[] = [];
    const result = await traceNativeValues(
      {
        execute: async (operation, parameters) => {
          attempted.push([operation, parameters]);
          return analysis.execute(operation, parameters);
        },
      },
      { procedure: "0x1000" },
      AbortSignal.abort(reason),
    );
    if (result.ok) throw new Error("Expected pre-seed cancellation");
    expect(result.error._tag).toBe("AnalysisCancelledError");
    expect(result.error.cause).toBe(reason);
    expect(attempted).toEqual([]);
  });

  it.each([
    new AnalysisInputError("analyze_function", {
      userMessage: "Unknown selector: missing",
    }),
    new NoBinaryOpenError(),
    new AnalysisResourceConstraintError(
      "analyze_function",
      "capacity",
      "Provider is busy",
      null,
      { retryable: true },
    ),
    new AnalysisCancelledError("analyze_function"),
  ])("preserves the original seed failure object: $_tag", async (failure) => {
    const attempted: unknown[] = [];
    const result = await traceNativeValues(
      {
        execute: async (operation, parameters) => {
          attempted.push([operation, parameters]);
          return err(failure);
        },
      },
      { procedure: "missing" },
    );
    if (result.ok) throw new Error("Expected seed failure");
    expect(result.error).toBe(failure);
    expect(attempted).toEqual([["analyze_function", { procedure: "missing" }]]);
  });

  it("retains a successful seed without def-use as a useful unknown trace", async () => {
    const { port, address } = withoutValueFlow(null);
    expect(await traced(port, { procedure: address })).toMatchObject({
      target_sha256: subject.sha256,
      decompilations: 1,
      procedures: [expect.objectContaining({ address })],
      unknowns: [budgetUnknown(address, EXPECTED_UNRECORDED_VALUE_FLOW)],
    });
  });

  it("preserves an explicit unavailable reason for that procedure", async () => {
    const reason = "selected procedure has no p-code model";
    const { port, address } = withoutValueFlow({
      available: false,
      reason,
      limitations: [],
    });
    const trace = await traced(port, { procedure: address });
    expect(trace.unknowns).toEqual([budgetUnknown(address, reason)]);
  });
});

describe("native value parameter-use node membership", () => {
  it("retains only parameter uses whose parameter nodes fit the node budget", async () => {
    const operationCount = 3_000;
    const parameterUseCount = 12_000;
    const procedureAddress = "0x1000";
    const largeAnalysis = singleProcedure({
      operations: Array.from({ length: operationCount }, (_, index) => ({
        ...node(`operation-${String(index)}`, procedureAddress, "MULTIEQUAL"),
        inputs: [scalar, scalar, scalar, scalar],
      })),
      parameters: value,
      parameter_uses: Array.from({ length: parameterUseCount }, (_, index) => ({
        ordinal: 0,
        use: `operation-${String(index % operationCount)}`,
        input_index: Math.floor(index / operationCount),
      })),
    });

    const includedResult = await traced(largeAnalysis, {
      procedure: procedureAddress,
      max_nodes: 20_000,
      max_edges: 40_000,
      offset: operationCount,
      limit: 1,
    });
    expect(includedResult).toMatchObject({
      total_nodes: operationCount + 1,
      total_edges: parameterUseCount,
      nodes: [
        expect.objectContaining({
          id: `${procedureAddress}/parameter:0`,
          kind: "parameter",
        }),
      ],
      page_truncated: true,
      traversal: { status: "complete" },
    });
    expect(includedResult.edges).toHaveLength(parameterUseCount);

    const omittedResult = await traced(largeAnalysis, {
      procedure: procedureAddress,
      max_nodes: operationCount,
      max_edges: 40_000,
      offset: operationCount - 1,
      limit: 1,
    });
    expect(omittedResult).toMatchObject({
      total_nodes: operationCount,
      total_edges: 0,
      nodes: [expect.objectContaining({ kind: "operation" })],
      edges: [],
      page_truncated: true,
      traversal: { status: "truncated", reasons: ["max_nodes"] },
    });
    expect(omittedResult.unknowns).toEqual([
      {
        procedure: procedureAddress,
        address: null,
        reason: "Node budget reached",
      },
    ]);
  });

  it.each([3, 4])(
    "keeps parameter identity separate from colliding operation IDs with max_nodes=%i",
    async (max_nodes) => {
      const address = "0x1000";
      const parsedResult = await traced(
        singleProcedure({
          operations: [
            node("parameter:0", address, "COPY"),
            node("parameter:0#1", address, "COPY"),
            node("use", address, "COPY"),
          ],
          parameters: value,
          parameter_uses: [{ ordinal: 0, use: "use", input_index: 1 }],
        }),
        { procedure: address, max_nodes },
      );
      expect(parsedResult).toMatchObject({
        total_nodes: max_nodes,
        total_edges: max_nodes === 3 ? 0 : 1,
        edges:
          max_nodes === 3
            ? []
            : [
                {
                  source: `${address}/parameter:0#2`,
                  target: `${address}/use`,
                  kind: "parameter-use",
                },
              ],
      });
      expect(
        parsedResult.nodes
          .filter(({ kind }) => kind === "operation")
          .map(({ id }) => id),
      ).toEqual([
        `${address}/parameter:0`,
        `${address}/parameter:0#1`,
        `${address}/use`,
      ]);
      expect(new Set(parsedResult.nodes.map(({ id }) => id)).size).toBe(
        max_nodes,
      );
    },
  );
});

describe("native value failed-callee traversal", () => {
  it("attempts a repeated failed selector once and still analyzes a later callee", async () => {
    const { port, analyzed: attempts } = staticValueGraph(
      {
        "0x1000": {
          operations: [
            node("bad-1", "0x1100", "CALL"),
            node("bad-2", "0x1104", "CALL"),
            node("good", "0x1108", "CALL"),
          ],
        },
        "0x3000": { operations: [] },
      },
      {
        "0x1100": [{ destination: "0x2000", status: "direct" }],
        "0x1104": [{ destination: "0x2000", status: "direct" }],
        "0x1108": [{ destination: "0x3000", status: "direct" }],
      },
      {
        failures: {
          "0x2000": new AnalysisOutputError(
            "analyze_function",
            "Callee unavailable",
          ),
        },
      },
    );
    const expectedCalls = [
      { source: "0x1000/bad-1", target: "0x2000" },
      { source: "0x1000/bad-2", target: "0x2000" },
      { source: "0x1000/good", target: "0x3000" },
    ];
    for (let run = 0; run < 2; run++) {
      attempts.length = 0;
      const trace = await traced(port, {
        procedure: "0x1000",
        max_functions: 3,
      });
      expect(attempts).toEqual(["0x1000", "0x2000", "0x3000"]);
      expect(trace.decompilations).toBe(3);
      expect(trace.procedures.map(({ address }) => address)).toEqual([
        "0x1000",
        "0x3000",
      ]);
      expect(trace.unknowns).toContainEqual({
        procedure: "0x2000",
        address: null,
        reason: expect.stringContaining("Callee unavailable"),
      });
      expect(
        trace.edges
          .filter(({ kind }) => kind === "call")
          .map(({ source, target }) => ({ source, target })),
      ).toEqual(expectedCalls);
      expect(trace).toMatchObject({
        page_truncated: false,
        traversal: { status: "complete" },
        truncated: false,
      });
    }
    const cappedTrace = await traced(port, {
      procedure: "0x1000",
      max_functions: 3,
      max_edges: 2,
    });
    expect(
      cappedTrace.edges.map(({ source, target }) => ({ source, target })),
    ).toEqual(expectedCalls.slice(0, 2));
    expect(cappedTrace).toMatchObject({
      page_truncated: false,
      traversal: { status: "truncated", reasons: ["max_edges"] },
      truncated: true,
    });
    expect(cappedTrace.unknowns).toContainEqual({
      procedure: "0x1000",
      address: null,
      reason: "Edge budget reached",
    });
  });
});

it("preserves and deduplicates source limitations across functions and call targets", async () => {
  const { limitations } = await traced(
    staticValueGraph(
      {
        "0x1000": {
          operations: [node("call", "0x1000", "CALL")],
          limitations: ["Shared provider caveat."],
        },
        "0x2000": {
          operations: [],
          limitations: ["Shared provider caveat.", "Callee-specific caveat."],
        },
      },
      { "0x1000": [{ destination: "0x2000", status: "direct" }] },
      { callLimitations: ["Only static call sites are included."] },
    ).port,
    { procedure: "0x1000", max_functions: 2 },
  );
  expect(limitations).toEqual(
    expect.arrayContaining([
      "Fixture (fixture 1) analyze_function: Callee-specific caveat.",
      "Fixture (fixture 1) resolve_native_call_targets: Only static call sites are included.",
    ]),
  );
  expect(
    limitations.filter((item) => item.includes("Shared provider caveat.")),
  ).toEqual(["Fixture (fixture 1) analyze_function: Shared provider caveat."]);
});

describe("native value call-binding fan-out", () => {
  it("preserves binding order and edge-budget behavior for repeated callees", async () => {
    const callCount = 128;
    const callerAddress = "0x1000";
    const calleeAddress = "0x2000";
    const callAddress = (index: number) =>
      `0x${(0x1000 + index * 4).toString(16)}`;
    const calls = Array.from({ length: callCount }, (_, index) => index);
    const { port: fanoutAnalysis } = staticValueGraph(
      {
        [callerAddress]: {
          operations: calls.map((index) => ({
            ...node(`call-${index}`, callAddress(index), "CALL"),
            sequence: index,
          })),
        },
        [calleeAddress]: {
          operations: [node("return", calleeAddress, "RETURN")],
          parameters: value,
        },
      },
      Object.fromEntries(
        calls.map((index) => [
          callAddress(index),
          [{ destination: calleeAddress, status: "direct" as const }],
        ]),
      ),
    );
    const expectedEdges = [
      ...Array.from({ length: callCount }, (_, index) => ({
        source: `${callerAddress}/call-${index}`,
        target: calleeAddress,
        input_index: null,
        kind: "call",
      })),
      ...Array.from({ length: callCount }, (_, index) => [
        {
          source: `${callerAddress}/call-${index}`,
          target: `${calleeAddress}/parameter:0`,
          input_index: 1,
          kind: "argument-binding",
        },
        {
          source: `${calleeAddress}/return`,
          target: `${callerAddress}/call-${index}`,
          input_index: 1,
          kind: "return-binding",
        },
      ]).flat(),
    ];
    const request = {
      procedure: callerAddress,
      max_functions: 2,
      max_call_sites: callCount,
      max_nodes: callCount + 2,
      max_edges: callCount * 3,
      limit: callCount + 2,
    };

    const completeResult = await traced(fanoutAnalysis, request);
    const edgeShape = (edges: typeof completeResult.edges) =>
      edges.map(({ source, target, input_index, kind }) => ({
        source,
        target,
        input_index,
        kind,
      }));
    expect(completeResult).toMatchObject({
      total_nodes: callCount + 2,
      total_edges: callCount * 3,
      traversal: { status: "complete" },
      unknowns: [],
    });
    expect(edgeShape(completeResult.edges)).toEqual(expectedEdges);

    const cappedResult = await traced(fanoutAnalysis, {
      ...request,
      max_edges: callCount * 3 - 1,
    });
    expect(cappedResult).toMatchObject({
      total_nodes: callCount + 2,
      total_edges: callCount * 3 - 1,
      traversal: { status: "truncated", reasons: ["max_edges"] },
      unknowns: [budgetUnknown(callerAddress, "Edge budget reached")],
    });
    expect(edgeShape(cappedResult.edges)).toEqual(
      expectedEdges.slice(0, callCount * 3 - 1),
    );

    const nodeCappedResult = await traced(fanoutAnalysis, {
      ...request,
      max_nodes: callCount + 1,
    });
    expect(nodeCappedResult).toMatchObject({
      total_nodes: callCount + 1,
      total_edges: callCount * 2,
      traversal: { status: "truncated", reasons: ["max_nodes"] },
      unknowns: [
        budgetUnknown(calleeAddress, "Node budget reached"),
        ...Array.from({ length: callCount }, () => ({
          procedure: callerAddress,
          address: null,
          reason: `Parameter bindings for ${calleeAddress} are unavailable or omitted`,
        })),
      ],
    });
    expect(edgeShape(nodeCappedResult.edges)).toEqual(
      expectedEdges.filter(({ kind }) => kind !== "argument-binding"),
    );
  });
});

describe("bounded native value dependency composition", () => {
  it("returns typed cancellation when the caller aborts with the final provider reply", async () => {
    const controller = new AbortController();
    const reason = { request: "stop trace" };
    const result = await traceNativeValues(
      {
        execute: async (operation, parameters, options) => {
          const value = await analysis.execute(operation, parameters, options);
          if (parameters.procedure === "0x2000") controller.abort(reason);
          return value;
        },
      },
      { procedure: "0x1000" },
      controller.signal,
    );
    if (result.ok) throw new Error("Expected cancellation");
    expect(result.error._tag).toBe("AnalysisCancelledError");
    expect(result.error.cause).toBe(reason);
  });
});

describe("native value trace selector origin", () => {
  it("marks only the initial procedure as caller-supplied", async () => {
    const analyzed: { procedure: unknown; origin: unknown }[] = [];

    const result = await traceNativeValues(
      {
        execute: async (operation, parameters, options) => {
          if (operation === "analyze_function")
            analyzed.push({
              procedure: parameters.procedure,
              origin: options?.selectorOrigin,
            });
          return analysis.execute(operation, parameters, options);
        },
      },
      { procedure: "0x1000" },
    );

    expect(result.ok, "the trace completes").toBe(true);
    expect(
      analyzed,
      "the caller's procedure is unmarked and the discovered callee is provider-derived",
    ).toEqual([
      { procedure: "0x1000", origin: undefined },
      { procedure: "0x2000", origin: "provider" },
    ]);
  });
});

describe("native value node byte budgets", () => {
  it("stops admitting parameters after an operation exceeds the byte budget", async () => {
    const oversizedOperation = singleProcedure({
      operations: [node("use", "0x1000", "a".repeat(9 * 1024 * 1024))],
      parameters: value,
    });
    expect(
      await traced(oversizedOperation, { procedure: "0x1000" }),
    ).toMatchObject({
      traversal: { status: "truncated", reasons: ["node_payload_bytes"] },
      truncated: true,
      total_nodes: 0,
      total_edges: 0,
      nodes: [],
      edges: [],
      unknowns: [
        {
          procedure: "0x1000",
          address: null,
          reason: "Node payload budget reached",
        },
      ],
    });
  });

  it.each([
    { label: "plain text", name: "a".repeat(9 * 1024 * 1024) },
    { label: "JSON escapes", name: "\0".repeat(2 * 1024 * 1024) },
  ])("rejects an oversized parameter encoded with $label", async ({ name }) => {
    const trace = await traced(
      singleProcedure({
        operations: [
          node("parameter:0", "0x1000", "COPY"),
          node("use", "0x1000", "MULTIEQUAL"),
        ],
        parameters: [{ ordinal: 0, name, data_type: "/int" }],
        parameter_uses: [{ ordinal: 0, use: "use", input_index: 0 }],
      }),
      { procedure: "0x1000" },
    );
    expect(trace).toMatchObject({
      traversal: { status: "truncated", reasons: ["node_payload_bytes"] },
      truncated: true,
      total_nodes: 2,
      total_edges: 0,
      nodes: [
        expect.objectContaining({ kind: "operation" }),
        expect.objectContaining({ kind: "operation" }),
      ],
    });
  });

  it("shares the byte budget across operation and parameter nodes", async () => {
    const trace = await traced(
      singleProcedure({
        operations: [node("use", "0x1000", "MULTIEQUAL")],
        parameters: [0, 1].map((ordinal) => ({
          ordinal,
          name: "a".repeat(5 * 1024 * 1024),
          data_type: "/int",
        })),
        parameter_uses: [0, 1].map((ordinal) => ({
          ordinal,
          use: "use",
          input_index: ordinal,
        })),
      }),
      { procedure: "0x1000" },
    );
    expect(trace).toMatchObject({
      traversal: { status: "truncated", reasons: ["node_payload_bytes"] },
      truncated: true,
      total_nodes: 2,
      total_edges: 1,
    });
    expect(trace.nodes.map(({ id }) => id)).toEqual([
      "0x1000/use",
      "0x1000/parameter:0",
    ]);
    expect(trace.edges[0]?.source).toBe("0x1000/parameter:0");
    const retainedBytes = trace.nodes.reduce(
      (total, value) => total + Buffer.byteLength(JSON.stringify(value)),
      0,
    );
    expect(retainedBytes).toBeLessThanOrEqual(8 * 1024 * 1024);
  });
});

describe("native value byte-bound call bindings", () => {
  it("omits argument bindings to rejected callee parameter nodes", async () => {
    const trace = await traced(
      staticValueGraph(
        {
          "0x1000": { operations: [node("call", "0x1000", "CALL")] },
          "0x2000": {
            operations: [node("return", "0x2000", "RETURN")],
            parameters: [
              {
                ordinal: 0,
                name: "a".repeat(9 * 1024 * 1024),
                data_type: "/int",
              },
            ],
          },
        },
        { "0x1000": [{ destination: "0x2000", status: "direct" }] },
      ).port,
      { procedure: "0x1000" },
    );
    expect(trace).toMatchObject({
      traversal: { status: "truncated", reasons: ["node_payload_bytes"] },
      truncated: true,
    });
    expect(trace.nodes.map(({ kind }) => kind)).toEqual([
      "operation",
      "operation",
    ]);
    expect(trace.edges.map(({ kind }) => kind)).toEqual([
      "call",
      "return-binding",
    ]);
    expect(trace.unknowns).toContainEqual(
      expect.objectContaining({
        reason: "Parameter bindings for 0x2000 are unavailable or omitted",
      }),
    );
  });
});

describe("native value validation failure provenance", () => {
  it.each(["call-targets", "target-digest"] as const)(
    "retains the exact provider observation for invalid %s",
    async (failure) => {
      let expected:
        | ReturnType<typeof createAnalysisExecutionEvidence>
        | undefined;
      const result = await traceNativeValues(
        {
          execute: async (operation, parameters, options) => {
            const execution = await analysis.execute(
              operation,
              parameters,
              options,
            );
            if (!execution.ok) return execution;
            if (
              (failure === "call-targets" &&
                operation === "resolve_native_call_targets") ||
              (failure === "target-digest" && parameters.procedure === "0x2000")
            ) {
              const observation = {
                ...execution.value,
                ...(failure === "call-targets"
                  ? { result: { malformed: "call targets" } }
                  : { subject: { ...subject, sha256: "b".repeat(64) } }),
                rawResult: { original: "provider output" },
                limitations: ["Provider coverage is partial"],
              };
              expected = createAnalysisExecutionEvidence(
                operation,
                parameters,
                observation,
                "observed",
              );
              return ok(observation);
            }
            return execution;
          },
        },
        { procedure: "0x1000" },
      );
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error._tag).toBe("AnalysisOutputError");
      expect(expected).toBeDefined();
      expect(result.error.partialObservation).toEqual(expected);
    },
  );
});

const omittedBindings = (callee: string, callers: readonly string[]) =>
  callers.map((procedure) =>
    budgetUnknown(
      procedure,
      `Parameter bindings for ${callee} are unavailable or omitted`,
    ),
  );
const edgeKey = (edge: { source: string; target: string; kind: string }) =>
  `${edge.kind} ${edge.source} ${edge.target}`;

describe("native value trace page omission", () => {
  it("assembles every page of a complete trace without reporting traversal truncation", async () => {
    const { port } = valueTraceDiamond();
    const request = { procedure: "0x1000", max_depth: 1 };
    const complete = await traced(port, request);
    expect(complete).toMatchObject({
      total_nodes: 11,
      total_edges: 9,
      next_offset: null,
      page_truncated: false,
      traversal: { status: "complete" },
      truncated: false,
      unknowns: [],
    });
    const pages: (typeof complete)[] = [];
    for (let offset: number | null = 0; offset !== null;) {
      const page = await traced(port, { ...request, offset, limit: 2 });
      pages.push(page);
      offset = page.next_offset;
    }
    expect(pages).toHaveLength(6);
    for (const page of pages)
      expect(page).toMatchObject({
        total_nodes: 11,
        total_edges: 9,
        page_truncated: true,
        traversal: { status: "complete" },
        truncated: true,
        unknowns: [],
      });
    expect(pages.at(-1)).toMatchObject({ next_offset: null, nodes: [{}] });
    expect(pages.flatMap(({ nodes }) => nodes)).toEqual(complete.nodes);
    expect(pages.flatMap(({ edges }) => edges.map(edgeKey)).sort()).toEqual(
      complete.edges.map(edgeKey).sort(),
    );

    expect(await traced(port, { ...request, limit: 11 })).toMatchObject({
      next_offset: null,
      page_truncated: false,
      truncated: false,
    });
  });

  it("keeps a page beyond the retained nodes separate from traversal truncation", async () => {
    const { port } = valueTraceDiamond();
    expect(
      await traced(port, { procedure: "0x1000", max_depth: 1, offset: 100 }),
    ).toMatchObject({
      nodes: [],
      edges: [],
      total_nodes: 11,
      next_offset: null,
      page_truncated: true,
      traversal: { status: "complete" },
    });
  });

  it("does not report an exactly filled node or edge budget as truncation", async () => {
    const { port } = valueTraceDiamond();
    expect(
      await traced(port, {
        procedure: "0x1000",
        max_depth: 1,
        max_nodes: 11,
        max_edges: 9,
      }),
    ).toMatchObject({
      total_nodes: 11,
      total_edges: 9,
      traversal: { status: "complete" },
      truncated: false,
      unknowns: [],
    });
  });
});

describe("native value traversal budgets", () => {
  it.each([
    {
      label: "node",
      budgets: { max_nodes: 9 },
      reasons: ["max_nodes"],
      unknowns: [
        { procedure: "0x3000", address: null, reason: "Node budget reached" },
        ...omittedBindings("0x3000", ["0x1000", "0x2000"]),
      ],
      nodes: 9,
    },
    {
      label: "edge",
      budgets: { max_edges: 2 },
      reasons: ["max_edges"],
      unknowns: [
        { procedure: "0x1000", address: null, reason: "Edge budget reached" },
        ...omittedBindings("0x2000", ["0x1000"]),
      ],
      nodes: 4,
    },
    {
      label: "node and edge",
      budgets: { max_nodes: 9, max_edges: 4 },
      reasons: ["max_nodes", "max_edges"],
      unknowns: [
        { procedure: "0x3000", address: null, reason: "Node budget reached" },
        { procedure: "0x3000", address: null, reason: "Edge budget reached" },
        ...omittedBindings("0x3000", ["0x1000", "0x2000"]),
      ],
      nodes: 9,
    },
  ])(
    "names the observed $label budget on every page, including the last",
    async ({ budgets, reasons, unknowns, nodes }) => {
      const { port } = valueTraceDiamond();
      const request = { procedure: "0x1000", max_depth: 1, ...budgets };
      const unpaged = await traced(port, request);
      expect(unpaged).toMatchObject({
        total_nodes: nodes,
        next_offset: null,
        page_truncated: false,
        traversal: { status: "truncated", reasons },
        truncated: true,
        unknowns,
      });
      const last = await traced(port, {
        ...request,
        offset: nodes - 1,
        limit: 3,
      });
      expect(last).toMatchObject({
        nodes: [{ id: unpaged.nodes.at(-1)?.id }],
        next_offset: null,
        page_truncated: true,
        traversal: { status: "truncated", reasons },
        truncated: true,
        unknowns,
      });
    },
  );

  it("stops resolving call sites once the edge budget rejects a call", async () => {
    const { port, resolved, analyzed } = valueTraceDiamond();
    const trace = await traced(port, {
      procedure: "0x1000",
      max_depth: 1,
      max_edges: 1,
    });
    expect(trace).toMatchObject({
      traversal: { status: "truncated", reasons: ["max_edges"] },
      unknowns: [
        { procedure: "0x1000", address: null, reason: "Edge budget reached" },
      ],
    });
    expect(trace.edges.map(({ kind }) => kind)).toEqual(["def-use"]);
    expect(resolved).toEqual(["0x1004"]);
    expect(analyzed).toEqual(["0x1000"]);
  });
});

describe("native value traversal limits and policies", () => {
  it("reports a depth limit only when no shallower path analyzes the destination", async () => {
    const shared = valueTraceDiamond();
    expect(
      await traced(shared.port, { procedure: "0x1000", max_depth: 1 }),
    ).toMatchObject({ traversal: { status: "complete" }, unknowns: [] });
    expect(shared.analyzed).toEqual(["0x1000", "0x2000", "0x3000"]);

    expect(
      await traced(valueTraceDiamond().port, {
        procedure: "0x1000",
        max_depth: 0,
      }),
    ).toMatchObject({
      traversal: { status: "truncated", reasons: ["max_depth"] },
      unknowns: [
        {
          procedure: "0x1000",
          address: "0x1004",
          reason: "Call depth budget reached",
        },
        {
          procedure: "0x1000",
          address: "0x1008",
          reason: "Call depth budget reached",
        },
        ...omittedBindings("0x2000", ["0x1000"]),
        ...omittedBindings("0x3000", ["0x1000"]),
      ],
    });
  });

  it("attributes a queued destination to the decompilation budget, not depth", async () => {
    expect(
      await traced(valueTraceDiamond().port, {
        procedure: "0x1000",
        max_depth: 1,
        max_functions: 2,
      }),
    ).toMatchObject({
      decompilations: 2,
      traversal: { status: "truncated", reasons: ["max_functions"] },
      unknowns: [
        {
          procedure: "0x3000",
          address: null,
          reason: "decompilation budget reached",
        },
        ...omittedBindings("0x3000", ["0x1000", "0x2000"]),
      ],
    });
  });

  it("names call-site, provider p-code and ambiguous-candidate limits", async () => {
    expect(
      await traced(valueTraceDiamond().port, {
        procedure: "0x1000",
        max_depth: 1,
        max_call_sites: 1,
      }),
    ).toMatchObject({
      traversal: { status: "truncated", reasons: ["max_call_sites"] },
      unknowns: [
        {
          procedure: "0x1000",
          address: "0x1008",
          reason: "Call-site resolution budget reached",
        },
        {
          procedure: "0x2000",
          address: "0x2004",
          reason: "Call-site resolution budget reached",
        },
      ],
    });

    const limited = staticValueGraph(
      {
        "0x1000": {
          operations: [node("call", "0x1004", "CALL")],
          pcodeTruncated: true,
        },
      },
      { "0x1004": [{ destination: "0x2000", status: "candidate" }] },
    );
    expect(await traced(limited.port, { procedure: "0x1000" })).toMatchObject({
      edges: [{ kind: "call", status: "candidate" }],
      traversal: {
        status: "truncated",
        reasons: ["provider_pcode_truncated", "ambiguous_call_candidates"],
      },
      unknowns: [
        {
          procedure: "0x1000",
          address: null,
          reason: "Provider p-code was truncated",
        },
        {
          procedure: "0x1000",
          address: "0x1004",
          reason: "Ambiguous call candidates were not traversed",
        },
      ],
    });
    expect(limited.analyzed).toEqual(["0x1000"]);
  });
});

describe("recovered call input bindings", () => {
  it("locates recovered operands without inventing formal or variadic parameters", async () => {
    const trace = await traced(valueTraceUnboundArguments().port, {
      procedure: "0x1000",
    });
    const call = trace.nodes.find(({ id }) => id === "0x1000/call")!;
    expect(
      trace.edges.filter(({ kind }) => kind === "argument-binding"),
    ).toMatchObject([
      { source: call.id, target: "0x2000/parameter:0", input_index: 1 },
    ]);
    expect(trace.unknowns).toContainEqual({
      procedure: "0x1000",
      address: "0x1010",
      reason: expect.stringContaining("no recovered parameter binding"),
      call_inputs: {
        call_node_id: call.id,
        destination: "0x2000",
        evidence_id: call.evidence_id,
        input_indices: [2, 3],
      },
    });
    expect(trace.traversal).toEqual({ status: "complete" });
  });

  it("keeps binding facts when a second alias resolves to an already analyzed callee", async () => {
    const graph = staticValueGraph(
      {
        "0x1000": {
          operations: [
            node("call", "0x1010", "CALL"),
            node("again", "0x1020", "CALL"),
          ],
        },
        "0x2000": {
          operations: [node("return", "0x2010", "RETURN")],
          parameters: [{ ordinal: 0, name: "value", data_type: "/int" }],
        },
      },
      {
        "0x1010": [{ destination: "callee", status: "direct" }],
        "0x1020": [{ destination: "also_callee", status: "direct" }],
      },
      { procedureAliases: { callee: "0x2000", also_callee: "0x2000" } },
    );
    const trace = await traced(graph.port, { procedure: "0x1000" });
    expect(
      trace.edges.filter(({ kind }) => kind === "argument-binding"),
    ).toMatchObject([
      { source: "0x1000/call", target: "0x2000/parameter:0", input_index: 1 },
      { source: "0x1000/again", target: "0x2000/parameter:0", input_index: 1 },
    ]);
    expect(
      trace.edges.filter(({ kind }) => kind === "return-binding"),
    ).toMatchObject([
      { source: "0x2000/return", target: "0x1000/call" },
      { source: "0x2000/return", target: "0x1000/again" },
    ]);
    expect(trace.procedures.map(({ address }) => address)).toEqual([
      "0x1000",
      "0x2000",
    ]);
    expect(graph.analyzed).toEqual(["0x1000", "callee", "also_callee"]);
    expect(trace.unknowns).toEqual([]);
  });
});

it.each([
  { max_depth: 0 },
  { max_functions: 1 },
  { max_nodes: 2 },
  { max_edges: 1 },
])(
  "does not claim examined binding gaps after traversal refusal %j",
  async (limits) => {
    const trace = await traced(valueTraceUnboundArguments().port, {
      procedure: "0x1000",
      ...limits,
    });
    expect(trace.traversal.status).toBe("truncated");
    expect(
      trace.unknowns.some(({ call_inputs }) => call_inputs !== undefined),
    ).toBe(false);
  },
);

it.each([false, true])(
  "keeps partial parameter recovery unknown (provider truncated=%s)",
  async (truncated) => {
    const graph = staticValueGraph(
      {
        "0x1000": { operations: [node("call", "0x1010", "CALL")] },
        "0x2000": { operations: [], pcodeTruncated: truncated },
      },
      { "0x1010": [{ destination: "0x2000", status: "direct" }] },
    );
    const trace = await traced(graph.port, { procedure: "0x1000" });
    const located = trace.unknowns.filter(
      ({ call_inputs }) => call_inputs !== undefined,
    );
    expect(located).toHaveLength(truncated ? 0 : 1);
    if (!truncated) expect(located[0]?.call_inputs?.input_indices).toEqual([1]);
  },
);

it("does not invent a binding unknown for a fully examined zero-argument call", async () => {
  const graph = staticValueGraph(
    {
      "0x1000": {
        operations: [{ ...node("call", "0x1010", "CALL"), inputs: [scalar] }],
      },
      "0x2000": { operations: [] },
    },
    { "0x1010": [{ destination: "0x2000", status: "direct" }] },
  );
  expect((await traced(graph.port, { procedure: "0x1000" })).unknowns).toEqual(
    [],
  );
});

it("retains binding-gap indices even when paging omits their call node", async () => {
  const trace = await traced(valueTraceUnboundArguments().port, {
    procedure: "0x1000",
    offset: 1,
    limit: 1,
  });
  expect(trace.nodes.every(({ id }) => id !== "0x1000/call")).toBe(true);
  expect(trace.unknowns).toContainEqual(
    expect.objectContaining({
      call_inputs: expect.objectContaining({
        call_node_id: "0x1000/call",
        input_indices: [2, 3],
      }),
    }),
  );
  expect(trace.page_truncated).toBe(true);
  expect(trace.traversal.status).toBe("complete");
});

it("binds each exact call destination once when resolution repeats it", async () => {
  const graph = staticValueGraph(
    {
      "0x1000": {
        operations: [
          {
            ...node("call", "0x1010", "CALL"),
            inputs: Array.from({ length: 1_001 }, () => scalar),
          },
        ],
      },
      "0x2000": {
        operations: [],
        parameters: [{ ordinal: 0, name: "fixed", data_type: "/int" }],
      },
    },
    {
      "0x1010": Array.from({ length: 16 }, () => ({
        destination: "0x2000",
        status: "direct" as const,
      })),
    },
  );
  const trace = await traced(graph.port, { procedure: "0x1000" });
  const gaps = trace.unknowns.flatMap(({ call_inputs }) =>
    call_inputs === undefined ? [] : [call_inputs],
  );
  expect(gaps).toHaveLength(1);
  expect(gaps[0]?.input_indices).toEqual(
    Array.from({ length: 999 }, (_, index) => index + 2),
  );
  expect(
    trace.edges.filter(({ kind }) => kind === "argument-binding"),
  ).toHaveLength(1);
  expect(trace.edges.filter(({ kind }) => kind === "call")).toHaveLength(16);
  expect(graph.analyzed).toEqual(["0x1000", "0x2000"]);
});

it("requires an Evidence owner for aliases of an already analyzed procedure", async () => {
  const graph = staticValueGraph(
    {
      "0x1000": { operations: [node("call", "0x1010", "CALL")] },
      "0x2000": { operations: [] },
    },
    {
      "0x1010": [
        { destination: "callee", status: "direct" },
        { destination: "also_callee", status: "direct" },
      ],
    },
    { procedureAliases: { callee: "0x2000", also_callee: "0x2000" } },
  );
  let expected: ReturnType<typeof createAnalysisExecutionEvidence> | undefined;
  const result = await executeComposedWorkflow(graph.port, (owned) =>
    traceNativeValuesCore(
      {
        execute: async (operation, parameters, options) => {
          const execution = await owned.execute(operation, parameters, options);
          if (
            !execution.ok ||
            operation !== "analyze_function" ||
            parameters.procedure !== "also_callee"
          )
            return execution;
          const { evidenceId: _evidenceId, ...unowned } = execution.value;
          expected = createAnalysisExecutionEvidence(
            operation,
            parameters,
            unowned,
            "observed",
          );
          return ok(unowned);
        },
      },
      { procedure: "0x1000" },
    ),
  );
  expect(result).toMatchObject({
    ok: false,
    error: {
      _tag: "AnalysisCapabilityUnavailableError",
      operation: "trace_native_values",
    },
  });
  if (result.ok)
    throw new Error("An unowned alias must not establish binding identity");
  expect(expected).toBeDefined();
  expect(result.error.partialObservation).toEqual(expected);
  expect(graph.analyzed).toEqual(["0x1000", "callee", "also_callee"]);
});

const thunkDossier = (
  thunkTarget: string,
  operations: ReturnType<typeof node>[],
) => {
  const dossier = functionDossierSchema.parse(
    nativeFlowDossier(functionDossierSchema.parse(ghidraFunctionDossier()), {
      address: "0xc000",
      name: "thunk",
      operations,
      parameters: [],
    }),
  );
  return jsonValueSchema.parse({
    ...dossier,
    procedure: {
      ...dossier.procedure,
      classification: {
        external: false,
        thunk: true,
        thunk_target: thunkTarget,
        provenance: "ghidra-function-manager",
      },
    },
  });
};
const thunkPort = (dossier: ReturnType<typeof jsonValueSchema.parse>) => {
  const attempted: unknown[] = [];
  const port: AnalysisOperationPort = {
    execute: async (operation, parameters) => {
      attempted.push([operation, parameters]);
      if (operation !== "analyze_function")
        throw new Error(`Unexpected native trace operation: ${operation}`);
      return ok(createAnalysisExecution(dossier, provider, { subject }));
    },
  };
  return { port, attempted };
};
const externalTargetUnknown = {
  procedure: "0xc000",
  address: null,
  related_procedure: "EXTERNAL:0x1",
  reason: expect.any(String),
};
const thunkTargetRows = (unknowns: { related_procedure?: string }[]) =>
  unknowns.filter(({ related_procedure }) => related_procedure !== undefined);

describe("native value trace thunk targets", () => {
  it("reports an external import target that the synthetic thunk model never reaches", async () => {
    const { port, attempted } = thunkPort(
      thunkDossier("EXTERNAL:0x1", [node("return", "0xc000", "RETURN")]),
    );
    const result = await traceNativeValues(port, { procedure: "0xc000" });
    if (!result.ok) throw result.error;
    expect(nativeValueTraceSchema.parse(result.value)).toMatchObject({
      decompilations: 1,
      edges: [],
      traversal: { status: "complete" },
      unknowns: [externalTargetUnknown],
    });
    expect(attempted).toEqual([["analyze_function", { procedure: "0xc000" }]]);
  });

  it("keeps an internal thunk whose model borrows its target's operations", async () => {
    const { port, attempted } = thunkPort(
      thunkDossier("0x2b8", [
        node("copy", "0x2b8", "COPY"),
        node("return", "0x2bc", "RETURN"),
      ]),
    );
    const result = await traceNativeValues(port, { procedure: "0xc000" });
    if (!result.ok) throw result.error;
    expect(nativeValueTraceSchema.parse(result.value)).toMatchObject({
      traversal: { status: "complete" },
      unknowns: [],
    });
    expect(attempted).toEqual([["analyze_function", { procedure: "0xc000" }]]);
  });

  it("reports an internal thunk target whose only operation is not admitted", async () => {
    const targetUnknown = {
      ...externalTargetUnknown,
      related_procedure: "0x2b8",
    };
    for (const block_membership of ["detached", "unavailable"]) {
      const { port } = thunkPort(
        thunkDossier("0x2b8", [
          { ...node("copy", "0x2b8", "COPY"), block_membership },
          node("return", "0x2bc", "RETURN"),
        ]),
      );
      const result = await traceNativeValues(port, { procedure: "0xc000" });
      if (!result.ok) throw result.error;
      expect(nativeValueTraceSchema.parse(result.value)).toMatchObject({
        traversal: { status: "complete" },
        unknowns: [targetUnknown],
      });
    }
    const { port } = thunkPort(
      thunkDossier("0x2b8", [
        node("return", "0x2bc", "RETURN"),
        node("copy", "0x2b8", "COPY"),
      ]),
    );
    const trace = await traced(port, {
      procedure: "0xc000",
      max_nodes: 1,
    });
    expect(trace.traversal).toEqual({
      status: "truncated",
      reasons: ["max_nodes"],
    });
    expect(trace.unknowns).toContainEqual(targetUnknown);
  });

  it("keeps a thunk whose resolved call reaches its target and traverses it", async () => {
    const graph = staticValueGraph(
      { "0x2000": { operations: [node("return", "0x2000", "RETURN")] } },
      { "0xc000": [{ destination: "0x2000", status: "direct" }] },
    );
    const thunk = thunkDossier("0x2000", [
      node("call", "0xc000", "CALL"),
      node("return", "0xc004", "RETURN"),
    ]);
    const port: AnalysisOperationPort = {
      execute: (operation, parameters) =>
        operation === "analyze_function" && parameters.procedure === "0xc000"
          ? Promise.resolve(
              ok(createAnalysisExecution(thunk, provider, { subject })),
            )
          : graph.port.execute(operation, parameters),
    };
    const parsed = await traced(port, { procedure: "0xc000" });
    expect(parsed).toMatchObject({
      decompilations: 2,
      traversal: { status: "complete" },
      edges: expect.arrayContaining([
        expect.objectContaining({
          source: "0xc000/call",
          target: "0x2000",
          kind: "call",
          status: "direct",
        }),
      ]),
    });
    expect(thunkTargetRows(parsed.unknowns)).toEqual([]);
    expect(graph.analyzed).toEqual(["0x2000"]);
  });
});

describe("native value trace thunk target ordering and limits", () => {
  it("keeps a thunk whose target another path analyzes after the thunk", async () => {
    const graph = staticValueGraph(
      {
        "0x1000": {
          operations: [
            node("call-thunk", "0x1000", "CALL"),
            node("call-target", "0x1004", "CALL"),
            node("return", "0x1008", "RETURN"),
          ],
        },
        "0x2000": { operations: [node("return", "0x2000", "RETURN")] },
      },
      {
        "0x1000": [{ destination: "0xc000", status: "direct" }],
        "0x1004": [{ destination: "0x2000", status: "direct" }],
      },
    );
    const thunk = thunkDossier("0x2000", [node("return", "0xc000", "RETURN")]);
    const port: AnalysisOperationPort = {
      execute: (operation, parameters) =>
        operation === "analyze_function" && parameters.procedure === "0xc000"
          ? Promise.resolve(
              ok(createAnalysisExecution(thunk, provider, { subject })),
            )
          : graph.port.execute(operation, parameters),
    };
    const parsed = await traced(port, { procedure: "0x1000" });
    expect(parsed.procedures.map(({ address }) => address)).toEqual([
      "0x1000",
      "0xc000",
      "0x2000",
    ]);
    expect(parsed.traversal).toEqual({ status: "complete" });
    expect(thunkTargetRows(parsed.unknowns)).toEqual([]);
  });

  it("reports a thunk target whose call edge an exactly filled edge budget rejects", async () => {
    const graph = staticValueGraph(
      {},
      { "0xc008": [{ destination: "0x2000", status: "direct" }] },
    );
    const dossier = functionDossierSchema.parse(
      thunkDossier("0x2000", [
        node("copy", "0xc000", "COPY"),
        node("use", "0xc004", "COPY"),
        node("call", "0xc008", "CALL"),
        node("return", "0xc00c", "RETURN"),
      ]),
    );
    if (!dossier.native_value_flow?.available)
      throw new Error("Invalid fixture");
    dossier.native_value_flow.def_use = [
      { definition: "copy", use: "use", input_index: 0 },
    ];
    const thunk = jsonValueSchema.parse(dossier);
    const port: AnalysisOperationPort = {
      execute: (operation, parameters) =>
        operation === "analyze_function"
          ? parameters.procedure === "0xc000"
            ? Promise.resolve(
                ok(createAnalysisExecution(thunk, provider, { subject })),
              )
            : Promise.reject(
                new Error(`Unexpected ${String(parameters.procedure)}`),
              )
          : graph.port.execute(operation, parameters),
    };
    const parsed = await traced(port, {
      procedure: "0xc000",
      max_edges: 1,
    });
    expect(parsed).toMatchObject({
      decompilations: 1,
      traversal: { status: "truncated", reasons: ["max_edges"] },
    });
    expect(parsed.edges.map(({ kind }) => kind)).toEqual(["def-use"]);
    expect(parsed.unknowns).toContainEqual({
      procedure: "0xc000",
      address: null,
      reason: "Edge budget reached",
    });
    expect(parsed.unknowns).toContainEqual({
      procedure: "0xc000",
      address: null,
      related_procedure: "0x2000",
      reason: expect.any(String),
    });
    expect(graph.resolved).toEqual(["0xc008"]);
  });

  it("reports the thunk target alongside a missing def-use model", async () => {
    const { port } = thunkPort(
      jsonValueSchema.parse({
        ...functionDossierSchema.parse(thunkDossier("EXTERNAL:0x1", [])),
        native_value_flow: null,
      }),
    );
    const result = await traceNativeValues(port, { procedure: "0xc000" });
    if (!result.ok) throw result.error;
    expect(nativeValueTraceSchema.parse(result.value).unknowns).toEqual([
      {
        procedure: "0xc000",
        address: null,
        reason: "Native def-use was not recorded for this procedure.",
      },
      externalTargetUnknown,
    ]);
  });
});
