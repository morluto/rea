import { parseMcpToolError } from "../../fixtures/mcpToolError.js";
import { expect, it } from "vitest";
import {
  jsonValueSchema,
  type JsonValue,
} from "../../../src/domain/jsonValue.js";
import { err, ok } from "../../../src/domain/result.js";
import { GhidraSessionError } from "../../../src/ghidra/GhidraSessionError.js";
import {
  sessionMaskReferences,
  interruptedSessionMaskReferences,
  TYPE_REFERENCE_CURSOR,
} from "../../../src/domain/native/nativeDataTypeReferences.fixture.js";
import { connectGhidraMcp, ghidraFixtureResult } from "./ghidraMcpHarness.js";

const TYPE = "/rea_caller_defined/session";

it("returns field uses in both annotated functions with their access kinds", async () => {
  const requests: Readonly<Record<string, JsonValue>>[] = [];
  const harness = await connectGhidraMcp(
    "ghidra-type-references",
    (requested, input) => {
      if (requested !== "find_native_type_references")
        return Promise.resolve(ok(ghidraFixtureResult(requested, input)));
      requests.push(input);
      return Promise.resolve(
        ok(jsonValueSchema.parse(sessionMaskReferences())),
      );
    },
  );
  try {
    const reply = await harness.mcp.callTool({
      name: "find_native_type_references",
      arguments: { type: TYPE, field: "mask" },
    });
    expect(reply.isError).not.toBe(true);
    expect(reply.structuredContent).toMatchObject({
      operation: "find_native_type_references",
      normalized_result: {
        field: "mask",
        references: [
          { procedure: { name: "total" }, access: "read" },
          { procedure: { name: "reset" }, access: "write" },
        ],
        coverage: { discovery: "not-requested", complete: true },
      },
    });
    expect(requests).toEqual([
      {
        document: null,
        type: TYPE,
        field: "mask",
        procedure: null,
        discover_types: false,
        max_functions: 64,
        max_references: 10000,
        limit: 100,
        cursor: null,
      },
    ]);
  } finally {
    await harness.close();
  }
});

it("returns budget-truncated rows with partial coverage and refuses coverage that does not add up", async () => {
  const base = sessionMaskReferences();
  let output: JsonValue = jsonValueSchema.parse({
    ...base,
    references: base.references.slice(0, 1),
    total_references: 1,
    coverage: {
      ...base.coverage,
      discovery: "ran",
      candidate_functions: 3,
      functions_examined: 1,
      functions_skipped_budget: 2,
      max_functions: 1,
      complete: false,
    },
  });
  const harness = await connectGhidraMcp(
    "ghidra-type-references-budget",
    (requested, input) =>
      Promise.resolve(
        ok(
          requested === "find_native_type_references"
            ? output
            : ghidraFixtureResult(requested, input),
        ),
      ),
  );
  try {
    const partial = await harness.mcp.callTool({
      name: "find_native_type_references",
      arguments: {
        type: TYPE,
        field: "mask",
        discover_types: true,
        max_functions: 1,
      },
    });
    expect(partial.isError).not.toBe(true);
    expect(partial.structuredContent).toMatchObject({
      normalized_result: {
        coverage: {
          functions_skipped_budget: 2,
          complete: false,
        },
      },
    });
    output = jsonValueSchema.parse({
      ...base,
      coverage: { ...base.coverage, functions_skipped_budget: 1 },
    });
    const contradictory = await harness.mcp.callTool({
      name: "find_native_type_references",
      arguments: { type: TYPE },
    });
    expect(parseMcpToolError(contradictory)).toMatchObject({
      error: { code: "unreadable_output" },
    });
  } finally {
    await harness.close();
  }
});

it("forwards max_references and reports a reached row budget as partial coverage", async () => {
  const base = sessionMaskReferences();
  const requests: Readonly<Record<string, JsonValue>>[] = [];
  let output: JsonValue = jsonValueSchema.parse({
    ...base,
    references: base.references.slice(0, 1),
    total_references: 1,
    coverage: {
      ...base.coverage,
      max_references: 1,
      references_budget_reached: true,
      complete: false,
    },
  });
  const harness = await connectGhidraMcp(
    "ghidra-type-references-row-budget",
    (requested, input) => {
      if (requested !== "find_native_type_references")
        return Promise.resolve(ok(ghidraFixtureResult(requested, input)));
      requests.push(input);
      return Promise.resolve(ok(output));
    },
  );
  try {
    const bounded = await harness.mcp.callTool({
      name: "find_native_type_references",
      arguments: { type: TYPE, field: "mask", max_references: 1 },
    });
    expect(bounded.isError).not.toBe(true);
    expect(requests[0]).toMatchObject({ max_references: 1 });
    expect(bounded.structuredContent).toMatchObject({
      normalized_result: {
        total_references: 1,
        coverage: {
          max_references: 1,
          references_budget_reached: true,
          complete: false,
        },
      },
    });
    output = jsonValueSchema.parse({
      ...base,
      references: base.references.slice(0, 1),
      total_references: 1,
      coverage: {
        ...base.coverage,
        max_references: 1,
        references_budget_reached: true,
      },
    });
    const contradictory = await harness.mcp.callTool({
      name: "find_native_type_references",
      arguments: { type: TYPE, max_references: 1 },
    });
    expect(parseMcpToolError(contradictory)).toMatchObject({
      error: { code: "unreadable_output" },
    });
  } finally {
    await harness.close();
  }
});

it("keeps each failed function and Ghidra's reason beside the partial rows", async () => {
  const base = sessionMaskReferences();
  const reason =
    "Ghidra decompilation of 0x401100 exceeded the 30-second configured decompilation limit (ghidra.decompile_timeout_seconds; launch seed REA_GHIDRA_DECOMPILE_TIMEOUT_SECONDS)";
  const harness = await connectGhidraMcp(
    "ghidra-type-references-failed",
    (requested, input) =>
      Promise.resolve(
        ok(
          requested === "find_native_type_references"
            ? jsonValueSchema.parse({
                ...base,
                references: base.references.slice(0, 1),
                total_references: 1,
                coverage: {
                  ...base.coverage,
                  functions_examined: 1,
                  functions_failed: 1,
                  failed_functions: [
                    {
                      procedure: { name: "reset", address: "0x401100" },
                      code: "decompile_timed_out",
                      reason,
                    },
                  ],
                  complete: false,
                },
              })
            : ghidraFixtureResult(requested, input),
        ),
      ),
  );
  try {
    const reply = await harness.mcp.callTool({
      name: "find_native_type_references",
      arguments: { type: TYPE, field: "mask" },
    });
    expect(reply.isError).not.toBe(true);
    expect(reply.structuredContent).toMatchObject({
      normalized_result: {
        references: [{ procedure: { name: "total" }, access: "read" }],
        coverage: {
          functions_failed: 1,
          failed_functions: [
            {
              procedure: { name: "reset", address: "0x401100" },
              code: "decompile_timed_out",
              reason,
            },
          ],
          complete: false,
        },
      },
    });
  } finally {
    await harness.close();
  }
});

it.each([
  {
    remoteCode: "data_type_not_found",
    field: "type",
    message: `type /session is not a category path the analysis database holds`,
    arguments_: { type: "/session" },
  },
  {
    remoteCode: "data_type_field_not_found",
    field: "field",
    message: `field flags is not a member of ${TYPE}`,
    arguments_: { type: TYPE, field: "flags" },
  },
] as const)(
  "refuses $remoteCode against the $field selector and keeps the session",
  async ({ remoteCode, field, message, arguments_ }) => {
    const harness = await connectGhidraMcp(
      `ghidra-${remoteCode}`,
      (requested, input) =>
        Promise.resolve(
          requested === "find_native_type_references"
            ? err(
                GhidraSessionError.create(
                  "remote",
                  message,
                  {},
                  { remoteCode },
                ),
              )
            : ok(ghidraFixtureResult(requested, input)),
        ),
    );
    try {
      const reply = await harness.mcp.callTool({
        name: "find_native_type_references",
        arguments: arguments_,
      });
      const { error } = parseMcpToolError(reply);
      expect(error).toMatchObject({
        code: "invalid_request",
        category: "invalid_input",
        retryable: false,
        details: {
          operation: "find_native_type_references",
          issues: [{ path: [field], reason: "invalid_value", message }],
          related_operations: ["inspect_native_data_type"],
        },
      });
      expect(error.remediation.action).toMatch(/inspect_native_data_type/u);
      const next = await harness.mcp.callTool({
        name: "procedure_info",
        arguments: { procedure: "0x401000" },
      });
      expect(next.isError).not.toBe(true);
    } finally {
      await harness.close();
    }
  },
);

it("refuses out-of-range budgets and malformed cursors before the bridge", async () => {
  const harness = await connectGhidraMcp("ghidra-type-references-input");
  try {
    for (const arguments_ of [
      { type: TYPE, max_functions: 0 },
      { type: TYPE, max_functions: 1025 },
      { type: TYPE, max_references: 0 },
      { type: TYPE, max_references: 100001 },
      { type: TYPE, limit: 1001 },
      { type: TYPE, cursor: "page-2" },
      { field: "mask" },
    ]) {
      const reply = await harness.mcp.callTool({
        name: "find_native_type_references",
        arguments: arguments_,
      });
      expect(parseMcpToolError(reply).error.category).toBe("invalid_input");
    }
    expect(harness.calls).not.toContain("find_native_type_references");
  } finally {
    await harness.close();
  }
});

it("delivers interrupted type-reference observations without claiming complete coverage", async () => {
  const partial = interruptedSessionMaskReferences();
  const harness = await connectGhidraMcp(
    "ghidra-type-reference-partial",
    (requested, input) =>
      Promise.resolve(
        requested === "find_native_type_references"
          ? err(
              GhidraSessionError.create(
                "remote",
                "Stopped after one candidate",
                {},
                {
                  remoteCode: "request_cancelled",
                  partialObservation: partial,
                },
              ),
            )
          : ok(ghidraFixtureResult(requested, input)),
      ),
  );
  try {
    const reply = await harness.mcp.callTool({
      name: "find_native_type_references",
      arguments: { type: TYPE },
    });
    expect(parseMcpToolError(reply).error).toMatchObject({
      code: "cancelled",
      details: { partial_observation: partial },
    });
    expect(
      (
        await harness.mcp.callTool({
          name: "procedure_info",
          arguments: { procedure: "0x401000" },
        })
      ).isError,
    ).not.toBe(true);
  } finally {
    await harness.close();
  }
});

it.each([
  {
    code: "type_reference_cursor_mismatch",
    arguments: { type: TYPE, cursor: TYPE_REFERENCE_CURSOR },
    result: "invalid_request",
    retry: false,
  },
  {
    code: "type_reference_analysis_changed",
    arguments: { type: TYPE },
    result: "capability_unavailable",
    retry: true,
  },
])("reports $code with actionable query recovery", async (scenario) => {
  const harness = await connectGhidraMcp(
    "ghidra-type-reference-recovery",
    (requested, input) =>
      Promise.resolve(
        requested === "find_native_type_references"
          ? err(
              GhidraSessionError.create(
                "remote",
                "Controlled query change",
                {},
                { remoteCode: scenario.code },
              ),
            )
          : ok(ghidraFixtureResult(requested, input)),
      ),
  );
  try {
    const reply = await harness.mcp.callTool({
      name: "find_native_type_references",
      arguments: scenario.arguments,
    });
    const { error } = parseMcpToolError(reply);
    expect(error.code).toBe(scenario.result);
    expect(error.retryable).toBe(scenario.retry);
    expect(error.remediation.action).not.toContain("schema");
    if (scenario.retry) expect(error.details).not.toHaveProperty("issues");
    else
      expect(error.details?.issues).toEqual(
        expect.arrayContaining([expect.objectContaining({ path: ["cursor"] })]),
      );
  } finally {
    await harness.close();
  }
});
