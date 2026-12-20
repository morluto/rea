import { expect, it } from "vitest";

import { AnalysisInputError } from "../domain/analysisErrorCore.js";
import { projectAnalysisError } from "../domain/analysisErrorProjection.js";
import type { JsonValue } from "../domain/jsonValue.js";
import { err, ok } from "../domain/result.js";
import {
  createAnalysisExecution,
  type AnalysisOperationPort,
} from "../ports/AnalysisProvider.js";
import {
  executeWithNativeSymbolSelection,
  resolveNativeSymbol,
} from "./NativeSymbolSelection.js";

const PROVIDER = { id: "fixture", name: "Fixture", version: "1" };

const names = (rows: JsonValue): AnalysisOperationPort => ({
  execute: async (operation) =>
    operation === "list_names"
      ? ok(createAnalysisExecution(rows, PROVIDER))
      : err(
          new AnalysisInputError(
            operation,
            {
              conformsToInputContract: true,
              userMessage: "No procedure matches the selector.",
              remediationAction:
                "Select an observed procedure name or address.",
            },
            [{ path: ["procedure"], reason: "invalid_value" }],
          ),
        ),
});

const external = {
  primary: true,
  dynamic: false,
  external: true,
  type: "function",
  source: "imported",
} as const;

const resolve = (rows: JsonValue, selector: string) =>
  resolveNativeSymbol(names(rows), selector, "find_xrefs_to_name", undefined, {
    procedureLookup: true,
  });

it("resolves an exact name from rows carrying undeclared provider fields", async () => {
  expect(
    await resolve(
      [{ address: "0x10", value: "main", provider_rank: 1 }],
      "main",
    ),
  ).toEqual({
    ok: true,
    value: {
      status: "resolved",
      address: "0x10",
      name: "main",
      match: "exact_name",
    },
  });
});

it("matches an imported name only through the provider's external symbol fact", async () => {
  const rows = [
    {
      address: "EXTERNAL:0x4d",
      value: "KERNEL32.DLL::VirtualAlloc",
      symbol: external,
    },
    {
      address: "0x20",
      value: "Pool::Reserve",
      symbol: { ...external, external: false },
    },
  ];
  expect(await resolve(rows, "VirtualAlloc")).toMatchObject({
    ok: true,
    value: {
      status: "resolved",
      address: "EXTERNAL:0x4d",
      match: "import_name",
    },
  });
  expect(await resolve(rows, "Reserve")).toEqual({
    ok: true,
    value: { status: "unresolved", candidates: [] },
  });
});

it("refuses an imported name that two libraries export", async () => {
  const rows = [
    { address: "EXTERNAL:0x1", value: "A.DLL::Open", symbol: external },
    { address: "EXTERNAL:0x2", value: "B.DLL::Open", symbol: external },
  ];
  expect(await resolve(rows, "Open")).toMatchObject({
    ok: false,
    error: {
      _tag: "AnalysisInputError",
      issues: [
        {
          path: ["name"],
          message: expect.stringContaining(
            "EXTERNAL:0x1 (A.DLL::Open), EXTERNAL:0x2 (B.DLL::Open)",
          ),
        },
      ],
    },
  });
  expect(await resolve(rows, "b.dll::Open")).toMatchObject({
    ok: true,
    value: { status: "resolved", address: "EXTERNAL:0x2" },
  });
});

it("refuses a malformed name row with field diagnostics", async () => {
  expect(await resolve([{ address: 16, value: "main" }], "main")).toMatchObject(
    {
      ok: false,
      error: {
        _tag: "AnalysisOutputError",
        operation: "list_names",
        diagnostics: { contract_issues: [{ path: [0, "address"] }] },
      },
    },
  );
});

it("refuses a name row without an address it could pass back to the provider", async () => {
  expect(await resolve([{ address: "", value: "main" }], "main")).toMatchObject(
    {
      ok: false,
      error: {
        _tag: "AnalysisOutputError",
        reason: "Invalid symbol inventory entry at index 0",
      },
    },
  );
});

it("resolves a procedure_references name the same way in both directions", async () => {
  const rows = [
    {
      address: "EXTERNAL:0x1",
      value: "libSystem.B.dylib::_strcmp",
      symbol: external,
    },
    { address: "0x1000005ac", value: "_strcmp" },
  ];
  const analysis: AnalysisOperationPort = {
    execute: async (operation, parameters) =>
      operation === "list_names"
        ? ok(createAnalysisExecution(rows, PROVIDER))
        : ok(
            createAnalysisExecution(
              {
                query_address: parameters.address,
                found: false,
                procedure: null,
                reason: "not_in_procedure",
              },
              PROVIDER,
            ),
          ),
  };
  const answered: Readonly<Record<string, JsonValue>>[] = [];
  const execute = async (parameters: Readonly<Record<string, JsonValue>>) => {
    answered.push(parameters);
    return parameters.procedure === "_strcmp"
      ? err(
          new AnalysisInputError(
            "procedure_references",
            {
              conformsToInputContract: true,
              userMessage:
                "Ghidra procedure name is ambiguous: _strcmp; select an exact entry address from [EXTERNAL:0x1, 0x1000005ac]",
            },
            [{ path: ["procedure"], reason: "invalid_value" }],
          ),
        )
      : ok(createAnalysisExecution(parameters, PROVIDER));
  };
  for (const direction of ["outgoing", "incoming"] as const) {
    const result = await executeWithNativeSymbolSelection(
      analysis,
      "procedure_references",
      { procedure: "_strcmp", direction },
      execute,
    );
    expect(result).toMatchObject({
      ok: true,
      value: {
        result: { procedure: "0x1000005ac", direction },
        limitations: [
          expect.stringContaining(
            'REA resolved "_strcmp" to 0x1000005ac (exact_name)',
          ),
        ],
      },
    });
  }
  expect(answered).toEqual([
    { procedure: "0x1000005ac", direction: "outgoing" },
    { procedure: "0x1000005ac", direction: "incoming" },
  ]);
  // An exact address is not a name selector and reaches the provider as sent.
  const exact = await executeWithNativeSymbolSelection(
    analysis,
    "procedure_references",
    { procedure: "EXTERNAL:0x1", direction: "outgoing" },
    execute,
  );
  expect(exact).toMatchObject({ ok: true });
  expect(answered.at(-1)).toEqual({
    procedure: "EXTERNAL:0x1",
    direction: "outgoing",
  });
});

it("points an unresolved xrefs name at data inventories, not only procedures", async () => {
  const analysis: AnalysisOperationPort = {
    execute: async (operation) =>
      operation === "list_names"
        ? ok(createAnalysisExecution([], PROVIDER))
        : err(
            new AnalysisInputError(
              operation,
              {
                conformsToInputContract: true,
                userMessage: "Address format refused.",
                remediationAction: "Supply a hexadecimal address.",
              },
              [{ path: ["address"], reason: "invalid_format" }],
            ),
          ),
  };
  const refused = await executeWithNativeSymbolSelection(
    analysis,
    "xrefs",
    { address: "nosuchname" },
    async (parameters) => analysis.execute("xrefs", parameters),
  );
  expect(refused).toMatchObject({
    ok: false,
    error: {
      _tag: "AnalysisInputError",
      related: {
        operations: ["list_names", "find_xrefs_to_name", "search_strings"],
      },
    },
  });
  if (!refused.ok) {
    expect(refused.error).toBeInstanceOf(AnalysisInputError);
    const action = projectAnalysisError(refused.error).remediation.action;
    expect(action).toMatch(/list_names.*find_xrefs_to_name.*search_strings/iu);
    expect(action).not.toMatch(/search_procedures/iu);
  }
});
