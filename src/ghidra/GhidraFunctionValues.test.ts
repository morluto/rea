import { describe, expect, it } from "vitest";

import type { JsonValue } from "../domain/jsonValue.js";
import { jsonValueSchema } from "../domain/jsonValue.js";
import { functionDossierSchema } from "../domain/native/functionDossier.js";
import {
  compactReference,
  compactInstruction,
  compactCallTargets,
} from "../domain/native/nativeInstruction.fixture.js";
import {
  parseGhidraFunctionInput,
  parseGhidraFunctionResult,
  type GhidraFunctionOperation,
} from "./GhidraFunctionValues.js";
import {
  ghidraFunctionClassification,
  ghidraFunctionDossier,
  ghidraFunctionIdentity,
  ghidraNativeApiBoundary,
  ghidraReferenceEdge,
} from "../domain/ghidraValues.fixture.js";

const observationOperations: ReadonlySet<GhidraFunctionOperation> = new Set([
  "analyze_function",
  "procedure_assembly",
  "procedure_callees",
  "procedure_callers",
  "procedure_info",
  "procedure_pseudo_code",
  "procedure_references",
  "read_function_instructions",
]);

const parseFunctionValueFixture = (
  operation: GhidraFunctionOperation,
  value: JsonValue,
) => {
  const wireValue = observationOperations.has(operation)
    ? { value, limitations: [] }
    : value;
  const parsed = parseGhidraFunctionResult(operation, wireValue);
  return parsed.ok ? { ok: true as const, value: parsed.value.value } : parsed;
};

it("names the failing fields when a function reply or its envelope misses its contract", () => {
  const dossier = ghidraFunctionDossier() as Record<string, JsonValue>;
  const envelope = parseGhidraFunctionResult("analyze_function", {
    value: dossier,
    limitations: "none",
  });
  expect(envelope.ok ? undefined : envelope.error.diagnostics).toMatchObject({
    contract_issues: expect.arrayContaining([
      expect.objectContaining({ path: ["limitations"], code: "invalid_type" }),
    ]),
  });

  const reply = parseGhidraFunctionResult("analyze_function", {
    value: { ...dossier, pseudocode: 7 },
    limitations: [],
  });
  expect(reply.ok ? undefined : reply.error.diagnostics).toMatchObject({
    contract_issues: expect.arrayContaining([
      expect.objectContaining({ path: ["pseudocode"], received: "number" }),
    ]),
  });
});

describe("Ghidra unresolved call locations", () => {
  it("rejects a noncanonical unresolved call site rather than retaining unverifiable location evidence", () => {
    expect(
      parseGhidraFunctionResult("analyze_function", {
        value: {
          ...functionDossierSchema.parse(ghidraFunctionDossier()),
          unresolved_calls: [
            { address: "not-an-address", reason: "No call destination." },
          ],
        },
        limitations: [],
        relationship_coverage: {
          status: "partial",
          limitations: ["An unresolved call remains."],
          limited_directions: ["callees"],
        },
      }),
    ).toMatchObject({ ok: false, error: { _tag: "AnalysisOutputError" } });
  });
});

describe("Ghidra function-analysis result values", () => {
  it.each(["snapshot", null, 1])(
    "rejects invalid result-specific cache policy %j",
    (cachePolicy) => {
      expect(
        parseGhidraFunctionResult("analyze_function", {
          value: ghidraFunctionDossier(),
          limitations: [],
          cache_policy: cachePolicy,
        }).ok,
      ).toBe(false);
    },
  );

  it("rejects result-specific cache policy outside the dossier operation", () => {
    expect(
      parseGhidraFunctionResult("procedure_pseudo_code", {
        value: "void main() {}",
        limitations: [],
        cache_policy: "live",
      }).ok,
    ).toBe(false);
  });

  it("preserves unresolved Swift jump omissions", () => {
    const dossier = {
      ...functionDossierSchema.parse(ghidraFunctionDossier()),
      swift_string_literals: [],
      swift_string_literal_omissions: [
        {
          source_address: "0x401004",
          representation: "small",
          address: null,
          byte_length: 5,
          reason: "unresolved_jump",
          registers: ["x0", "x1"],
          words: ["0x5000000000000005", "0x0000000000000000"],
        },
      ],
    };
    expect(
      parseGhidraFunctionResult("analyze_function", {
        value: dossier,
        limitations: [],
      }),
    ).toMatchObject({
      ok: true,
      value: {
        value: {
          swift_string_literal_omissions:
            dossier.swift_string_literal_omissions,
        },
      },
    });
  });

  it("retains unavailable pseudocode instead of treating its empty representation as observed source", () => {
    const availability = {
      pseudocode: {
        available: false,
        reason: "Ghidra does not decompile external functions.",
      },
      comments: { available: true },
    };
    const parsed = parseGhidraFunctionResult("analyze_function", {
      value: {
        ...functionDossierSchema.parse(ghidraFunctionDossier()),
        pseudocode: "",
        facet_availability: availability,
      },
      limitations: [],
    });
    expect(parsed).toMatchObject({
      ok: true,
      value: { value: { pseudocode: "", facet_availability: availability } },
    });
  });
  it.each([
    { status: "complete", diagnostics: ["Resolved static references only."] },
    {
      status: "partial",
      limitations: ["Only the first instruction range was examined."],
      limited_directions: ["callees"],
    },
    {
      status: "unknown",
      reason: "Relationship inventory was unavailable.",
      limited_directions: ["callers", "callees"],
    },
    {
      status: "partial",
      limitations: ["Missing callers."],
      limited_directions: ["callers"],
    },
    {
      status: "unknown",
      reason: "Missing callees.",
      limited_directions: ["callees"],
    },
  ])("preserves observed $status relationship coverage", (coverage) => {
    const parsed = parseGhidraFunctionResult("analyze_function", {
      value: ghidraFunctionDossier(),
      limitations: [],
      relationship_coverage: coverage,
    });
    expect(parsed).toMatchObject({
      ok: true,
      value: { relationshipCoverage: coverage },
    });
  });

  it("validates Ghidra dossier uncertainty via typed limitation_codes without matching prose", () => {
    const dossier = functionDossierSchema.parse(ghidraFunctionDossier());
    expect(
      parseFunctionValueFixture("analyze_function", {
        ...dossier,
        limitations: ["Static analysis caveat."],
      }).ok,
    ).toBe(true);
  });

  it("preserves omitted relationship coverage for legacy observations", () => {
    const parsed = parseGhidraFunctionResult("analyze_function", {
      value: ghidraFunctionDossier(),
      limitations: [],
    });
    if (!parsed.ok) throw parsed.error;
    expect(parsed.value).not.toHaveProperty("relationshipCoverage");
  });
});

describe("Ghidra relationship metadata validation", () => {
  it.each([
    { status: "partial", limitations: [] },
    { status: "partial", limitations: ["Missing directions."] },
    { status: "unknown", reason: "" },
    { status: "unknown", reason: "Missing directions." },
    { status: "complete", limitations: ["Truncated."] },
    { status: "partial", limitations: ["Truncated."], limited_directions: [] },
    {
      status: "partial",
      limitations: ["Truncated."],
      limited_directions: ["callers", "callers"],
    },
    { status: "unknown", reason: "Missing.", limited_directions: ["incoming"] },
    { status: "complete", limited_directions: ["callers"] },
  ])("rejects malformed relationship coverage %j", (coverage) => {
    expect(
      parseGhidraFunctionResult("analyze_function", {
        value: ghidraFunctionDossier(),
        limitations: [],
        relationship_coverage: coverage,
      }),
    ).toMatchObject({ ok: false, error: { _tag: "AnalysisOutputError" } });
  });

  it("rejects relationship metadata on unrelated function operations", () => {
    expect(
      parseGhidraFunctionResult("procedure_assembly", {
        value: "ret",
        limitations: [],
        relationship_coverage: { status: "complete" },
      }),
    ).toMatchObject({ ok: false, error: { _tag: "AnalysisOutputError" } });
  });

  it("preserves file-offset resolution in Evidence locations and rejects inexact offsets", () => {
    const selection = {
      file_offset: 0x210,
      mapped_address: "0x140001014",
      procedure_address: "0x140001010",
    };
    const wire = { value: "return 42;", limitations: [], selection };
    expect(parseGhidraFunctionResult("procedure_assembly", wire)).toMatchObject(
      { ok: false, error: { _tag: "AnalysisOutputError" } },
    );
    const parsed = parseGhidraFunctionResult("procedure_pseudo_code", wire);
    if (!parsed.ok) throw parsed.error;
    expect(parsed.value.locations).toEqual([
      { kind: "file-offset", offset: 0x210 },
      { kind: "address", address: "0x140001014" },
      { kind: "address", address: "0x140001010" },
    ]);
    expect(parsed.value.rawResult).toEqual(wire);
    expect(
      parseGhidraFunctionResult("procedure_pseudo_code", {
        ...wire,
        selection: { ...selection, file_offset: Number.MAX_SAFE_INTEGER + 1 },
      }),
    ).toMatchObject({ ok: false, error: { _tag: "AnalysisOutputError" } });
  });
  const identity = ghidraFunctionIdentity();
  it.each([
    ["analyze_function", ghidraFunctionDossier()],
    ["procedure_assembly", "RET"],
    ["procedure_callees", ["0x402000"]],
    ["procedure_callers", ["0x401000"]],
    [
      "procedure_info",
      {
        name: identity.name,
        entrypoint: identity.address,
        signature: null,
        locals: [],
        basicblock_count: 1,
        length: identity.body.total_bytes,
        classification: identity.classification,
        body: identity.body,
      },
    ],
    ["procedure_pseudo_code", "void f() {}"],
    [
      "procedure_references",
      {
        procedure: identity,
        direction: "outgoing",
        references: [ghidraReferenceEdge()],
        reference_kinds_available: true,
        unresolved_calls: [],
      },
    ],
    [
      "read_function_instructions",
      { procedure: identity, instructions: ["RET"], limitations: [] },
    ],
  ] satisfies ReadonlyArray<[GhidraFunctionOperation, JsonValue]>)(
    "requires a limitations envelope around a valid %s value",
    (operation, value) => {
      expect(
        parseGhidraFunctionResult(operation, { value, limitations: [] }).ok,
      ).toBe(true);
      expect(parseGhidraFunctionResult(operation, value)).toMatchObject({
        ok: false,
        error: { _tag: "AnalysisOutputError" },
      });
    },
  );
  it("requires the pseudocode envelope when the producer observed no source", () => {
    expect(
      parseGhidraFunctionResult("procedure_pseudo_code", {
        value: null,
        limitations: ["The producer did not supply pseudocode."],
      }),
    ).toMatchObject({
      ok: true,
      value: {
        value: null,
        limitations: ["The producer did not supply pseudocode."],
      },
    });
    expect(parseGhidraFunctionResult("procedure_pseudo_code", null).ok).toBe(
      false,
    );
  });
});

describe("Ghidra reference and value-flow completeness", () => {
  it.each(["procedure", "source_procedure", "target_procedure"] as const)(
    "requires producer symbol metadata on %s identities",
    (location) => {
      const observation = (identity: JsonValue) => ({
        procedure:
          location === "procedure" ? identity : ghidraFunctionIdentity(),
        direction: "outgoing",
        references: [
          {
            ...ghidraReferenceEdge(),
            ...(location === "procedure" ? {} : { [location]: identity }),
          },
        ],
        reference_kinds_available: true,
        unresolved_calls: [],
      });
      const identity = ghidraFunctionIdentity();
      expect(
        parseFunctionValueFixture("procedure_references", observation(identity))
          .ok,
      ).toBe(true);
      expect(
        parseFunctionValueFixture(
          "procedure_references",
          observation({ ...identity, symbol: null }),
        ).ok,
      ).toBe(true);
      const { symbol: omitted, ...withoutSymbol } = identity;
      expect(omitted).toBeDefined();
      for (const invalid of [
        withoutSymbol,
        { ...identity, symbol: { primary: "yes" } },
        { ...identity, unexpected: true },
      ]) {
        expect(
          parseFunctionValueFixture(
            "procedure_references",
            observation(invalid),
          ),
        ).toMatchObject({ ok: false, error: { _tag: "AnalysisOutputError" } });
      }
    },
  );
  it.each(["reference_kinds_available", "unresolved_calls"])(
    "rejects omitted %s instead of inventing complete reference observations",
    (field) => {
      const output = {
        procedure: ghidraFunctionIdentity(),
        direction: "outgoing",
        references: [ghidraReferenceEdge()],
        reference_kinds_available: true,
        unresolved_calls: [],
      };
      const incomplete = Object.fromEntries(
        Object.entries(output).filter(([key]) => key !== field),
      );
      expect(
        parseFunctionValueFixture("procedure_references", output),
      ).toMatchObject({ ok: true });
      expect(
        parseFunctionValueFixture("procedure_references", incomplete),
      ).toMatchObject({ ok: false, error: { _tag: "AnalysisOutputError" } });
    },
  );

  it.each(["block_membership", "parameters", "parameter_uses"])(
    "rejects a value-flow result missing %s",
    (field) => {
      const dossier = ghidraFunctionDossier();
      if (
        typeof dossier !== "object" ||
        dossier === null ||
        Array.isArray(dossier)
      )
        throw new TypeError("Ghidra dossier fixture is invalid");
      const flow = dossier.native_value_flow;
      if (typeof flow !== "object" || flow === null || Array.isArray(flow))
        throw new TypeError("Ghidra p-code fixture is invalid");
      if (!Array.isArray(flow.operations))
        throw new TypeError("Ghidra operation fixture is invalid");
      const incompleteFlow =
        field === "block_membership"
          ? {
              ...flow,
              operations: flow.operations.map((operation, index) =>
                index !== 0 ||
                typeof operation !== "object" ||
                operation === null ||
                Array.isArray(operation)
                  ? operation
                  : Object.fromEntries(
                      Object.entries(operation).filter(
                        ([key]) => key !== field,
                      ),
                    ),
              ),
            }
          : Object.fromEntries(
              Object.entries(flow).filter(([key]) => key !== field),
            );

      expect(
        parseFunctionValueFixture(
          "analyze_function",
          jsonValueSchema.parse({
            ...dossier,
            native_value_flow: incompleteFlow,
          }),
        ),
      ).toMatchObject({ ok: false, error: { _tag: "AnalysisOutputError" } });
    },
  );

  it("rejects p-code relationships that refer to omitted operation IDs", () => {
    const dossier = ghidraFunctionDossier();
    if (
      typeof dossier !== "object" ||
      dossier === null ||
      Array.isArray(dossier)
    )
      throw new TypeError("Ghidra dossier fixture is invalid");
    const flow = dossier.native_value_flow;
    if (typeof flow !== "object" || flow === null || Array.isArray(flow))
      throw new TypeError("Ghidra p-code fixture is invalid");
    expect(
      parseFunctionValueFixture("analyze_function", {
        ...dossier,
        native_value_flow: {
          ...flow,
          def_use: [
            {
              definition: "0x401000#missing",
              use: "0x401000#0",
              input_index: 0,
            },
          ],
        },
      }),
    ).toMatchObject({
      ok: false,
      error: { _tag: "AnalysisOutputError" },
    });
  });
});

describe("Ghidra Swift String literals", () => {
  it("keeps a small Swift literal without storage apart from a large literal's bytes", () => {
    const dossier = ghidraFunctionDossier();
    if (
      typeof dossier !== "object" ||
      dossier === null ||
      Array.isArray(dossier)
    )
      throw new TypeError("Ghidra dossier fixture is invalid");
    const literals = [
      {
        source_address: "0x401004",
        value: "The user name ",
        representation: "small",
        address: null,
        registers: ["x0", "x1"],
        words: ["0x7265737520656854", "0xee0020656d616e20"],
      },
      {
        source_address: "0x401006",
        value: "",
        representation: "small",
        address: null,
        registers: ["x0", "x1"],
        words: ["0x0", "0xe000000000000000"],
      },
      {
        source_address: "0x401008",
        value: " cannot be written into a sudoers rule safely.",
        representation: "large",
        address: "0x402270",
        registers: ["x0", "x1"],
        words: ["0xd00000000000002e", "0x8000000000402250"],
      },
    ];
    expect(
      parseFunctionValueFixture("analyze_function", {
        ...dossier,
        swift_string_literals: literals,
        swift_string_literal_omissions: [],
      }),
    ).toMatchObject({ ok: true, value: { swift_string_literals: literals } });
  });
});

describe("Ghidra compact reference provenance", () => {
  it("distinguishes incoming references, examined emptiness and unavailable coverage at data addresses", () => {
    const instruction = {
      ...compactInstruction(),
      address: "ram:0x402000",
      status: "data",
      procedure: null,
      containing_data: {
        address: "ram:0x402000",
        length: 4,
        type_id: "/dword",
        provenance: "ghidra-listing",
      },
    };
    const reference = {
      ...compactReference(),
      source_address: "ram:00401000",
      target_address: instruction.address,
      type: "WRITE",
      call: false,
      data: true,
      write: true,
    };
    for (const incoming of [
      {},
      { incoming_references: null },
      { incoming_references: [] },
      { incoming_references: [reference] },
      { incoming_references: [{ ...reference, primary: null, source: null }] },
    ]) {
      const expected = { ...instruction, ...incoming };
      const parsed = parseFunctionValueFixture(
        "inspect_native_instruction",
        expected,
      );
      if (!parsed.ok) throw parsed.error;
      expect(parsed.value).toEqual(expected);
    }
    expect(
      parseFunctionValueFixture("inspect_native_instruction", {
        ...instruction,
        incoming_references: [{ ...reference, primary: "false" }],
      }),
    ).toMatchObject({ ok: false, error: { _tag: "AnalysisOutputError" } });
  });

  const operations = [
    ["inspect_native_instruction", compactInstruction],
    ["resolve_native_call_targets", compactCallTargets],
  ] as const;

  it.each(operations)(
    "preserves complete, legacy and unknown facts in %s",
    (operation, output) => {
      const complete = compactReference();
      const legacy = Object.fromEntries(
        Object.entries(complete).filter(
          ([key]) =>
            ![
              "source_address",
              "data",
              "read",
              "write",
              "primary",
              "provenance",
              "source",
            ].includes(key),
        ),
      );
      const unknown = {
        ...legacy,
        source_address: null,
        data: null,
        read: null,
        write: null,
        primary: null,
        provenance: null,
        source: null,
      };
      for (const reference of [complete, legacy, unknown]) {
        const expected = output([reference]);
        const parsed = parseFunctionValueFixture(operation, expected);
        if (!parsed.ok) throw parsed.error;
        expect(parsed.value).toEqual(expected);
      }
    },
  );

  it.each(operations)(
    "rejects malformed present provenance in %s",
    (operation, output) => {
      for (const [field, value] of [
        ["source_address", 1],
        ["data", "true"],
        ["read", 1],
        ["write", 0],
        ["primary", "false"],
        ["provenance", ""],
        ["source", false],
      ] as const) {
        expect(
          parseFunctionValueFixture(
            operation,
            output([{ ...compactReference(), [field]: value }]),
          ),
        ).toMatchObject({
          ok: false,
          error: { _tag: "AnalysisOutputError" },
        });
      }
    },
  );
});

describe("Ghidra native instruction flow classification evidence", () => {
  it("preserves observed instruction flow classification evidence and handles emptiness and omission", () => {
    const base = compactInstruction();
    const evidenceListing = [
      { source: "ghidra-listing-flow-type", value: "UNCONDITIONAL_CALL" },
    ];
    const evidencePcode = [
      { source: "ghidra-listing-flow-type", value: "TERMINAL" },
      { source: "ghidra-instruction-pcode", value: "RETURN" },
    ];
    for (const evidence of [undefined, [], evidenceListing, evidencePcode]) {
      const wire = {
        ...base,
        flow: {
          ...base.flow,
          ...(evidence === undefined
            ? {}
            : { classification_evidence: evidence }),
        },
      };
      const parsed = parseFunctionValueFixture(
        "inspect_native_instruction",
        wire,
      );
      if (!parsed.ok) throw parsed.error;
      if (
        typeof parsed.value !== "object" ||
        parsed.value === null ||
        !("flow" in parsed.value) ||
        typeof parsed.value.flow !== "object" ||
        parsed.value.flow === null
      )
        throw new TypeError("expected parsed value with flow object");
      if (evidence === undefined) {
        expect(parsed.value.flow).not.toHaveProperty("classification_evidence");
      } else {
        expect(parsed.value.flow).toMatchObject({
          classification_evidence: evidence,
        });
      }
    }
  });

  it.each([
    {
      label: "empty source string",
      entry: { source: "", value: "RETURN" },
    },
    {
      label: "empty value string",
      entry: { source: "ghidra", value: "" },
    },
    {
      label: "numeric value instead of string",
      entry: { source: "ghidra", value: 123 },
    },
    {
      label: "unexpected extra properties",
      entry: { source: "ghidra", value: "RETURN", unexpected: true },
    },
  ])(
    "rejects malformed classification_evidence entry ($label)",
    ({ entry }) => {
      const wire = {
        ...compactInstruction(),
        flow: {
          ...compactInstruction().flow,
          classification_evidence: [entry],
        },
      };
      expect(
        parseFunctionValueFixture("inspect_native_instruction", wire),
      ).toMatchObject({
        ok: false,
        error: { _tag: "AnalysisOutputError" },
      });
    },
  );

  it("rejects non-array classification_evidence", () => {
    const wire = {
      ...compactInstruction(),
      flow: {
        ...compactInstruction().flow,
        classification_evidence: "invalid",
      },
    };
    expect(
      parseFunctionValueFixture("inspect_native_instruction", wire),
    ).toMatchObject({
      ok: false,
      error: { _tag: "AnalysisOutputError" },
    });
  });
});

describe("Ghidra jump-table mapping contract", () => {
  it("preserves evidenced defaults separately from cases and unresolved targets", () => {
    const dossier = functionDossierSchema.parse(ghidraFunctionDossier());
    const boundary = dossier.native_api;
    if (boundary?.available !== true)
      throw new TypeError("Ghidra native API fixture is unavailable");
    const table = boundary.jump_tables[0];
    const mapping = table?.mappings[0];
    if (table === undefined || mapping === undefined)
      throw new TypeError("Ghidra jump-table fixture is unavailable");
    const defaults = [
      {
        target_address: mapping.target_address,
        confidence: "high",
        evidence: [
          {
            kind: "jump-table",
            source: "ghidra-clang-case-token",
            detail: "Default label reaches this recovered destination.",
          },
        ],
      },
    ];
    const parsed = parseFunctionValueFixture("analyze_function", {
      ...dossier,
      native_api: {
        ...boundary,
        jump_tables: [
          {
            ...table,
            default_targets: defaults,
            mappings: [
              mapping,
              { ...mapping, case_value: null, target_address: "0x401030" },
            ],
          },
        ],
      },
    });
    if (!parsed.ok) throw parsed.error;
    const output = functionDossierSchema.parse(parsed.value).native_api;
    if (output?.available !== true)
      throw new TypeError("Ghidra native API fixture is unavailable");
    expect(output.jump_tables[0]).toMatchObject({
      default_targets: defaults,
      mappings: [
        { case_value: 0, target_address: "0x401020" },
        { case_value: null, target_address: "0x401030" },
      ],
    });
  });

  it("rejects omitted default observations instead of repairing obsolete bridge output", () => {
    const dossier = functionDossierSchema.parse(ghidraFunctionDossier());
    const boundary = dossier.native_api;
    if (boundary?.available !== true)
      throw new TypeError("Ghidra native API fixture is unavailable");
    const table = boundary.jump_tables[0];
    const mapping = table?.mappings[0];
    if (table === undefined || mapping === undefined)
      throw new TypeError("Ghidra jump-table fixture is unavailable");
    const { default_targets: omittedDefaults, ...withoutDefaults } = table;
    expect(omittedDefaults).toHaveLength(1);
    const parsed = parseFunctionValueFixture("analyze_function", {
      ...dossier,
      native_api: {
        ...boundary,
        jump_tables: [
          { ...withoutDefaults, mappings: [{ ...mapping, case_value: null }] },
        ],
      },
    });
    expect(parsed).toMatchObject({
      ok: false,
      error: { _tag: "AnalysisOutputError" },
    });
  });

  it("rejects non-canonical default destinations and defaults without evidence", () => {
    const dossier = functionDossierSchema.parse(ghidraFunctionDossier());
    const boundary = dossier.native_api;
    if (boundary?.available !== true)
      throw new TypeError("Ghidra native API fixture is unavailable");
    const table = boundary.jump_tables[0];
    const mapping = table?.mappings[0];
    if (table === undefined || mapping === undefined)
      throw new TypeError("Ghidra jump-table fixture is unavailable");
    for (const destination of [
      {
        target_address: "0X401020",
        confidence: "high",
        evidence: mapping.evidence,
      },
      { target_address: "0x401020", confidence: "high", evidence: [] },
    ]) {
      expect(
        parseFunctionValueFixture("analyze_function", {
          ...dossier,
          native_api: {
            ...boundary,
            jump_tables: [{ ...table, default_targets: [destination] }],
          },
        }),
      ).toMatchObject({ ok: false, error: { _tag: "AnalysisOutputError" } });
    }
  });
});

describe("Ghidra parameter-list facts", () => {
  const boundary = () => {
    const dossier = functionDossierSchema.parse(ghidraFunctionDossier());
    if (dossier.native_api?.available !== true)
      throw new TypeError("Ghidra native API fixture is unavailable");
    return { dossier, boundary: dossier.native_api };
  };

  it.each([
    { basis: "signature", variadic: false },
    { basis: "signature", variadic: true },
    { basis: "recovered", variadic: false },
  ])(
    "admits the bridge's $basis parameter list (variadic $variadic)",
    (list) => {
      const { dossier, boundary: api } = boundary();
      const parsed = parseFunctionValueFixture("analyze_function", {
        ...dossier,
        native_api: { ...api, parameter_list: list },
      });
      if (!parsed.ok) throw parsed.error;
      expect(
        functionDossierSchema.parse(parsed.value).native_api,
      ).toMatchObject({ parameter_list: list });
    },
  );

  it.each([
    { basis: "declared", variadic: false },
    { basis: "signature" },
    { basis: "signature", variadic: "false" },
    { basis: "signature", variadic: false, complete: true },
  ])("rejects malformed bridge parameter-list facts %j", (list) => {
    const { dossier, boundary: api } = boundary();
    expect(
      parseFunctionValueFixture(
        "analyze_function",
        jsonValueSchema.parse({
          ...dossier,
          native_api: { ...api, parameter_list: list },
        }),
      ),
    ).toMatchObject({ ok: false, error: { _tag: "AnalysisOutputError" } });
  });

  it("requires the facts from the bridge while older retained dossiers stay readable", () => {
    const { dossier, boundary: api } = boundary();
    const { parameter_list: omitted, ...older } = api;
    expect(omitted).toEqual({ basis: "recovered", variadic: false });
    const retained = { ...dossier, native_api: older };
    expect(
      parseFunctionValueFixture("analyze_function", retained),
    ).toMatchObject({ ok: false, error: { _tag: "AnalysisOutputError" } });
    expect(functionDossierSchema.parse(retained).native_api).toEqual(older);
  });
});

describe("Ghidra function-analysis malformed results", () => {
  it.each(malformedOutputs())(
    "rejects malformed %s output",
    (_name, operation, value) => {
      expect(parseFunctionValueFixture(operation, value)).toMatchObject({
        ok: false,
        error: { _tag: "AnalysisOutputError" },
      });
    },
  );
});

const malformedSwiftStringLiterals = (
  dossier: Record<string, JsonValue>,
): Array<[string, GhidraFunctionOperation, JsonValue]> =>
  (
    [
      ["non-canonical Swift literal address", "large", "402240"],
      ["small Swift literal with storage", "small", "0x402270"],
      ["large Swift literal without storage", "large", null],
    ] as const
  ).map(([name, representation, address]) => [
    name,
    "analyze_function",
    {
      ...dossier,
      swift_string_literal_omissions: [],
      swift_string_literals: [
        {
          source_address: "0x401004",
          value: "The power setting could not be changed.",
          representation,
          address,
          registers: ["x0", "x1"],
          words: ["0xd000000000000027", "0x8000000000402220"],
        },
      ],
    },
  ]);

const malformedOutputs = (): Array<
  [string, GhidraFunctionOperation, JsonValue]
> => {
  const dossier = ghidraFunctionDossier();
  if (typeof dossier !== "object" || dossier === null || Array.isArray(dossier))
    throw new TypeError("Ghidra dossier fixture is invalid");
  const edge = ghidraReferenceEdge();
  const nativeApi = ghidraNativeApiBoundary();
  const jumpTable = nativeApi.jump_tables[0];
  const mapping = jumpTable?.mappings[0];
  if (jumpTable === undefined || mapping === undefined)
    throw new TypeError("Ghidra native API fixture is invalid");
  return [
    ["non-canonical address", "procedure_callers", ["401000"]],
    [
      "Swift literals without their omission record",
      "analyze_function",
      { ...dossier, swift_string_literals: [] },
    ],
    [
      "missing classification",
      "procedure_info",
      {
        name: "main",
        entrypoint: "0x401000",
        basicblock_count: 1,
        length: 1,
        signature: null,
        locals: [],
        body: {
          available: true,
          provenance: "ghidra-function-body-address-set",
          ranges: [{ start: "0x401000", end: "0x401000" }],
          total_bytes: 1,
          span_bytes: 1,
          non_contiguous: false,
          contains_entry: true,
        },
      },
    ],
    [
      "unavailable Ghidra reference kind",
      "procedure_references",
      {
        procedure: ghidraFunctionIdentity(),
        direction: "outgoing",
        references: [
          { ...edge, kind: { available: false, reason: "unknown" } },
        ],
        reference_kinds_available: true,
        unresolved_calls: [],
      },
    ],
    [
      "missing native API boundary",
      "analyze_function",
      Object.fromEntries(
        Object.entries(dossier).filter(([key]) => key !== "native_api"),
      ),
    ],
    ...malformedSwiftStringLiterals(dossier),
    [
      "non-canonical Swift literal omission address",
      "analyze_function",
      {
        ...dossier,
        swift_string_literals: [],
        swift_string_literal_omissions: [
          {
            source_address: "0x401004",
            representation: "large",
            address: "402240",
            byte_length: 39,
            reason: "capacity",
            registers: ["x0", "x1"],
            words: ["0xd000000000000027", "0x8000000000402220"],
          },
        ],
      },
    ],
    [
      "non-canonical native API target",
      "analyze_function",
      {
        ...dossier,
        native_api: {
          ...nativeApi,
          jump_tables: [
            {
              ...jumpTable,
              mappings: [
                {
                  ...mapping,
                  target_address: "401020",
                },
              ],
            },
          ],
        },
      },
    ],
    [
      "Hopper local provenance",
      "analyze_function",
      {
        ...dossier,
        procedure: {
          ...ghidraFunctionIdentity(),
          signature: null,
          locals: [
            {
              description: "opaque",
              provenance: "hopper-public-python-api",
            },
          ],
        },
      },
    ],
    [
      "inconsistent dossier bound",
      "analyze_function",
      {
        ...dossier,
        instruction_scan: { scanned: -1, truncated: false },
      },
    ],
    [
      "missing uncertainty limitations",
      "analyze_function",
      {
        ...dossier,
        limitations: [],
      },
    ],
    [
      "missing required uncertainty limitation code",
      "analyze_function",
      {
        ...dossier,
        limitation_codes: ["unresolved_computed_or_indirect_flows"],
      },
    ],
    [
      "omitted limitation_codes field",
      "analyze_function",
      Object.fromEntries(
        Object.entries(dossier).filter(([key]) => key !== "limitation_codes"),
      ),
    ],
    [
      "unrecognized limitation code",
      "analyze_function",
      {
        ...dossier,
        limitation_codes: [
          "unresolved_computed_or_indirect_flows",
          "provider_specific_representations",
          "unknown_code",
        ],
      },
    ],
  ];
};

describe("complete Ghidra function body range evidence", () => {
  const body = () => ({
    available: true,
    provenance: "ghidra-function-body-address-set",
    ranges: [
      { start: "0x401000", end: "0x401002" },
      { start: "0x401010", end: "0x401011" },
    ],
    total_bytes: 5,
    span_bytes: 18,
    non_contiguous: true,
    contains_entry: true,
  });
  const info = () => ({
    name: "fixture_main",
    entrypoint: "0x401000",
    basicblock_count: 2,
    length: 5,
    signature: null,
    locals: [],
    classification: ghidraFunctionClassification(),
    body: body(),
  });
  it("preserves inclusive disjoint ranges and distinguishes owned bytes from enclosing span", () => {
    expect(parseFunctionValueFixture("procedure_info", info())).toMatchObject({
      ok: true,
      value: { body: body(), length: 5 },
    });
  });
  it("rejects omitted body evidence instead of accepting a length as complete coverage", () => {
    const { body: omitted, ...withoutBody } = info();
    expect(omitted.total_bytes).toBe(5);
    expect(parseFunctionValueFixture("procedure_info", withoutBody).ok).toBe(
      false,
    );
  });
  it("requires local entry coverage but permits an observed empty external body", () => {
    const empty = {
      ...body(),
      ranges: [],
      total_bytes: 0,
      span_bytes: 0,
      non_contiguous: false,
      contains_entry: false,
    };
    expect(
      parseFunctionValueFixture("procedure_info", {
        ...info(),
        body: empty,
        length: 0,
      }).ok,
    ).toBe(false);
    expect(
      parseFunctionValueFixture("procedure_info", {
        ...info(),
        classification: { ...ghidraFunctionClassification(), external: true },
        body: empty,
        length: 0,
      }).ok,
    ).toBe(true);
  });
  it("rejects a missing body on nested dossier identities", () => {
    const dossier = functionDossierSchema.parse(ghidraFunctionDossier());
    const { body: omitted, ...identity } = ghidraFunctionIdentity();
    expect(omitted.total_bytes).toBe(6);
    expect(
      parseFunctionValueFixture("analyze_function", {
        ...dossier,
        callers: [identity],
      }).ok,
    ).toBe(false);
  });
  it("requires body length and Ghidra-specific body provenance", () => {
    expect(
      parseFunctionValueFixture("procedure_info", { ...info(), length: 18 }).ok,
    ).toBe(false);
    expect(
      parseFunctionValueFixture("procedure_info", {
        ...info(),
        body: { ...body(), provenance: "unreviewed" },
      }).ok,
    ).toBe(false);
  });
  it.each([
    { total_bytes: 18 },
    { span_bytes: 5 },
    { non_contiguous: false },
    { contains_entry: false },
    {
      ranges: [
        { start: "0x401000", end: "0x401002" },
        { start: "0x401002", end: "0x401004" },
      ],
    },
    { ranges: [{ start: "0x401002", end: "0x401000" }] },
  ])("rejects contradictory complete body facts %j", (change) => {
    expect(
      parseFunctionValueFixture("procedure_info", {
        ...info(),
        body: { ...body(), ...change },
      }).ok,
    ).toBe(false);
  });
});

describe("Ghidra native instruction decoder context for ARM TMode and MIPS ISA_MODE", () => {
  it.each([
    {
      arch: "ARM:LE:32:v7",
      register: "TMode",
      value: "1",
      description: "Thumb execution mode",
    },
    {
      arch: "ARM:LE:32:v7",
      register: "TMode",
      value: "0",
      description: "ARM 32-bit execution mode",
    },
    {
      arch: "MIPS:LE:32:default",
      register: "ISA_MODE",
      value: "1",
      description: "MIPS16 mode",
    },
    {
      arch: "MIPS:LE:32:default",
      register: "ISA_MODE",
      value: "0",
      description: "Standard MIPS32 mode",
    },
  ])(
    "preserves $description ($register=$value) across boundary",
    ({ arch, register, value }) => {
      const instruction = {
        ...compactInstruction(),
        architecture: arch,
        decoder_context: [
          {
            register,
            value,
            source: "ghidra-program-context",
          },
        ],
      };
      const parsed = parseFunctionValueFixture(
        "inspect_native_instruction",
        instruction,
      );
      expect(parsed.ok).toBe(true);
      if (!parsed.ok) return;
      expect(parsed.value).toMatchObject({
        architecture: arch,
        decoder_context: [
          { register, value, source: "ghidra-program-context" },
        ],
      });
    },
  );

  it("admits null value for uninitialized processor context register", () => {
    const instruction = {
      ...compactInstruction(),
      architecture: "ARM:LE:32:v7",
      decoder_context: [
        {
          register: "TMode",
          value: null,
          source: "ghidra-program-context",
        },
      ],
    };
    const parsed = parseFunctionValueFixture(
      "inspect_native_instruction",
      instruction,
    );
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.value).toMatchObject({
      decoder_context: [{ register: "TMode", value: null }],
    });
  });

  it("rejects malformed decoder context entries", () => {
    const emptyRegister = {
      ...compactInstruction(),
      decoder_context: [{ register: "", value: "1", source: "ghidra" }],
    };
    expect(
      parseFunctionValueFixture("inspect_native_instruction", emptyRegister).ok,
    ).toBe(false);

    const emptySource = {
      ...compactInstruction(),
      decoder_context: [{ register: "TMode", value: "1", source: "" }],
    };
    expect(
      parseFunctionValueFixture("inspect_native_instruction", emptySource).ok,
    ).toBe(false);

    for (const invalidEntry of [
      { register: "ISA_MODE", value: "", source: "ghidra" },
      { register: "ISA_MODE", value: 1, source: "ghidra" },
      { register: "ISA_MODE", value: "1", source: "ghidra", extra: true },
    ]) {
      expect(
        parseFunctionValueFixture("inspect_native_instruction", {
          ...compactInstruction(),
          decoder_context: [invalidEntry],
        }),
      ).toMatchObject({ ok: false, error: { _tag: "AnalysisOutputError" } });
    }

    expect(
      parseFunctionValueFixture("inspect_native_instruction", {
        ...compactInstruction(),
        decoder_context: "invalid",
      }),
    ).toMatchObject({ ok: false, error: { _tag: "AnalysisOutputError" } });
  });

  it("handles omitted and empty decoder_context arrays", () => {
    const omitted = parseFunctionValueFixture(
      "inspect_native_instruction",
      compactInstruction(),
    );
    expect(omitted.ok).toBe(true);
    if (omitted.ok) expect(omitted.value).not.toHaveProperty("decoder_context");

    const empty = parseFunctionValueFixture("inspect_native_instruction", {
      ...compactInstruction(),
      decoder_context: [],
    });
    expect(empty).toMatchObject({
      ok: true,
      value: { decoder_context: [] },
    });
  });
});

describe("Ghidra dossier nested boundary composition", () => {
  const identityLocations = [
    "caller",
    "callee",
    "incoming source",
    "incoming target",
    "outgoing source",
    "outgoing target",
  ] as const;
  const withIdentity = (
    location: (typeof identityLocations)[number],
    identity: JsonValue,
  ): JsonValue => {
    const dossier = functionDossierSchema.parse(ghidraFunctionDossier());
    if (location === "caller") return { ...dossier, callers: [identity] };
    if (location === "callee") return { ...dossier, callees: [identity] };
    const collection = location.startsWith("incoming")
      ? "incoming_references"
      : "outgoing_references";
    const field = location.endsWith("source")
      ? "source_procedure"
      : "target_procedure";
    return {
      ...dossier,
      [collection]: [{ ...ghidraReferenceEdge(), [field]: identity }],
    };
  };

  it.each(identityLocations)(
    "retains the dossier's optional symbol and empty name on a nested %s identity",
    (location) => {
      const { symbol: omitted, ...identity } = ghidraFunctionIdentity();
      expect(omitted).toBeDefined();
      const value = withIdentity(location, { ...identity, name: "" });
      expect(
        parseFunctionValueFixture("analyze_function", value),
      ).toMatchObject({
        ok: true,
        value,
      });
    },
  );

  it.each(identityLocations)(
    "rejects noncanonical address and foreign body/classification provenance on a nested %s identity",
    (location) => {
      const identity = ghidraFunctionIdentity();
      for (const change of [
        { address: "401000" },
        { body: { ...identity.body, provenance: "foreign-provider" } },
        { body: { ...identity.body, contains_entry: false } },
        {
          classification: {
            ...identity.classification,
            provenance: "foreign-provider",
          },
        },
      ])
        expect(
          parseFunctionValueFixture(
            "analyze_function",
            withIdentity(location, { ...identity, ...change }),
          ),
        ).toMatchObject({ ok: false, error: { _tag: "AnalysisOutputError" } });
    },
  );

  it.each(["incoming_references", "outgoing_references"] as const)(
    "requires Ghidra reference-manager provenance inside %s",
    (collection) => {
      const edge = ghidraReferenceEdge();
      expect(
        parseFunctionValueFixture("analyze_function", {
          ...functionDossierSchema.parse(ghidraFunctionDossier()),
          [collection]: [
            {
              ...edge,
              kind: { ...edge.kind, provenance: "hopper-public-python-api" },
            },
          ],
        }),
      ).toMatchObject({ ok: false, error: { _tag: "AnalysisOutputError" } });
    },
  );

  it.each([
    {
      name: "comment address",
      fixture: (address: string) => ({
        comments: [{ address, kind: "comment", text: "observed comment" }],
      }),
    },
    {
      name: "basic-block start",
      fixture: (address: string) => ({
        basic_blocks: [{ start: address, end: "0x401006", successors: [] }],
      }),
    },
    {
      name: "basic-block successor",
      fixture: (address: string) => ({
        basic_blocks: [
          { start: "0x401000", end: "0x401006", successors: [address] },
        ],
      }),
    },
    {
      name: "referenced name source",
      fixture: (address: string) => ({
        referenced_names: [
          { address: "0x402000", source_address: address, value: "observed" },
        ],
      }),
    },
    {
      name: "referenced string source",
      fixture: (address: string) => ({
        referenced_strings: [
          { address: "0x402000", source_address: address, value: "observed" },
        ],
      }),
    },
  ])("requires a canonical $name", ({ fixture }) => {
    const dossier = functionDossierSchema.parse(ghidraFunctionDossier());
    expect(
      parseFunctionValueFixture("analyze_function", {
        ...dossier,
        ...fixture("0x401000"),
      }).ok,
    ).toBe(true);
    expect(
      parseFunctionValueFixture("analyze_function", {
        ...dossier,
        ...fixture("401000"),
      }),
    ).toMatchObject({ ok: false, error: { _tag: "AnalysisOutputError" } });
  });
});

describe("Ghidra native facet coordinate admission", () => {
  it.each(["dispatch", "data source"] as const)(
    "requires canonical jump-table %s coordinates",
    (location) => {
      const dossier = functionDossierSchema.parse(ghidraFunctionDossier());
      const boundary = dossier.native_api;
      if (boundary?.available !== true)
        throw new Error("Missing native API fixture");
      const table = boundary.jump_tables[0];
      const source = table?.data_sources[0];
      if (table === undefined || source === undefined)
        throw new Error("Missing jump-table fixture");
      expect(parseFunctionValueFixture("analyze_function", dossier).ok).toBe(
        true,
      );
      expect(
        parseFunctionValueFixture("analyze_function", {
          ...dossier,
          native_api: {
            ...boundary,
            jump_tables: [
              {
                ...table,
                ...(location === "dispatch"
                  ? { dispatch_address: "401010" }
                  : { data_sources: [{ ...source, address: "403000" }] }),
              },
            ],
          },
        }),
      ).toMatchObject({ ok: false, error: { _tag: "AnalysisOutputError" } });
    },
  );

  it.each(["operation", "input", "output"] as const)(
    "requires canonical p-code %s coordinates without inventing null locations",
    (location) => {
      const dossier = functionDossierSchema.parse(ghidraFunctionDossier());
      const flow = dossier.native_value_flow;
      if (flow?.available !== true) throw new Error("Missing p-code fixture");
      const operation = flow.operations[0];
      const input = operation?.inputs[0];
      const output = operation?.output;
      if (operation === undefined || input === undefined || output == null)
        throw new Error("Missing p-code operation fixture");
      for (const address of ["register:0x0", null, "register:0"] as const) {
        if (location === "operation" && address === null) continue;
        const changed = {
          ...operation,
          ...(location === "operation"
            ? { address }
            : location === "input"
              ? { inputs: [{ ...input, location: address }] }
              : { output: { ...output, location: address } }),
        };
        expect(
          parseFunctionValueFixture("analyze_function", {
            ...dossier,
            native_value_flow: { ...flow, operations: [changed] },
          }).ok,
        ).toBe(address !== "register:0");
      }
    },
  );
});

it("accepts an address outside every function as an incoming-reference target, without function facts", () => {
  const target = {
    address: "0x18004a168",
    name: "PTR_VirtualAlloc_18004a168",
    symbol: null,
    classification: null,
    body: { available: false, reason: "outside every Ghidra function" },
  };
  const observation = (procedure: JsonValue) => ({
    procedure,
    direction: "incoming",
    references: [ghidraReferenceEdge()],
    reference_kinds_available: true,
    unresolved_calls: [],
  });
  expect(
    parseFunctionValueFixture("procedure_references", observation(target)),
  ).toMatchObject({ ok: true, value: { procedure: target } });
  expect(
    parseFunctionValueFixture(
      "procedure_references",
      observation({ ...ghidraFunctionIdentity(), classification: null }),
    ),
  ).toMatchObject({ ok: false, error: { _tag: "AnalysisOutputError" } });
});

describe("Ghidra references into a byte range", () => {
  const observation = {
    procedure: {
      address: "0x2000",
      name: "table",
      symbol: null,
      classification: null,
      body: { available: false, reason: "a byte range was selected" },
    },
    direction: "incoming",
    references: [{ ...ghidraReferenceEdge(), target_address: "0x200f" }],
    reference_kinds_available: true,
    unresolved_calls: [],
    range: { start: "0x2000", end: "0x200f" },
  };

  it.each([
    { name: "a target on the last byte", change: {}, accepted: true },
    {
      name: "a target after the range",
      change: { range: { start: "0x2000", end: "0x200e" } },
      accepted: false,
    },
    {
      name: "a target in another address space",
      change: { range: { start: "ram:0x2000", end: "ram:0x200f" } },
      accepted: false,
    },
    {
      name: "outgoing references",
      change: { direction: "outgoing" },
      accepted: false,
    },
  ])("checks $name", ({ change, accepted }) => {
    expect(
      parseFunctionValueFixture("procedure_references", {
        ...observation,
        ...change,
      }).ok,
    ).toBe(accepted);
  });

  it.each([
    { input: { direction: "incoming", size: 64 }, accepted: true },
    { input: { direction: "outgoing", size: 64 }, accepted: false },
    { input: { size: 64 }, accepted: false },
    { input: { direction: "incoming", size: 0 }, accepted: false },
  ])("admits $input: $accepted", ({ input, accepted }) => {
    expect(
      parseGhidraFunctionInput("procedure_references", {
        procedure: "0x2000",
        ...input,
      }).ok,
    ).toBe(accepted);
  });
});

describe("Ghidra instruction reference MMIO attribution", () => {
  const peripheral = {
    ...compactReference(),
    target_address: "0x40021000",
    type: "DATA",
    call: false,
    computed: false,
  };
  const instruction = (architecture: string, target = "0x40021000") => ({
    ...compactInstruction([{ ...peripheral, target_address: target }]),
    architecture,
    incoming_references: [{ ...peripheral, target_address: target }],
  });
  const parse = (value: JsonValue) => {
    const parsed = parseGhidraFunctionResult(
      "inspect_native_instruction",
      value,
    );
    if (!parsed.ok) throw parsed.error;
    return parsed.value.value as unknown as {
      references: Array<Record<string, JsonValue>>;
      incoming_references: Array<Record<string, JsonValue>>;
    };
  };
  const expected = {
    region_kind: "cortex_m_peripheral",
    attribution_basis: "address_map_convention",
    architectural_block: null,
  };

  it("adds mmio to references and incoming references on a Cortex-M program", () => {
    const parsed = parse(instruction("ARM:LE:32:Cortex") as JsonValue);
    expect(parsed.references[0]?.mmio).toEqual(expected);
    expect(parsed.incoming_references[0]?.mmio).toEqual(expected);
    const v8 = parse(instruction("ARM:LE:32:v8-m") as JsonValue);
    expect(v8.references[0]?.mmio).toEqual(expected);
  });

  it.each([
    [
      "Xtensa:LE:32:default",
      "0x3ff00000",
      "esp_peripheral",
      "address_map_convention",
    ],
    [
      "MIPS:LE:32:default",
      "0xa0000000",
      "mips_kseg1_mmio",
      "architecture_manual",
    ],
    [
      "MIPS:BE:32:default",
      "0xa0000000",
      "mips_kseg1_mmio",
      "architecture_manual",
    ],
    [
      "PowerPC:BE:32:default",
      "0xc3e00000",
      "architectural_mmio",
      "address_map_convention",
    ],
    [
      "RISCV:LE:32:default",
      "0x02000000",
      "architectural_mmio",
      "address_map_convention",
    ],
    [
      "RISCV:LE:64:default",
      "0x60000000",
      "architectural_mmio",
      "address_map_convention",
    ],
    [
      "AARCH64:LE:64:v8A",
      "0x08000000",
      "architectural_mmio",
      "address_map_convention",
    ],
  ] as const)(
    "adds mmio on %s",
    (architecture, target, regionKind, attributionBasis) => {
      const parsed = parse(instruction(architecture, target) as JsonValue);
      const mmio = {
        region_kind: regionKind,
        attribution_basis: attributionBasis,
        architectural_block: null,
      };
      expect(parsed.references[0]?.mmio).toEqual(mmio);
      expect(parsed.incoming_references[0]?.mmio).toEqual(mmio);
    },
  );

  it.each(["x86:LE:32:default", "ARM:LE:32:v7", "PowerPC:BE:64:default"])(
    "omits mmio on %s",
    (architecture) => {
      const parsed = parse(instruction(architecture) as JsonValue);
      expect(parsed.references[0]).not.toHaveProperty("mmio");
      expect(parsed.incoming_references[0]).not.toHaveProperty("mmio");
    },
  );

  it("omits mmio for a target in a non-default address space", () => {
    const parsed = parse(
      instruction("ARM:LE:32:Cortex", "register:0x40021000") as JsonValue,
    );
    expect(parsed.references[0]).not.toHaveProperty("mmio");
  });

  it("never passes a provider-supplied mmio through", () => {
    const forged = {
      region_kind: "other",
      attribution_basis: "address_map_convention",
      architectural_block: null,
    };
    const withRaw = (architecture: string, target: string) => ({
      ...compactInstruction([
        { ...peripheral, target_address: target, mmio: forged },
      ]),
      architecture,
      incoming_references: [
        { ...peripheral, target_address: target, mmio: forged },
      ],
    });
    for (const [arch, target] of [
      ["x86:LE:32:default", "0x40021000"],
      ["ARM:LE:32:Cortex", "register:0x40021000"],
      ["MIPS:LE:32:default", "0xa0000000"],
    ] as const) {
      const parsed = parse(withRaw(arch, target) as JsonValue);
      if (arch === "MIPS:LE:32:default") {
        expect(parsed.references[0]?.mmio).toEqual({
          region_kind: "mips_kseg1_mmio",
          attribution_basis: "architecture_manual",
          architectural_block: null,
        });
        continue;
      }
      expect(parsed.references[0]).not.toHaveProperty("mmio");
      expect(parsed.incoming_references[0]).not.toHaveProperty("mmio");
    }
    const parsed = parse(
      withRaw("ARM:LE:32:Cortex", "0x40021000") as JsonValue,
    );
    expect(parsed.references[0]?.mmio).toEqual(expected);
  });

  it("rejects mmio on call-target references", () => {
    const withMmio = compactCallTargets([{ ...peripheral, mmio: expected }]);
    expect(
      parseFunctionValueFixture("resolve_native_call_targets", withMmio),
    ).toMatchObject({ ok: false, error: { _tag: "AnalysisOutputError" } });
    expect(
      parseFunctionValueFixture(
        "resolve_native_call_targets",
        compactCallTargets([peripheral]),
      ),
    ).toMatchObject({ ok: true });
  });

  it("keeps unavailable incoming references unavailable", () => {
    for (const incoming of [null, undefined]) {
      const value = {
        ...compactInstruction([peripheral]),
        architecture: "ARM:LE:32:Cortex",
        ...(incoming === undefined ? {} : { incoming_references: incoming }),
      };
      const parsed = parseGhidraFunctionResult(
        "inspect_native_instruction",
        value as JsonValue,
      );
      if (!parsed.ok) throw parsed.error;
      const result = parsed.value.value as unknown as Record<string, JsonValue>;
      expect(result.incoming_references).toBe(incoming);
      expect("incoming_references" in result).toBe(incoming !== undefined);
    }
  });
});
