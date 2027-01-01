import { jsonValueSchema } from "../domain/jsonValue.js";
import {
  TYPE_REFERENCE_CURSOR,
  sessionMaskReferences,
} from "../domain/native/nativeDataTypeReferences.fixture.js";
import { describe, expect, it } from "vitest";
import { z } from "zod";

import { issueFacts } from "../../tests/support/issueFacts.js";

import type { JsonValue } from "../domain/jsonValue.js";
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

const refusalFacts = (
  parsed: ReturnType<typeof parseGhidraFunctionResult>,
): string[] => {
  if (parsed.ok) throw new Error("Expected a refusal");
  if (!(parsed.error.cause instanceof z.ZodError)) throw parsed.error;
  return issueFacts(parsed.error.cause);
};
const refusedAt = (
  operation: GhidraFunctionOperation,
  value: JsonValue,
): string[] =>
  refusalFacts(
    parseGhidraFunctionResult(
      operation,
      observationOperations.has(operation) ? { value, limitations: [] } : value,
    ),
  );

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

describe("Ghidra function-analysis result values", () => {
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
    ["procedure_pseudo_code", null],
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

const procedureInfo = (): Record<string, JsonValue> => ({
  name: "fixture_main",
  entrypoint: "0x401000",
  basicblock_count: 2,
  length: 5,
  signature: null,
  locals: [],
  classification: ghidraFunctionClassification(),
  body: {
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
  },
});
const referenceEdge = () => ({
  ...ghidraReferenceEdge(),
  target_procedure: ghidraFunctionIdentity(),
});
const SWIFT = {
  source_address: "0x401004",
  representation: "large",
  address: "0x402240",
  registers: ["x0", "x1"],
  words: ["0xd000000000000027", "0x8000000000402220"],
};
const FULL_VALUES: Partial<
  Record<GhidraFunctionOperation, () => Record<string, JsonValue>>
> = {
  analyze_function: () => ({
    ...(ghidraFunctionDossier() as Record<string, JsonValue>),
    callers: [ghidraFunctionIdentity()],
    callees: [ghidraFunctionIdentity()],
    incoming_references: [referenceEdge()],
    outgoing_references: [referenceEdge()],
    unresolved_calls: [{ address: "0x401004", reason: "No destination." }],
    comments: [{ address: "0x401000", kind: "comment", text: "observed" }],
    basic_blocks: [
      { start: "0x401000", end: "0x401006", successors: ["0x401000"] },
    ],
    referenced_names: [
      { address: "0x402000", source_address: "0x401000", value: "observed" },
    ],
    swift_string_literals: [
      { ...SWIFT, value: "The power setting could not be changed." },
    ],
    swift_string_literal_omissions: [
      { ...SWIFT, byte_length: 39, reason: "capacity" },
    ],
  }),
  procedure_info: procedureInfo,
  procedure_references: () => ({
    procedure: ghidraFunctionIdentity(),
    direction: "incoming",
    references: [{ ...referenceEdge(), target_address: "0x401005" }],
    reference_kinds_available: true,
    unresolved_calls: [],
    range: { start: "0x401000", end: "0x401005" },
  }),
  inspect_native_instruction: () => ({
    ...compactInstruction([compactReference()]),
    flow: {
      ...compactInstruction().flow,
      classification_evidence: [{ source: "ghidra", value: "RETURN" }],
    },
    incoming_references: [compactReference()],
    decoder_context: [{ register: "TMode", value: "1", source: "ghidra" }],
  }),
  resolve_native_call_targets: () => compactCallTargets([compactReference()]),
};

const edited = (
  value: Record<string, JsonValue>,
  path: string,
  replacement: JsonValue | undefined,
): Record<string, JsonValue> => {
  const copy = structuredClone(value);
  const keys = path.split(".");
  const field = keys.pop()!;
  const owner = keys.reduce<object>((object, key) => {
    const next: unknown = Reflect.get(object, key);
    if (typeof next !== "object" || next === null)
      throw new Error(`Missing ${path} in the fixture`);
    return next;
  }, copy);
  if (!Reflect.has(owner, field))
    throw new Error(`Missing ${path} in the fixture`);
  if (replacement === undefined) Reflect.deleteProperty(owner, field);
  else Reflect.set(owner, field, replacement);
  return copy;
};

it.each(Object.entries(FULL_VALUES))(
  "keeps every fact of a full %s value",
  (operation, full) => {
    expect(
      parseFunctionValueFixture(operation as GhidraFunctionOperation, full()),
    ).toEqual({ ok: true, value: full() });
  },
);

const IDENTITIES = [
  "callers.0",
  "callees.0",
  "incoming_references.0.source_procedure",
  "incoming_references.0.target_procedure",
  "outgoing_references.0.source_procedure",
  "outgoing_references.0.target_procedure",
];
const DOSSIER_ADDRESSES = [
  "unresolved_calls.0.address",
  "comments.0.address",
  "basic_blocks.0.start",
  "basic_blocks.0.successors.0",
  "referenced_names.0.source_address",
  "referenced_strings.0.source_address",
  "swift_string_literals.0.address",
  "swift_string_literal_omissions.0.address",
  "native_api.jump_tables.0.dispatch_address",
  "native_api.jump_tables.0.data_sources.0.address",
  "native_api.jump_tables.0.mappings.0.target_address",
  "native_api.jump_tables.0.default_targets.0.target_address",
];
const REFERENCE_FACTS = {
  source_address: 1,
  data: "true",
  read: 1,
  write: 0,
  primary: "false",
  provenance: "",
  source: false,
};
const LIST = "native_api.parameter_list";
const EVIDENCE = "flow.classification_evidence.0";
const CONTEXT = "decoder_context.0";

const REFUSALS: readonly (readonly [
  GhidraFunctionOperation,
  string,
  JsonValue | undefined,
  string?,
])[] = [
  ...DOSSIER_ADDRESSES.map(
    (path) => ["analyze_function", path, "401000"] as const,
  ),
  ...["address", "inputs.0.location", "output.location"].map(
    (path) =>
      [
        "analyze_function",
        `native_value_flow.operations.0.${path}`,
        "register:0",
      ] as const,
  ),
  ...IDENTITIES.flatMap(
    (path) =>
      [
        ["analyze_function", `${path}.address`, "401000"],
        ["analyze_function", `${path}.body.provenance`, "foreign-provider"],
        ["analyze_function", `${path}.body.contains_entry`, false, path],
        ["analyze_function", `${path}.classification.provenance`, "foreign"],
        ["analyze_function", `${path}.body`, undefined],
      ] as const,
  ),
  ["analyze_function", "incoming_references.0.kind.provenance", "hopper"],
  ["analyze_function", "outgoing_references.0.kind.provenance", "hopper"],
  [
    "analyze_function",
    "native_value_flow.operations.0.block_membership",
    undefined,
  ],
  ["analyze_function", "native_value_flow.parameters", undefined],
  ["analyze_function", "native_value_flow.parameter_uses", undefined],
  [
    "analyze_function",
    "native_value_flow.def_use",
    [{ definition: "0x401000#missing", use: "0x401000#0", input_index: 0 }],
    "native_value_flow",
  ],
  ["analyze_function", "native_api", undefined],
  ["analyze_function", "native_api.jump_tables.0.default_targets", undefined],
  [
    "analyze_function",
    "native_api.jump_tables.0.default_targets.0.evidence",
    [],
  ],
  ["analyze_function", `${LIST}.basis`, "declared"],
  ["analyze_function", `${LIST}.variadic`, undefined],
  ["analyze_function", `${LIST}.variadic`, "false"],
  [
    "analyze_function",
    LIST,
    { basis: "signature", variadic: false, complete: true },
    `${LIST}.complete`,
  ],
  ["analyze_function", "swift_string_literal_omissions", undefined],
  [
    "analyze_function",
    "swift_string_literals.0.representation",
    "small",
    "swift_string_literals.0.address",
  ],
  ["analyze_function", "swift_string_literals.0.address", null],
  [
    "analyze_function",
    "procedure.locals",
    [{ description: "opaque", provenance: "hopper-public-python-api" }],
    "procedure.locals.0.provenance",
  ],
  ["analyze_function", "limitations", [], "#uncertainty-declared"],
  [
    "analyze_function",
    "limitation_codes",
    ["unresolved_computed_or_indirect_flows"],
    "#uncertainty-declared",
  ],
  ["analyze_function", "limitation_codes", undefined],
  ["analyze_function", "limitation_codes.1", "unknown_code"],
  ["procedure_info", "classification", undefined],
  ["procedure_info", "body", undefined],
  ["procedure_info", "length", 18, "#body-matches-entry-and-length"],
  ["procedure_info", "body.provenance", "unreviewed"],
  ["procedure_info", "body.total_bytes", 18, "body#totals-match-ranges"],
  ["procedure_info", "body.span_bytes", 5, "body#totals-match-ranges"],
  ["procedure_info", "body.non_contiguous", false, "body#totals-match-ranges"],
  [
    "procedure_info",
    "body.contains_entry",
    false,
    "#body-matches-entry-and-length",
  ],
  [
    "procedure_info",
    "body.ranges.1.start",
    "0x401002",
    "body#ranges-ordered-disjoint-maximal",
  ],
  ["procedure_info", "body.ranges.0.end", "0x400fff", "body"],
  ...["source_procedure", "target_procedure"].flatMap(
    (field) =>
      [
        ["procedure_references", `references.0.${field}.symbol`, undefined],
        ["procedure_references", `references.0.${field}.symbol.primary`, "yes"],
      ] as const,
  ),
  ["procedure_references", "procedure.symbol", undefined, "procedure"],
  ["procedure_references", "procedure.symbol.primary", "yes", "procedure"],
  ["procedure_references", "procedure.classification", null, "procedure"],
  ["procedure_references", "references.0.kind.available", false],
  ["procedure_references", "reference_kinds_available", undefined],
  ["procedure_references", "unresolved_calls", undefined],
  ["procedure_references", "range.end", "0x401004", "range"],
  [
    "procedure_references",
    "range",
    { start: "ram:0x401000", end: "ram:0x401005" },
  ],
  ["procedure_references", "direction", "outgoing", "range"],
  ...Object.entries(REFERENCE_FACTS).flatMap(
    ([field, value]) =>
      [
        ["inspect_native_instruction", `references.0.${field}`, value],
        [
          "resolve_native_call_targets",
          `targets.0.references.0.${field}`,
          value,
        ],
      ] as const,
  ),
  ["inspect_native_instruction", "incoming_references.0.primary", "false"],
  ["inspect_native_instruction", `${EVIDENCE}.source`, ""],
  ["inspect_native_instruction", `${EVIDENCE}.value`, ""],
  ["inspect_native_instruction", `${EVIDENCE}.value`, 123],
  [
    "inspect_native_instruction",
    EVIDENCE,
    { source: "a", value: "b", extra: 1 },
    `${EVIDENCE}.extra`,
  ],
  ["inspect_native_instruction", "flow.classification_evidence", "invalid"],
  ["inspect_native_instruction", `${CONTEXT}.register`, ""],
  ["inspect_native_instruction", `${CONTEXT}.source`, ""],
  ["inspect_native_instruction", `${CONTEXT}.value`, ""],
  ["inspect_native_instruction", `${CONTEXT}.value`, 1],
  [
    "inspect_native_instruction",
    CONTEXT,
    { register: "ISA_MODE", value: "1", source: "ghidra", extra: true },
    `${CONTEXT}.extra`,
  ],
  ["inspect_native_instruction", "decoder_context", "invalid"],
  [
    "resolve_native_call_targets",
    "targets.0.references.0",
    {
      ...compactReference(),
      mmio: {
        region_kind: "cortex_m_peripheral",
        attribution_basis: "address_map_convention",
        architectural_block: null,
      },
    },
    "targets.0.references.0.mmio",
  ],
];

it.each(
  REFUSALS.map(([operation, path, value, fact = path]) => ({
    operation,
    path,
    value,
    fact,
  })),
)(
  "refuses $operation with $path set to $value",
  ({ operation, path, value, fact }) => {
    expect(
      refusedAt(operation, edited(FULL_VALUES[operation]!(), path, value))[0],
    ).toBe(fact);
  },
);

it("refuses a noncanonical caller address", () => {
  expect(refusedAt("procedure_callers", ["401000"])).toEqual(["0"]);
});

it("refuses fields a dossier or a referenced identity does not define", () => {
  const dossier = FULL_VALUES.analyze_function!();
  const references = FULL_VALUES.procedure_references!();
  const scan = { scanned: 1, truncated: false };
  expect(
    refusedAt("analyze_function", { ...dossier, instruction_scan: scan }),
  ).toEqual(["instruction_scan"]);
  expect(
    refusedAt(
      "procedure_references",
      edited(references, "references.0.source_procedure", {
        ...ghidraFunctionIdentity(),
        unexpected: true,
      }),
    ),
  ).toEqual(["references.0.source_procedure.unexpected"]);
});

it.each<[string, JsonValue | undefined]>([
  ["omitted", undefined],
  ["empty", []],
  ["uninitialized", [{ register: "TMode", value: null, source: "ghidra" }]],
])("keeps %s decoder context as Ghidra reported it", (_state, context) => {
  const instruction = edited(
    FULL_VALUES.inspect_native_instruction!(),
    "decoder_context",
    context,
  );
  expect(
    parseFunctionValueFixture("inspect_native_instruction", instruction),
  ).toEqual({ ok: true, value: instruction });
});

it.each<[GhidraFunctionOperation, string]>([
  ["analyze_function", "native_value_flow.operations.0.inputs.0.location"],
  ["analyze_function", "native_value_flow.operations.0.output.location"],
  ["procedure_references", "procedure.symbol"],
  ["procedure_references", "references.0.source_procedure.symbol"],
  ["procedure_references", "references.0.target_procedure.symbol"],
])("admits a %s reply whose %s is unknown", (operation, path) => {
  const value = edited(FULL_VALUES[operation]!(), path, null);
  expect(parseFunctionValueFixture(operation, value)).toEqual({
    ok: true,
    value,
  });
});

it("requires a local function to contain its entry but not an external one", () => {
  const empty = {
    ...procedureInfo(),
    length: 0,
    body: {
      available: true,
      provenance: "ghidra-function-body-address-set",
      ranges: [],
      total_bytes: 0,
      span_bytes: 0,
      non_contiguous: false,
      contains_entry: false,
    },
  };
  expect(refusedAt("procedure_info", empty)).toEqual([
    "#body-matches-entry-and-length",
  ]);
  expect(
    parseFunctionValueFixture(
      "procedure_info",
      edited(empty, "classification.external", true),
    ).ok,
  ).toBe(true);
});

const PARTIAL = { status: "partial", limitations: ["Truncated."] };

it.each<[Record<string, JsonValue>, string]>([
  [{ cache_policy: "snapshot" }, "cache_policy"],
  [{ cache_policy: null }, "cache_policy"],
  ...[
    { limitations: ["Truncated."], fact: "limitations" },
    { limited_directions: ["callers"], fact: "limited_directions" },
    { ...PARTIAL, fact: "limited_directions" },
    {
      ...PARTIAL,
      limitations: [],
      limited_directions: ["callers"],
      fact: "limitations",
    },
    { ...PARTIAL, limited_directions: [], fact: "limited_directions" },
    {
      ...PARTIAL,
      limited_directions: ["callers", "callers"],
      fact: "limited_directions",
    },
    { status: "unknown", reason: "Missing.", fact: "limited_directions" },
    {
      status: "unknown",
      reason: "Missing.",
      limited_directions: ["incoming"],
      fact: "limited_directions",
    },
  ].map(({ fact, ...coverage }): [Record<string, JsonValue>, string] => [
    { relationship_coverage: { status: "complete", ...coverage } },
    `relationship_coverage.${fact}`,
  ]),
])("refuses a dossier envelope with %j", (extra, path) => {
  const envelope = { value: ghidraFunctionDossier(), limitations: [] };
  expect(parseGhidraFunctionResult("analyze_function", envelope).ok).toBe(true);
  expect(
    refusalFacts(
      parseGhidraFunctionResult("analyze_function", { ...envelope, ...extra }),
    ),
  ).toEqual([path]);
});

it.each<[GhidraFunctionOperation, JsonValue]>([
  ["procedure_pseudo_code", { cache_policy: "live" }],
  ["procedure_assembly", { relationship_coverage: { status: "complete" } }],
])("refuses %s metadata another operation owns: %j", (operation, extra) => {
  const envelope = { value: "RET", limitations: [] };
  expect(parseGhidraFunctionResult(operation, envelope).ok).toBe(true);
  expect(
    parseGhidraFunctionResult(operation, { ...envelope, ...(extra as object) }),
  ).toMatchObject({ ok: false, error: { _tag: "AnalysisOutputError" } });
});

it.each([
  [{ direction: "incoming", size: 64 }, undefined],
  [{ direction: "outgoing", size: 64 }, ["size"]],
  [{ size: 64 }, ["size"]],
  [{ direction: "incoming", size: 0 }, ["size"]],
])("admits a selected reference range only when incoming: %j", (input, at) => {
  const parsed = parseGhidraFunctionInput("procedure_references", {
    procedure: "0x2000",
    ...input,
  });
  expect(
    parsed.ok
      ? undefined
      : parsed.error.issues.map(({ path }) => path.join(".")),
  ).toEqual(at);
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
});

describe("Ghidra type reference search values", () => {
  it("sends every bridge key, with omitted options at their defaults", () => {
    const parsed = parseGhidraFunctionInput("find_native_type_references", {
      type: "/rea_caller_defined/session",
      field: "mask",
    });
    expect(parsed).toEqual({
      ok: true,
      value: {
        document: null,
        type: "/rea_caller_defined/session",
        field: "mask",
        procedure: null,
        discover_types: false,
        max_functions: 64,
        max_references: 10000,
        limit: 100,
        cursor: null,
      },
    });
  });

  it("returns the bridge reply unchanged and refuses unaccounted coverage", () => {
    const reply = jsonValueSchema.parse(sessionMaskReferences());
    const parsed = parseGhidraFunctionResult(
      "find_native_type_references",
      reply,
    );
    expect(parsed.ok && parsed.value.value).toEqual(reply);
    const partial = sessionMaskReferences();
    const refused = parseGhidraFunctionResult(
      "find_native_type_references",
      jsonValueSchema.parse({
        ...partial,
        coverage: { ...partial.coverage, functions_failed: 1 },
      }),
    );
    expect(refused.ok).toBe(false);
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

  it.each(["x86:LE:32:default", "ARM:LE:32:v7", "MIPS:LE:32:default"])(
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
    ] as const) {
      const parsed = parse(withRaw(arch, target) as JsonValue);
      expect(parsed.references[0]).not.toHaveProperty("mmio");
      expect(parsed.incoming_references[0]).not.toHaveProperty("mmio");
    }
    const parsed = parse(
      withRaw("ARM:LE:32:Cortex", "0x40021000") as JsonValue,
    );
    expect(parsed.references[0]?.mmio).toEqual(expected);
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

it("carries opaque type-reference cursors without interpreting their binding", () => {
  const input = {
    type: "/rea_caller_defined/session",
    cursor: TYPE_REFERENCE_CURSOR,
  };
  expect(
    parseGhidraFunctionInput("find_native_type_references", input),
  ).toMatchObject({
    ok: true,
    value: { cursor: TYPE_REFERENCE_CURSOR },
  });
  expect(
    parseGhidraFunctionInput("find_native_type_references", {
      ...input,
      cursor: "1",
    }).ok,
  ).toBe(false);
  const reply = sessionMaskReferences();
  expect(
    parseGhidraFunctionResult(
      "find_native_type_references",
      jsonValueSchema.parse({ ...reply, next_cursor: TYPE_REFERENCE_CURSOR }),
    ).ok,
  ).toBe(true);
});
