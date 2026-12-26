import { expect, it } from "vitest";

import type { AnalysisError } from "../domain/analysisErrorBase.js";
import {
  AnalysisCancelledError,
  AnalysisCapabilityUnavailableError,
} from "../domain/analysisErrorCore.js";
import type { JsonValue } from "../domain/jsonValue.js";
import { literalFeatureTraceSchema } from "../domain/native/literalFeatureTrace.js";
import { err, ok } from "../domain/result.js";
import {
  createAnalysisExecution,
  type AnalysisExecution,
  type AnalysisOperationPort,
} from "../ports/AnalysisProvider.js";
import { traceLiteralFeature } from "./EnhancedLiteralTracing.js";

const provider = { id: "fixture", name: "Fixture", version: "1" };

it("refuses a malformed literal search result at the port with the observed execution", async () => {
  const calls: string[] = [];
  const analysis: AnalysisOperationPort = {
    execute: async (operation) => {
      calls.push(operation);
      return ok(
        createAnalysisExecution(
          operation === "search_strings" ? [{ address: "0x10" }] : [],
          provider,
        ),
      );
    },
  };
  const traced = await traceLiteralFeature(analysis, {
    query: "token",
    case_sensitive: true,
  });
  expect(calls).toEqual(["search_strings"]);
  expect(traced.ok).toBe(false);
  if (traced.ok) return;
  expect(traced.error).toMatchObject({
    _tag: "AnalysisOutputError",
    operation: "search_strings",
    diagnostics: {
      contract_issues: [{ path: [0, "value"], code: "invalid_type" }],
    },
    partialObservation: {
      operation: "search_strings",
      parameters: { pattern: "token", mode: "literal", case_sensitive: true },
    },
  });
});

const STRING = "0x1000";
const RECORD = "0x4008";
const CODE = "0x600";

const word = (value: number, bytes: 4 | 8): string => {
  const buffer = Buffer.alloc(bytes);
  buffer.writeUInt32LE(value);
  return buffer.toString("hex");
};

const cfStringRecord = (
  bytes: 4 | 8,
  { flags = 0x7c8, length = 5 } = {},
): string =>
  [0, flags, Number(STRING), length]
    .map((value) => word(value, bytes))
    .join("");

const runMarkerTrace = async (
  options: {
    readonly format?: "mach-o" | "elf";
    readonly architecture?: "arm64" | "arm";
    readonly field?: string;
    readonly record?: string | AnalysisError;
    readonly recordAddress?: string;
    readonly abortOnRead?: AbortController;
  } = {},
) => {
  const {
    format = "mach-o",
    architecture = "arm64",
    field = "0x4018",
    record = cfStringRecord(8),
    recordAddress = RECORD,
    abortOnRead,
  } = options;
  const reads: unknown[] = [];
  const analysis: AnalysisOperationPort = {
    execute: async (operation, parameters) => {
      const { address } = parameters;
      const answer = (result: JsonValue) =>
        ok({
          ...createAnalysisExecution(result, provider),
          subject: { format, architecture },
        } as unknown as AnalysisExecution);
      switch (operation) {
        case "search_strings":
          return answer([{ address: STRING, value: "hello" }]);
        case "xrefs":
          return answer(
            address === STRING
              ? [field]
              : address === recordAddress
                ? [CODE]
                : [],
          );
        case "resolve_containing_procedure":
          return answer(
            address === CODE
              ? {
                  query_address: CODE,
                  found: true,
                  procedure: {
                    address: "0x5f0",
                    name: "user",
                    classification: null,
                    body: { available: false, reason: "unknown" },
                  },
                }
              : {
                  query_address: String(address),
                  found: false,
                  procedure: null,
                  reason: "not_in_procedure",
                },
          );
        case "read_bytes": {
          reads.push(parameters);
          abortOnRead?.abort();
          if (typeof record !== "string") return err(record);
          const requested = Number(parameters.length);
          return answer({
            address: String(address),
            requested_bytes: requested,
            returned_bytes: record.length / 2,
            bytes_hex: record,
            complete: record.length / 2 === requested,
          });
        }
        default:
          return answer([]);
      }
    },
  };
  const traced = await traceLiteralFeature(
    analysis,
    { query: "hello", case_sensitive: true },
    abortOnRead?.signal,
  );
  return { reads, traced };
};

const traceMarker = async (options?: Parameters<typeof runMarkerTrace>[0]) => {
  const { reads, traced } = await runMarkerTrace(options);
  if (!traced.ok) throw traced.error;
  return {
    reads,
    trace: literalFeatureTraceSchema.parse(traced.value),
  };
};

it.each([
  { architecture: "arm64", bytes: 8, field: "0x4018", flags: 0x7c8 },
  { architecture: "arm64", bytes: 8, field: "0x4018", flags: 0x7d0 },
  { architecture: "arm", bytes: 4, field: "0x4010", flags: 0x7c8 },
] as const)(
  "lists code that uses a string through its $architecture CFString record with flags $flags",
  async ({ architecture, bytes, field, flags }) => {
    const { reads, trace } = await traceMarker({
      architecture,
      field,
      record: cfStringRecord(bytes, { flags }),
    });
    expect(reads).toEqual([{ address: RECORD, length: bytes * 4 }]);
    expect(trace.references).toMatchObject([
      { target_address: STRING, source_address: field },
      {
        target_address: STRING,
        source_address: CODE,
        containing_procedure: { found: true, procedure: { name: "user" } },
        via: { kind: "cfstring", record_address: RECORD },
      },
    ]);
    expect(trace.references[0]).not.toHaveProperty("via");
    expect(trace.residual_unknowns).toEqual([]);
  },
);

it.each([
  { name: "other flags", record: cfStringRecord(8, { flags: 0x7c9 }) },
  { name: "a shorter length", record: cfStringRecord(8, { length: 4 }) },
])("does not follow data with $name", async ({ record }) => {
  const { trace } = await traceMarker({ record });
  expect(trace.references).toHaveLength(1);
  expect(trace.residual_unknowns).toEqual([]);
});

it("says when a possible record could not be read in full", async () => {
  const { trace } = await traceMarker({
    record: cfStringRecord(8).slice(0, 48),
  });
  expect(trace.references).toHaveLength(1);
  expect(trace.residual_unknowns).toEqual([
    "Code that uses matched text through Objective-C string literals is not listed, because the literals could not be read: data next to a reference to the text is not fully readable",
  ]);
});

it("follows a record inside a named address space", async () => {
  const recordAddress = `overlay:${RECORD}`;
  const { reads, trace } = await traceMarker({
    field: "overlay:0x4018",
    recordAddress,
  });
  expect(reads).toEqual([{ address: recordAddress, length: 32 }]);
  expect(trace.references).toMatchObject([
    { source_address: "overlay:0x4018" },
    { source_address: CODE, via: { record_address: recordAddress } },
  ]);
});

it("stops when the provider cancels the record read", async () => {
  const cancelled = new AnalysisCancelledError("read_bytes");
  const { traced } = await runMarkerTrace({ record: cancelled });
  expect(traced).toEqual(err(cancelled));
});

it.each([
  { caller: "cancels", abortOnRead: new AbortController() },
  { caller: "does not cancel", abortOnRead: undefined },
])(
  "keeps unfinished cleanup when the caller $caller",
  async ({ abortOnRead }) => {
    const { traced } = await runMarkerTrace({
      record: new AnalysisCapabilityUnavailableError(
        "fixture",
        "read_bytes",
        "unavailable",
        { cleanup: { reason: "release failed", resources: ["fixture"] } },
      ),
      ...(abortOnRead === undefined ? {} : { abortOnRead }),
    });
    if (traced.ok) throw new Error("Unfinished cleanup must stop the trace");
    expect(traced.error.cleanupIncomplete).toBe(true);
    expect(
      traced.error.secondaryFailures.some(
        (failure) => failure instanceof AnalysisCancelledError,
      ),
    ).toBe(abortOnRead !== undefined);
  },
);

it("does not read data in other formats", async () => {
  const { reads, trace } = await traceMarker({ format: "elf" });
  expect(reads).toEqual([]);
  expect(trace.references).toHaveLength(1);
});

it("keeps the trace and says why literals were not followed", async () => {
  const { trace } = await traceMarker({
    record: new AnalysisCapabilityUnavailableError(
      "fixture",
      "read_bytes",
      "operation is not declared by this provider",
    ),
  });
  expect(trace.references).toHaveLength(1);
  expect(trace.residual_unknowns).toEqual([
    "Code that uses matched text through Objective-C string literals is not listed, because the literals could not be read: operation is not declared by this provider",
  ]);
});

const INTERIOR = "0x2000";

const interiorTrace = async (options: {
  readonly value: string;
  readonly encoding?: string;
  readonly query?: string;
  readonly caseSensitive?: boolean;
  readonly targets?: readonly number[];
  readonly refusal?: AnalysisError;
  readonly storedBytes?: Buffer;
  readonly otherEncoding?: string;
}) => {
  const { value, encoding = "US-ASCII", refusal, storedBytes } = options;
  const requested: unknown[] = [];
  const identity = {
    address: INTERIOR,
    name: "text",
    symbol: null,
    classification: null,
    body: { available: false, reason: "not a function" },
  };
  const analysis: AnalysisOperationPort = {
    execute: async (operation, parameters) => {
      const answer = (result: JsonValue) =>
        ok(createAnalysisExecution(result, provider));
      if (operation === "search_strings")
        return answer(
          [INTERIOR, "0x3000"].map((address) => ({
            address,
            value,
            string: {
              encoding:
                address === INTERIOR
                  ? encoding
                  : (options.otherEncoding ?? encoding),
              termination: "present_or_not_required",
              byte_length: storedBytes?.length ?? 200,
            },
          })),
        );
      if (operation === "resolve_containing_procedure")
        return answer({
          query_address: String(parameters.address),
          found: false,
          procedure: null,
          reason: "not_in_procedure",
        });
      if (operation === "read_bytes" && storedBytes !== undefined) {
        expect(parameters.length).toBe(storedBytes.length);
        return answer({
          address: String(parameters.address),
          requested_bytes: storedBytes.length,
          returned_bytes: storedBytes.length,
          bytes_hex: storedBytes.toString("hex"),
          complete: true,
        });
      }
      if (operation !== "procedure_references") return answer([]);
      requested.push(parameters);
      if (refusal !== undefined) return err(refusal);
      const selected = parameters.procedure === INTERIOR;
      return answer({
        procedure: identity,
        direction: "incoming",
        reference_kinds_available: false,
        unresolved_calls: [],
        references: (selected ? (options.targets ?? []) : [])
          .filter((offset) => offset < Number(parameters.size))
          .map((offset) => ({
            source_address: `0x${(0x600 + offset).toString(16)}`,
            target_address: `0x${(Number(INTERIOR) + offset).toString(16)}`,
            source_procedure: null,
            target_procedure: null,
            kind: { available: false, reason: "not reported" },
          })),
      });
    },
  };
  const traced = await traceLiteralFeature(analysis, {
    query: options.query ?? "refused",
    case_sensitive: options.caseSensitive ?? true,
  });
  if (!traced.ok) return { requested, error: traced.error };
  const trace = literalFeatureTraceSchema.parse(traced.value);
  return {
    requested,
    offsets: trace.references.map(({ target_address, via }) => {
      expect(target_address).toBe(INTERIOR);
      return via?.kind === "string_interior" ? via.byte_offset : null;
    }),
    residual: trace.residual_unknowns,
  };
};

it.each([
  { name: "ASCII", value: "was refused", targets: [0, 4, 5], offsets: [4] },
  {
    name: "a different letter case",
    value: "was REFUSED",
    caseSensitive: false,
    targets: [4, 5],
    offsets: [4],
  },
  {
    name: "UTF-8 text",
    encoding: "UTF-8",
    value: "é refused",
    targets: [1, 2, 3, 4],
    offsets: [2, 3],
  },
  {
    name: "UTF-16 text",
    encoding: "UTF-16LE",
    value: "was refused",
    targets: [7, 8, 10],
    offsets: [8],
  },
  {
    name: "UTF-16 text with a surrogate pair",
    encoding: "UTF-16LE",
    value: "🙂 refused",
    targets: [2, 4, 6, 8],
    offsets: [4, 6],
  },
  {
    name: "UTF-32 text",
    encoding: "UTF-32LE",
    value: "was refused",
    targets: [15, 16, 20],
    offsets: [16],
  },
  {
    name: "Windows-1251 text with an observed terminator",
    encoding: "windows-1251",
    value: "он refused",
    storedBytes: Buffer.concat([
      Buffer.from([0xee, 0xed]),
      Buffer.from(" refused\0", "ascii"),
    ]),
    targets: [3, 4, 10],
    offsets: [3],
  },
  {
    name: "Shift_JIS text with a multibyte character",
    encoding: "Shift_JIS",
    value: "　 refused",
    storedBytes: Buffer.concat([
      Buffer.from([0x81, 0x40]),
      Buffer.from(" refused\0", "ascii"),
    ]),
    targets: [1, 2, 3, 4],
    offsets: [2, 3],
  },
])(
  "lists code that uses the end of a matched string in $name",
  async ({ offsets, ...options }) => {
    const traced = await interiorTrace(options);
    expect(traced).toMatchObject({ offsets, residual: [] });
    expect(traced.requested).toHaveLength(2);
  },
);

it("excludes the terminator from the bytes it asks about", async () => {
  const { requested } = await interiorTrace({ value: "refused" });
  expect(requested[0]).toEqual({
    procedure: INTERIOR,
    direction: "incoming",
    size: 7,
  });
});

it("keeps tracing other strings when recorded bytes disagree with a match", async () => {
  const traced = await interiorTrace({
    value: "was refused",
    encoding: "windows-1251",
    otherEncoding: "US-ASCII",
    storedBytes: Buffer.from("now refused\0", "ascii"),
  });
  expect(traced.residual).toEqual([
    "Some references into the middle of matched text could not be inspected: matched string bytes disagree with the decoded text",
  ]);
  expect(traced.requested).toEqual([
    { procedure: "0x3000", direction: "incoming", size: 11 },
  ]);
});

it("says once that a provider cannot look inside matched text", async () => {
  const traced = await interiorTrace({
    value: "was refused",
    refusal: new AnalysisCapabilityUnavailableError(
      "fixture",
      "procedure_references",
      "no byte ranges",
    ),
  });
  expect(traced).toMatchObject({
    offsets: [],
    residual: [
      "Code that points into the middle of matched text is not listed: no byte ranges",
    ],
  });
  expect(traced.requested).toHaveLength(1);
});

it("does not hide a failed lookup inside matched text", async () => {
  const cancelled = new AnalysisCancelledError("procedure_references");
  const traced = await interiorTrace({
    value: "was refused",
    refusal: cancelled,
  });
  expect(traced.error).toBe(cancelled);
});
