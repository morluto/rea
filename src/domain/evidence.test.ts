import { displayedEvidenceSubject } from "../../tests/fixtures/evidenceSubject.js";
import { rawLoadAtEntry } from "./rawBinary.fixture.js";
import { unknownTarget } from "./targetIdentity.js";
import { fc, it } from "@fast-check/vitest";
import { describe, expect } from "vitest";

import { createAnalysisProfile } from "./analysisProfile.js";
import {
  RAW_ONLY_ARCHITECTURES,
  type BinaryTarget,
} from "./binaryTargetTypes.js";
import {
  createEvidence,
  createImmutableEvidenceSteps,
  evidenceEnvelopeForAdmission,
  evidenceSchema,
  parseEvidence,
  immutableEvidence,
  withEvidenceCallerInputPath,
  rebindEvidenceToTargetPath,
  withEvidenceProviderSelection,
  evidenceFileTarget,
  evidenceSubjectDisplay,
  evidenceSubject,
} from "./evidence.js";
import {
  MAX_JSON_DEPTH,
  jsonValueSchema,
  type JsonValue,
} from "./jsonValue.js";
import { AnalysisResourceConstraintError } from "./analysisErrorCore.js";
import { projectAnalysisError } from "./analysisErrorProjection.js";
import { createEvidenceBundle, parseEvidenceBundle } from "./evidenceBundle.js";
import { freezeJsonSnapshot } from "./immutableJson.js";
import { relationshipCoverageSchema } from "./relationshipCoverage.js";

const TARGET: BinaryTarget = {
  path: "/tmp/fixture",
  sha256: "a".repeat(64),
  kind: "executable",
  format: "mach-o",
  architecture: "arm64",
  availableArchitectures: ["arm64"],
};
const PROVIDER = { id: "fixture", name: "Fixture provider", version: "1" };
const PROFILE = createAnalysisProfile(PROVIDER, { loader: "default" });
/** Matches a ZodError whose only issue has this path and code. */
const issueAt = (path: readonly (string | number)[], code: string) =>
  expect.objectContaining({
    issues: [expect.objectContaining({ path, code })],
  });
/** Matches a root union refusal with one branch failing only at this path and code. */
const unionBranchAt = (path: readonly (string | number)[], code: string) =>
  expect.objectContaining({
    issues: [
      expect.objectContaining({
        path: [],
        code: "invalid_union",
        errors: expect.arrayContaining([
          [expect.objectContaining({ path, code })],
        ]),
      }),
    ],
  });

describe("subject target identity", () => {
  const raw = (entryPoint: string): BinaryTarget => ({
    path: "/tmp/firmware.bin",
    sha256: "b".repeat(64),
    kind: "executable",
    format: "raw-binary",
    architecture: "arm",
    availableArchitectures: ["arm"],
    rawLoad: rawLoadAtEntry(entryPoint),
  });
  const observe = (target: BinaryTarget) =>
    createEvidence(target, PROVIDER, {
      operation: "inspect",
      parameters: {},
      result: null,
    });

  it("commits to the selection, so entry points of the same bytes are different subjects", () => {
    const first = observe(raw("0x0"));
    const second = observe(raw("0x100"));
    expect(evidenceFileTarget(first)).toEqual({
      kind: "file",
      sha256: "b".repeat(64),
      format: "raw-binary",
      architecture: "arm",
      selection: { kind: "entry-point", entry_point: "0x0" },
    });
    expect(first.evidence_format).toBe(2);
    expect(first.evidence_id).not.toBe(second.evidence_id);
  });

  it("keeps the ID when only the display path changes", () => {
    const original = observe(raw("0x0"));
    const rebound = rebindEvidenceToTargetPath(original, {
      ...raw("0x0"),
      path: "/elsewhere/firmware.bin",
    });
    expect(evidenceSubjectDisplay(rebound)).toEqual({
      name: "firmware.bin",
      local_path: "/elsewhere/firmware.bin",
    });
    expect(rebound.evidence_id).toBe(original.evidence_id);
    for (const different of [
      raw("0x100"),
      { ...raw("0x0"), sha256: "f".repeat(64) },
    ])
      expect(
        rebindEvidenceToTargetPath(original, {
          ...different,
          path: "/elsewhere/firmware.bin",
        }),
      ).toBe(original);
  });

  it("names the subject only by its identity and display facts", () => {
    const record = observe(raw("0x0"));
    expect(Object.keys(record.subject ?? {}).sort()).toEqual([
      "identity",
      "local_path",
      "name",
    ]);
    const serialized = JSON.parse(JSON.stringify(record));
    // A record that still declares the removed duplicate members is refused.
    expect(() =>
      parseEvidence({
        ...serialized,
        subject: {
          ...serialized.subject,
          digest: { sha256: "b".repeat(64) },
          format: "raw-binary",
          architecture: "arm",
        },
      }),
    ).toThrow(/digest|format|architecture/u);
  });

  it("refuses a subject identity that its format does not admit", () => {
    const record = JSON.parse(JSON.stringify(observe(raw("0x0"))));
    const forged = (identity: Record<string, unknown>) => ({
      ...record,
      subject: {
        ...record.subject,
        identity: { ...record.subject.identity, ...identity },
      },
    });
    // The schema has no ID check, so only the format-owned declaration can refuse it.
    expect(
      evidenceSchema.safeParse(
        forged({
          format: "gamecube-dol",
          architecture: "arm",
          selection: null,
        }),
      ).success,
    ).toBe(false);
    expect(
      evidenceSchema.safeParse(
        forged({
          format: "gamecube-dol",
          architecture: "powerpc",
          selection: { kind: "entry-point", entry_point: "0x80003100" },
        }),
      ).success,
    ).toBe(true);
    expect(() =>
      parseEvidence(
        forged({
          selection: {
            kind: "esp-flash",
            flash_offset: 0,
            partition_table_offset: null,
          },
        }),
      ),
    ).toThrow(/esp-flash selection does not apply to format raw-binary/u);
    expect(() =>
      parseEvidence(
        forged({
          selection: { kind: "entry-point", entry_point: "not-an-address" },
        }),
      ),
    ).toThrow(/hexadecimal address/u);
  });
});

it.each(RAW_ONLY_ARCHITECTURES)(
  "rejects a detected Evidence subject with the raw-only %s architecture",
  (architecture) => {
    const selected = {
      path: TARGET.path,
      sha256: TARGET.sha256,
      format: "raw-binary" as const,
      architecture,
    };
    expect(
      createEvidence(selected, PROVIDER, {
        operation: "inspect",
        parameters: {},
        result: null,
      }).subject,
    ).toMatchObject({ identity: { format: "raw-binary", architecture } });
    const malformed = {
      ...selected,
      format: "pe" as const,
    };
    expect(() =>
      createEvidence(malformed, PROVIDER, {
        operation: "inspect",
        parameters: {},
        result: null,
      }),
    ).toThrow(unionBranchAt(["identity", "architecture"], "invalid_value"));
  },
);

it("keeps 6502 confined to explicit raw Evidence subjects alongside iNES", () => {
  const selected = {
    path: TARGET.path,
    sha256: TARGET.sha256,
    format: "raw-binary" as const,
    architecture: "6502" as const,
  };
  expect(
    createEvidence(selected, PROVIDER, {
      operation: "inspect",
      parameters: {},
      result: null,
    }).subject,
  ).toMatchObject({ identity: { format: "raw-binary", architecture: "6502" } });
  expect(
    createEvidence(
      {
        path: selected.path,
        sha256: selected.sha256,
        format: "ines",
      },
      PROVIDER,
      { operation: "inspect", parameters: {}, result: null },
    ).subject,
  ).toMatchObject({ identity: { format: "ines", architecture: null } });
  for (const format of ["pe", "ines"] as const) {
    expect(() =>
      createEvidence({ ...selected, format }, PROVIDER, {
        operation: "inspect",
        parameters: {},
        result: null,
      }),
    ).toThrow(unionBranchAt(["identity", "architecture"], "invalid_value"));
  }
});

it("preserves omitted relationship diagnostics and authenticates reported diagnostics", () => {
  const observation = {
    operation: "procedure_callees",
    parameters: { procedure: "0x1000" },
    result: ["0x2000"],
  };
  const historical = createEvidence(TARGET, PROVIDER, {
    ...observation,
    relationshipCoverage: { status: "complete" },
  });
  expect(historical.relationship_coverage).toEqual({ status: "complete" });
  expect(parseEvidence(JSON.parse(JSON.stringify(historical)))).toEqual(
    historical,
  );
  const diagnosed = createEvidence(TARGET, PROVIDER, {
    ...observation,
    relationshipCoverage: {
      status: "complete",
      diagnostics: ["Only resolved direct call references are observed."],
    },
  });
  expect(parseEvidence(JSON.parse(JSON.stringify(diagnosed)))).toEqual(
    diagnosed,
  );
  expect(diagnosed.evidence_id).not.toBe(historical.evidence_id);
  expect(() =>
    parseEvidence({
      ...historical,
      relationship_coverage: diagnosed.relationship_coverage,
    }),
  ).toThrow("semantic identifier");
});

it("requires explicit coverage in serialized Evidence while producers encode omission as unknown", () => {
  const evidence = createEvidence(TARGET, PROVIDER, {
    operation: "procedure_callees",
    parameters: { procedure: "0x1000" },
    result: ["0x2000"],
  });

  expect(evidence.relationship_coverage).toBeNull();
  expect(parseEvidence(JSON.parse(JSON.stringify(evidence)))).toEqual(evidence);
  const oldEnvelope = { ...evidence } as Record<string, unknown>;
  delete oldEnvelope.relationship_coverage;
  expect(evidenceSchema.safeParse(oldEnvelope).success).toBe(false);
  expect(() => parseEvidence(oldEnvelope)).toThrow(
    issueAt(["relationship_coverage"], "invalid_type"),
  );
});

it("preserves saved format-2 Evidence and bundles whose unknown/partial coverage omits limited_directions", () => {
  const unknownCoverage = {
    status: "unknown" as const,
    reason:
      "Upstream callees omitted an explicit truncation marker; additional callees remain unknown.",
  };
  const partialCoverage = {
    status: "partial" as const,
    limitations: ["Upstream callees capped results at 500."],
  };
  expect(relationshipCoverageSchema.safeParse(unknownCoverage).success).toBe(
    false,
  );
  expect(relationshipCoverageSchema.safeParse(partialCoverage).success).toBe(
    false,
  );

  const unknownRecord = createEvidence(TARGET, PROVIDER, {
    operation: "procedure_callees",
    parameters: { procedure: "0x1000" },
    result: ["0x2000"],
    relationshipCoverage: unknownCoverage,
  });
  const partialRecord = createEvidence(TARGET, PROVIDER, {
    operation: "procedure_callees",
    parameters: { procedure: "0x1010" },
    result: ["0x2010"],
    relationshipCoverage: partialCoverage,
  });

  const reloadedUnknown = parseEvidence(
    JSON.parse(JSON.stringify(unknownRecord)),
  );
  expect(reloadedUnknown).toEqual(unknownRecord);
  expect(reloadedUnknown.evidence_id).toBe(unknownRecord.evidence_id);

  const bundle = createEvidenceBundle([unknownRecord, partialRecord]);
  const reloadedBundle = parseEvidenceBundle(
    JSON.parse(JSON.stringify(bundle)),
  );
  expect(reloadedBundle).toEqual(bundle);
  expect(reloadedBundle.records.map((record) => record.evidence_id)).toEqual([
    unknownRecord.evidence_id,
    partialRecord.evidence_id,
  ]);
});

it("projects known provider fields and preserves open JSON payloads", () => {
  const liveProvider = { ...PROVIDER, transient_status: "starting" };
  const evidence = createEvidence(TARGET, liveProvider, {
    operation: "inspect",
    parameters: { caller_metadata: { note: "kept" } },
    result: { producer_extension: { value: "kept" } },
    analysisProfile: PROFILE,
    environment: {
      id: "fixture",
      platform: "linux",
      architecture: "x86_64",
      isolation: "process",
    },
    locations: [{ kind: "address", address: "0x1000" }],
  });

  expect(evidence.provider).toEqual(PROVIDER);
  expect(evidence.parameters).toEqual({ caller_metadata: { note: "kept" } });
  expect(evidence.normalized_result).toEqual({
    producer_extension: { value: "kept" },
  });
  expect(parseEvidence(evidence)).toEqual(evidence);
});

it("admits typed semantic payloads with omitted optional facts without changing inputs or identity", () => {
  interface Selection {
    readonly procedure: string;
    readonly address?: string;
  }
  interface SymbolRow {
    readonly name: string;
    readonly size?: number;
  }
  interface NativeRecord {
    readonly producer: string;
    readonly diagnostic?: string;
  }
  const parameters: Selection = { procedure: "main" };
  const row: SymbolRow = { name: "main" };
  const result = { symbols: [row] };
  const rawResult: NativeRecord = { producer: "authored fixture" };
  const evidence = createEvidence(TARGET, PROVIDER, {
    operation: "inspect",
    parameters,
    result,
    rawResult,
  });
  const equivalent = createEvidence(TARGET, PROVIDER, {
    operation: "inspect",
    parameters: { procedure: "main" },
    result: { symbols: [{ name: "main" }] },
    rawResult: { producer: "authored fixture" },
  });

  expect(evidence).toEqual(equivalent);
  expect(evidence.evidence_id).toBe(equivalent.evidence_id);
  expect(parameters).toEqual({ procedure: "main" });
  expect(result).toEqual({ symbols: [{ name: "main" }] });
  expect(result.symbols[0]).toBe(row);
  expect(rawResult).toEqual({ producer: "authored fixture" });
  expect(Object.hasOwn(parameters, "address")).toBe(false);
  expect(Object.hasOwn(row, "size")).toBe(false);
  expect(Object.hasOwn(rawResult, "diagnostic")).toBe(false);
  expect(Object.isFrozen(parameters)).toBe(false);
  expect(Object.isFrozen(result)).toBe(false);
  expect(Object.isFrozen(row)).toBe(false);
  expect(Object.isFrozen(rawResult)).toBe(false);
});

it("keeps an omitted, undefined, or null raw payload equivalent", () => {
  const observation = { operation: "inspect", parameters: {}, result: true };
  const omitted = createEvidence(TARGET, PROVIDER, observation);
  const explicitUndefined = createEvidence(TARGET, PROVIDER, {
    ...observation,
    rawResult: undefined,
  });
  const explicitNull = createEvidence(TARGET, PROVIDER, {
    ...observation,
    rawResult: null,
  });

  expect(omitted.raw_result).toBeNull();
  expect(explicitUndefined).toEqual(omitted);
  expect(explicitNull).toEqual(omitted);
});

it.each([
  { field: "parameters", prefix: "parameters" },
  { field: "result", prefix: "normalized_result" },
  { field: "rawResult", prefix: "raw_result" },
])(
  "rejects explicit nested undefined in $field at its Evidence prefix",
  ({ field, prefix }) => {
    const invalid = { nested: { value: undefined } };
    let failure: unknown;
    for (const options of [undefined, { logicalRoot: { root: "/tmp" } }]) {
      try {
        createEvidence(
          TARGET,
          PROVIDER,
          {
            operation: "inspect",
            parameters: {},
            result: true,
            [field]: invalid,
          },
          options,
        );
      } catch (cause: unknown) {
        failure = cause;
      }

      expect(failure).toMatchObject({
        name: "ZodError",
        issues: [
          {
            path: [prefix],
            message: expect.stringContaining("JSON"),
          },
        ],
      });
      failure = undefined;
    }
    expect(Object.hasOwn(invalid.nested, "value")).toBe(true);
    expect(invalid.nested.value).toBeUndefined();
  },
);

it.each([
  { field: "parameters", value: null, prefix: "parameters" },
  { field: "result", value: undefined, prefix: "normalized_result" },
])(
  "preserves the Evidence field for invalid $field with logical mapping",
  ({ field, value, prefix }) => {
    let failure: unknown;
    try {
      createEvidence(
        TARGET,
        PROVIDER,
        {
          operation: "inspect",
          parameters: {},
          result: true,
          [field]: value,
        },
        { logicalRoot: { root: "/tmp" } },
      );
    } catch (cause: unknown) {
      failure = cause;
    }
    expect(failure).toMatchObject({
      name: "ZodError",
      issues: [{ path: [prefix] }],
    });
  },
);

it("preserves identity and bytes when reusing an owned immutable result", () => {
  const value = { nested: { values: ["observed", 1] } };
  const mutable = createEvidence(TARGET, PROVIDER, {
    operation: "inspect",
    parameters: {},
    result: value,
  });
  const frozen = createEvidence(TARGET, PROVIDER, {
    operation: "inspect",
    parameters: {},
    result: freezeJsonSnapshot(value),
  });
  expect(JSON.stringify(frozen)).toBe(JSON.stringify(mutable));
  expect(frozen.normalized_result).toBe(value);
  expect(Object.isFrozen(frozen)).toBe(true);
  expect(parseEvidence(frozen)).toEqual(mutable);
  const wire: unknown = JSON.parse(JSON.stringify(frozen));
  expect(parseEvidence(wire)).toEqual(mutable);
  expect(() =>
    parseEvidence({ ...frozen, normalized_result: { changed: true } }),
  ).toThrow("semantic identifier");
});

it("retains verbatim caller input without changing semantic identity or copying results", () => {
  const original = createEvidence(TARGET, PROVIDER, {
    operation: "inspect",
    parameters: { address: "0x1000" },
    result: { nested: ["observed"] },
    rawResult: { source: "provider" },
  });
  const first = withEvidenceCallerInputPath(original, "./alias/../selected");
  const second = withEvidenceCallerInputPath(first, "/another/alias");

  expect(first.caller_input_path).toBe("./alias/../selected");
  expect(second.caller_input_path).toBe("/another/alias");
  expect(original.caller_input_path).toBeUndefined();
  expect(second.evidence_id).toBe(original.evidence_id);
  expect(second.parameters).toEqual({ address: "0x1000" });
  expect(second.subject?.local_path).toBe(TARGET.path);
  expect(second.normalized_result).toBe(first.normalized_result);
  expect(second.raw_result).toBe(first.raw_result);
  expect(Object.isFrozen(second)).toBe(true);
  expect(withEvidenceCallerInputPath(second, "/another/alias")).toBe(second);
  expect(parseEvidence(JSON.parse(JSON.stringify(second)))).toEqual(second);
  expect(parseEvidence(JSON.parse(JSON.stringify(original)))).toEqual(original);
  expect(
    evidenceSchema.safeParse({ ...original, caller_input_path: undefined })
      .success,
  ).toBe(false);
  expect(() => withEvidenceCallerInputPath(second, "invalid\0path")).toThrow(
    issueAt([], "invalid_format"),
  );
});

it("retains the recording session's provider selection without changing semantic identity", () => {
  const original = createEvidence(TARGET, PROVIDER, {
    operation: "inspect",
    parameters: { address: "0x1000" },
    result: { nested: ["observed"] },
    rawResult: { source: "provider" },
  });
  const selection = {
    selection_source: "auto-single-candidate" as const,
    candidates: [
      {
        provider: { id: "ghidra", name: "Ghidra", version: "11.2" },
        selected: true,
        availability: "available" as const,
        target_support: "supported" as const,
        rejection_codes: [],
      },
      {
        provider: { id: "ida", name: "IDA", version: null },
        selected: false,
        availability: "unavailable" as const,
        target_support: "unknown" as const,
        rejection_codes: ["ida_missing"],
      },
    ],
  };
  const attributed = withEvidenceProviderSelection(original, selection);

  expect(attributed.provider_selection).toEqual(selection);
  expect(original.provider_selection).toBeUndefined();
  // Selection provenance describes the session, not the observation.
  expect(attributed.evidence_id).toBe(original.evidence_id);
  expect(attributed.normalized_result).toEqual(original.normalized_result);
  expect(attributed.raw_result).toEqual(original.raw_result);
  expect(Object.isFrozen(attributed)).toBe(true);
  expect(withEvidenceProviderSelection(attributed, selection)).toBe(attributed);
  // Older records carry no provenance and still authenticate.
  expect(parseEvidence(JSON.parse(JSON.stringify(original)))).toEqual(original);
  expect(parseEvidence(JSON.parse(JSON.stringify(attributed)))).toEqual(
    attributed,
  );
  expect(withEvidenceProviderSelection(original, undefined)).toEqual(
    immutableEvidence(original),
  );
});

it("refuses provider selection provenance that names no single provider", () => {
  const original = createEvidence(TARGET, PROVIDER, {
    operation: "inspect",
    parameters: {},
    result: {},
    rawResult: null,
  });
  const candidate = (id: string, selected: boolean) => ({
    provider: { id, name: id, version: null },
    selected,
    availability: "available" as const,
    target_support: "supported" as const,
    rejection_codes: [],
  });
  // Without a separate selected-provider id, a reader can only name the
  // recording session's provider when exactly one candidate claims it.
  for (const candidates of [
    [candidate("ghidra", false), candidate("ida", false)],
    [candidate("ghidra", true), candidate("ida", true)],
    [],
  ])
    expect(() =>
      withEvidenceProviderSelection(original, {
        selection_source: "auto-single-candidate",
        candidates,
      }),
    ).toThrow(issueAt(["candidates"], "custom"));
});

it("refuses a selected provider the registry could never have bound", () => {
  const original = createEvidence(TARGET, PROVIDER, {
    operation: "inspect",
    parameters: {},
    result: {},
    rawResult: null,
  });
  const candidate = (status: {
    readonly availability: "available" | "unavailable" | "unknown";
    readonly target_support: "supported" | "unsupported" | "unknown";
  }) => ({
    provider: { id: "ghidra", name: "Ghidra", version: null },
    selected: true,
    ...status,
    rejection_codes: [],
  });
  // Every registry path binds a provider only after both checks succeeded, so
  // an imported bundle naming a selected unavailable or unsupported candidate
  // would re-export a selection that never occurred.
  for (const status of [
    { availability: "unavailable", target_support: "supported" },
    { availability: "unknown", target_support: "supported" },
    { availability: "available", target_support: "unsupported" },
    { availability: "available", target_support: "unknown" },
  ] as const)
    expect(() =>
      withEvidenceProviderSelection(original, {
        selection_source: "request",
        candidates: [candidate(status)],
      }),
    ).toThrow(issueAt(["candidates"], "custom"));
});

it("retains named auxiliary path choices without changing identity, history or shared payloads", () => {
  const original = immutableEvidence(
    createEvidence(TARGET, PROVIDER, {
      operation: "inspect",
      parameters: {},
      result: { rows: ["source facts"] },
    }),
  );
  const paths = {
    operations_path: "./queries 雪.graphql",
    candidate_paths: ["./a", "./a", "./b"],
  };
  const rebound = withEvidenceCallerInputPath(
    original,
    "./schema.graphql",
    paths,
  );
  paths.operations_path = "later unrelated choice";
  paths.candidate_paths.push("./later");
  expect(rebound.caller_input_paths).toEqual({
    operations_path: "./queries 雪.graphql",
    candidate_paths: ["./a", "./a", "./b"],
  });
  expect(Object.isFrozen(rebound.caller_input_paths?.candidate_paths)).toBe(
    true,
  );
  expect(original.caller_input_paths).toBeUndefined();
  expect(rebound.evidence_id).toBe(original.evidence_id);
  expect(rebound.normalized_result).toBe(original.normalized_result);
  expect(Object.isFrozen(rebound.caller_input_paths)).toBe(true);
  expect(parseEvidence(JSON.parse(JSON.stringify(rebound)))).toEqual(rebound);
  expect(
    withEvidenceCallerInputPath(rebound, "./schema.graphql", {
      operations_path: "./queries 雪.graphql",
      candidate_paths: ["./a", "./a", "./b"],
    }),
  ).toBe(rebound);
  expect(
    evidenceSchema.safeParse({ ...original, caller_input_paths: undefined })
      .success,
  ).toBe(false);
  expect(() =>
    withEvidenceCallerInputPath(original, "./schema.graphql", {
      operations_path: "invalid\0path",
    }),
  ).toThrow(issueAt(["operations_path"], "invalid_format"));
});

it.each(["caller selection", "subject display"])(
  "preserves sealed JSON ownership when rebinding %s metadata",
  (metadata) => {
    const original = createEvidence(
      TARGET,
      PROVIDER,
      {
        operation: "inspect",
        parameters: {},
        result: { rows: [{ value: "observed" }] },
        rawResult: { source: ["provider"] },
      },
      { immutable: true },
    );
    const rebound =
      metadata === "caller selection"
        ? withEvidenceCallerInputPath(original, "./selected/../alias")
        : rebindEvidenceToTargetPath(original, {
            ...TARGET,
            path: "/tmp/selected-alias",
          });
    const projected = projectAnalysisError(
      new AnalysisResourceConstraintError(
        "inspect",
        "memory",
        "low heap",
        null,
        {
          partialObservation: rebound,
        },
      ),
    );
    expect(rebound).not.toBe(original);
    expect(rebound.evidence_id).toBe(original.evidence_id);
    expect(rebound.normalized_result).toBe(original.normalized_result);
    expect(rebound.raw_result).toBe(original.raw_result);
    expect(projected.details?.partial_observation).toBe(rebound);
    expect(jsonValueSchema.parse(rebound)).toBe(rebound);
    expect(original.caller_input_path).toBeUndefined();
    expect(original.subject?.local_path).toBe(TARGET.path);
  },
);

it("applies the JSON depth boundary to owned immutable results", () => {
  let result: JsonValue = 1;
  for (let index = 0; index <= MAX_JSON_DEPTH; index += 1)
    result = { nested: result };
  const observe = () =>
    createEvidence(TARGET, PROVIDER, {
      operation: "inspect",
      parameters: {},
      result,
    });
  expect(observe).toThrow("maximum nesting depth");
  freezeJsonSnapshot(result);
  expect(observe).toThrow("maximum nesting depth");
});

it("preserves prototype-named own members when reusing an owned result", () => {
  const result = { ["__proto__"]: { preserved: 7 }, constructor: "ordinary" };
  const observation = { operation: "inspect", parameters: {}, result };
  const ordinary = createEvidence(TARGET, PROVIDER, observation);
  const owned = createEvidence(TARGET, PROVIDER, {
    ...observation,
    result: freezeJsonSnapshot(result),
  });
  expect(owned.normalized_result).toBe(result);
  expect(owned).toEqual(ordinary);
  expect(parseEvidence(JSON.parse(JSON.stringify(owned)))).toEqual(owned);
  expect(Object.getPrototypeOf(owned.normalized_result)).toBe(Object.prototype);
  expect(Reflect.get(Object.prototype, "preserved")).toBeUndefined();
});

it("preserves producer envelope admission and profile validation", () => {
  const unprofiled = createEvidence(TARGET, PROVIDER, {
    operation: "inspect",
    parameters: {},
    result: { observed: [1, 2, 3] },
  });
  const profiled = createEvidence(TARGET, PROVIDER, {
    operation: "inspect",
    parameters: {},
    result: { observed: [1, 2, 3] },
    analysisProfile: PROFILE,
  });
  const { analysis_profile: _missingProfile, ...missingProfile } = unprofiled;
  expect(evidenceSchema.safeParse(missingProfile).success).toBe(false);
  expect(
    evidenceSchema.safeParse({
      ...unprofiled,
      analysis_profile: undefined,
    }).success,
  ).toBe(false);
  const candidates: [candidate: unknown, accepted: boolean][] = [
    [missingProfile, false],
    [unprofiled, true],
    [profiled, true],
    [{ ...unprofiled, analysis_profile: undefined }, false],
    [{ ...unprofiled, analysis_profile: null }, true],
    [
      {
        ...profiled,
        analysis_profile: {
          ...PROFILE,
          provider: { ...PROVIDER, id: "other" },
        },
      },
      false,
    ],
    [{ ...unprofiled, unexpected: true }, false],
  ];
  for (const [candidate, accepted] of candidates) {
    const canonical = evidenceSchema.safeParse(candidate);
    expect(canonical.success).toBe(accepted);
    if (canonical.success)
      expect(parseEvidence(candidate)).toEqual(canonical.data);
    else
      expect(() => parseEvidence(candidate)).toThrow(
        expect.objectContaining({
          issues: expect.arrayContaining(canonical.error.issues),
        }),
      );
  }
});

it("snapshots caller-owned payloads before deriving their identity", () => {
  const result = { nested: { values: ["observed"] } };
  const rawResult = { entries: [{ value: "raw" }] };
  const parameters = { selected: ["target"] };
  const evidence = createEvidence(TARGET, PROVIDER, {
    operation: "inspect",
    parameters,
    result,
    rawResult,
  });
  result.nested.values.push("later");
  const rawEntry = rawResult.entries[0];
  if (rawEntry !== undefined) rawEntry.value = "changed";
  parameters.selected.push("other");
  expect(evidence.normalized_result).toEqual({
    nested: { values: ["observed"] },
  });
  expect(evidence.raw_result).toEqual({ entries: [{ value: "raw" }] });
  expect(evidence.parameters).toEqual({ selected: ["target"] });
  expect(parseEvidence(evidence)).toEqual(evidence);
  expect(() =>
    parseEvidence({ ...evidence, normalized_result: result }),
  ).toThrow(/semantic identifier/u);
});

describe("analysis evidence identity", () => {
  it("preserves prototype-named parameter keys and their semantic identity", () => {
    const evidence = createEvidence(TARGET, PROVIDER, {
      operation: "health",
      parameters: Object.fromEntries([["__proto__", false]]),
      result: true,
    });
    expect(evidence.parameters).toEqual({ ["__proto__"]: false });
    expect(Object.hasOwn(evidence.parameters, "__proto__")).toBe(true);
    expect(parseEvidence(evidence)).toEqual(evidence);
    const stripped = createEvidence(TARGET, PROVIDER, {
      operation: "health",
      parameters: {},
      result: true,
    });
    expect(stripped.evidence_id).not.toBe(evidence.evidence_id);
    expect(() =>
      parseEvidence({
        ...evidence,
        parameters: { ["__proto__"]: true },
      }),
    ).toThrow(/semantic identifier/u);
  });

  it.prop([
    fc.dictionary(
      fc.string({ minLength: 1, maxLength: 12 }),
      fc.oneof(fc.string(), fc.integer(), fc.boolean(), fc.constant(null)),
    ),
  ])("canonicalizes parameter key order", (parameters) => {
    const reversed = Object.fromEntries(Object.entries(parameters).reverse());
    const first = createEvidence(TARGET, PROVIDER, {
      operation: "health",
      parameters,
      result: true,
    });
    const second = createEvidence(TARGET, PROVIDER, {
      operation: "health",
      parameters: reversed,
      result: true,
    });
    expect(second.evidence_id).toBe(first.evidence_id);
  });

  it.prop([fc.string({ minLength: 1 }), fc.string({ minLength: 1 })])(
    "keeps identity path-independent and provider-sensitive",
    (firstPath, secondPath) => {
      const first = createEvidence(
        { ...TARGET, path: `/first/${firstPath}/artifact` },
        PROVIDER,
        { operation: "health", parameters: {}, result: true },
      );
      const moved = createEvidence(
        { ...TARGET, path: `/second/${secondPath}/artifact` },
        PROVIDER,
        { operation: "health", parameters: {}, result: true },
      );
      const changedProvider = createEvidence(
        { ...TARGET, path: `/second/${secondPath}/artifact` },
        { ...PROVIDER, id: `${PROVIDER.id}-other` },
        { operation: "health", parameters: {}, result: true },
      );
      expect(moved.evidence_id).toBe(first.evidence_id);
      expect(changedProvider.evidence_id).not.toBe(first.evidence_id);
    },
  );

  it("creates deterministic provider-neutral Evidence", () => {
    const observation = {
      operation: "procedure_info",
      parameters: { document: null, procedure: "0x1000" },
      result: { name: "main" },
      rawResult: { token: "<redacted:token>" },
    } as const;
    const evidence = createEvidence(TARGET, PROVIDER, observation);
    expect(evidenceSchema.parse(evidence)).toEqual(evidence);
    expect(parseEvidence(evidence)).toEqual(evidence);
    expect(evidence).toMatchObject({
      provider: PROVIDER,
      subject: { identity: { sha256: "a".repeat(64) } },
      confidence: "observed",
      authority: "shipped-artifact",
      raw_result: { token: "<redacted:token>" },
      normalized_result: { name: "main" },
    });
    expect(evidence.evidence_id).toMatch(/^ev_[a-f0-9]{64}$/u);
    expect(createEvidence(TARGET, PROVIDER, observation)).toEqual(evidence);
  });

  it("records absent profiles as null and binds reported profiles into identity", () => {
    const unprofiled = createEvidence(TARGET, PROVIDER, {
      operation: "procedure_info",
      parameters: { procedure: "main" },
      result: { name: "main" },
    });
    expect(unprofiled.analysis_profile).toBeNull();
    expect(parseEvidence(unprofiled)).toEqual(unprofiled);

    const profiled = createEvidence(TARGET, PROVIDER, {
      operation: "procedure_info",
      parameters: { procedure: "main" },
      result: { name: "main" },
      analysisProfile: PROFILE,
    });
    expect(profiled).toMatchObject({ analysis_profile: PROFILE });
    expect(profiled.evidence_id).not.toBe(unprofiled.evidence_id);
    expect(() =>
      createEvidence(
        TARGET,
        { ...PROVIDER, id: "other" },
        {
          operation: "procedure_info",
          parameters: {},
          result: null,
          analysisProfile: PROFILE,
        },
      ),
    ).toThrow(/profile provider/u);
  });

  it("excludes local paths but includes redacted raw results in identity", () => {
    const observation = {
      operation: "health",
      parameters: {},
      result: true,
      rawResult: { pid: 100 },
    } as const;
    const first = createEvidence(TARGET, PROVIDER, observation);
    const moved = createEvidence(
      { ...TARGET, path: "/other/renamed-fixture" },
      PROVIDER,
      observation,
    );
    expect(moved.evidence_id).toBe(first.evidence_id);
    expect(
      createEvidence(TARGET, PROVIDER, {
        ...observation,
        rawResult: { pid: 200 },
      }).evidence_id,
    ).not.toBe(first.evidence_id);
  });

  it("rejects semantic tampering", () => {
    const evidence = createEvidence(TARGET, PROVIDER, {
      operation: "health",
      parameters: {},
      result: true,
    });
    expect(() =>
      parseEvidence({ ...evidence, normalized_result: false }),
    ).toThrow("semantic identifier");
  });
});

it("rejects a subject local path containing NUL while admitting an empty path", () => {
  const evidence = createEvidence(TARGET, PROVIDER, {
    operation: "health",
    parameters: {},
    result: true,
  });
  expect(evidence.subject.identity.kind).toBe("file");
  const withPath = (path: string) => ({
    ...evidence,
    subject: displayedEvidenceSubject(evidence.subject, { local_path: path }),
  });
  expect(evidenceSchema.safeParse(withPath("/tmp/fixture")).success).toBe(true);
  expect(evidenceSchema.safeParse(withPath("")).success).toBe(true);
  expect(evidenceSchema.safeParse(withPath("a\u0000b")).success).toBe(false);
});

it("binds an explicit unknown-subject reason into the semantic Evidence identity", () => {
  const observation = { operation: "health", parameters: {}, result: true };
  const explicit = createEvidence(
    unknownTarget("derived-from-linked-evidence"),
    PROVIDER,
    observation,
  );
  const defaulted = createEvidence(
    unknownTarget("not-observed"),
    PROVIDER,
    observation,
  );
  expect(explicit.subject).toEqual({
    identity: { kind: "unknown", reason: "derived-from-linked-evidence" },
    name: null,
    local_path: null,
  });
  expect(evidenceFileTarget(explicit)).toBeUndefined();
  expect(evidenceSubjectDisplay(explicit)).toBeUndefined();
  // The closed reason replaces the generic missing-subject limitation.
  expect(explicit.limitations).toEqual([]);
  expect(defaulted.limitations).toEqual([]);
  expect(explicit.evidence_id).not.toBe(defaulted.evidence_id);
  expect(parseEvidence(explicit)).toEqual(explicit);
});

it("derives the default authority from whether the subject names a target", () => {
  const observation = { operation: "health", parameters: {}, result: true };
  expect(createEvidence(TARGET, PROVIDER, observation).authority).toBe(
    "shipped-artifact",
  );
  expect(
    createEvidence(unknownTarget("not-observed"), PROVIDER, observation)
      .authority,
  ).toBe("analyst-inference");
  expect(
    createEvidence(unknownTarget("not-observed"), PROVIDER, {
      ...observation,
      authority: "controlled-replay",
    }).authority,
  ).toBe("controlled-replay");
  expect(
    createEvidence(TARGET, PROVIDER, {
      ...observation,
      authority: "external-service",
    }).authority,
  ).toBe("external-service");
});

it("derives byte-stable bundle manifests independent of record order", () => {
  const artifactEvidence = createEvidence(TARGET, PROVIDER, {
    operation: "health",
    parameters: {},
    result: true,
  });
  const captureEvidence = createEvidence(
    unknownTarget("not-observed"),
    { id: "process", name: "Process capture", version: "1" },
    {
      predicateType: "rea.process-capture",
      operation: "capture_process_scenario",
      parameters: {},
      result: { exit: 0 },
      authority: "controlled-replay",
      environment: {
        id: "linux-x64",
        platform: "linux",
        architecture: "x64",
        isolation: "process",
      },
    },
  );
  const forward = createEvidenceBundle([artifactEvidence, captureEvidence]);
  const reverse = createEvidenceBundle([captureEvidence, artifactEvidence]);
  expect(JSON.stringify(reverse)).toBe(JSON.stringify(forward));
  expect(forward).toMatchObject({
    artifacts: [{ digest: { sha256: TARGET.sha256 }, format: "mach-o" }],
    providers: [{ id: "fixture" }, { id: "process" }],
    environments: [{ id: "linux-x64" }],
    scenarios: [{ evidence_id: captureEvidence.evidence_id }],
    captures: [{ evidence_id: captureEvidence.evidence_id }],
  });
});

describe("DOS analysis evidence identity", () => {
  it("retains DOS MZ identity independently of PE identity", () => {
    const target = {
      path: TARGET.path,
      sha256: TARGET.sha256,
      kind: "executable" as const,
      format: "dos-mz" as const,
      architecture: "x86" as const,
      availableArchitectures: ["x86" as const],
    };
    const observation = { operation: "health", parameters: {}, result: true };
    const evidence = createEvidence(target, PROVIDER, observation);
    expect(parseEvidence(evidence).subject).toMatchObject({
      identity: { format: "dos-mz", architecture: "x86" },
    });
    expect(evidence.evidence_id).not.toBe(
      createEvidence({ ...target, format: "pe" }, PROVIDER, observation)
        .evidence_id,
    );
  });
});

describe("evidence JSON admission before authentication", () => {
  it.each(["parameters", "raw_result", "normalized_result"] as const)(
    "keeps rejected accessors and proxies inert in %s",
    (field) => {
      const evidence = createEvidence(TARGET, PROVIDER, {
        operation: "health",
        parameters: {},
        result: true,
      });
      for (const kind of ["accessor", "proxy"] as const) {
        let reads = 0;
        const value =
          kind === "accessor"
            ? {
                get attack() {
                  reads += 1;
                  return "observed";
                },
              }
            : new Proxy(
                { attack: "observed" },
                {
                  ownKeys(target) {
                    reads += 1;
                    return Reflect.ownKeys(target);
                  },
                  get(target, key, receiver) {
                    reads += 1;
                    return Reflect.get(target, key, receiver);
                  },
                },
              );
        let failure: unknown;
        try {
          parseEvidence({ ...evidence, [field]: value });
        } catch (cause: unknown) {
          failure = cause;
        }
        expect(reads, `${kind} reached Evidence authentication`).toBe(0);
        expect(failure).toMatchObject({
          name: "ZodError",
          issues: [
            {
              code: "custom",
              path: [field],
              message: expect.stringContaining(
                kind === "accessor" ? "accessors" : "proxies",
              ),
            },
          ],
        });
      }
    },
  );
});

describe("evidence parameter depth bound", () => {
  it("rejects evidence whose parameters nest past the JSON depth limit", () => {
    const evidence = createEvidence(TARGET, PROVIDER, {
      operation: "health",
      parameters: {},
      result: true,
    });
    let value: unknown = 1;
    for (let index = 0; index <= MAX_JSON_DEPTH; index += 1)
      value = { nested: value };
    const result = evidenceSchema.safeParse({
      ...evidence,
      parameters: { attack: value },
    });
    expect(result.success).toBe(false);
    if (result.success) return;
    expect(
      result.error.issues.some((issue) =>
        issue.message.includes("maximum nesting depth"),
      ),
    ).toBe(true);
  });

  it("stops semantic authentication when normalized JSON exceeds its depth bound", () => {
    const evidence = createEvidence(TARGET, PROVIDER, {
      operation: "health",
      parameters: {},
      result: true,
    });
    let value: unknown = 1;
    for (let index = 0; index < 10_000; index += 1) value = { nested: value };

    expect(() =>
      parseEvidence({ ...evidence, normalized_result: value }),
    ).toThrow(/maximum nesting depth/u);
  });
});

it("preserves prototype-named raw and normalized results with aligned identity", () => {
  const result = { ["__proto__"]: { preserved: 7 }, constructor: "ordinary" };
  const evidence = createEvidence(TARGET, PROVIDER, {
    operation: "health",
    parameters: {},
    result,
    rawResult: result,
  });
  const parsed = parseEvidence(evidence);
  expect(parsed.normalized_result).toEqual(result);
  expect(parsed.raw_result).toEqual(result);
  expect(Object.getPrototypeOf(parsed.normalized_result)).toBe(
    Object.prototype,
  );
  expect(Reflect.get(Object.prototype, "preserved")).toBeUndefined();
  const stripped = createEvidence(TARGET, PROVIDER, {
    operation: "health",
    parameters: {},
    result: { constructor: "ordinary" },
    rawResult: { constructor: "ordinary" },
  });
  expect(stripped.evidence_id).not.toBe(evidence.evidence_id);
});

it("borrows a previously sealed envelope only after authenticating all semantic fields", () => {
  const original = freezeJsonSnapshot(
    createEvidence(TARGET, PROVIDER, {
      operation: "inspect",
      parameters: {},
      result: { fact: 1 },
    }),
  );
  expect(immutableEvidence(original)).toBe(original);
  const changed = freezeJsonSnapshot({
    ...original,
    normalized_result: { fact: 2 },
  });
  expect(() => immutableEvidence(changed)).toThrow(
    issueAt(["evidence_id"], "custom"),
  );
});

it("borrows variable-size collections for admission", () => {
  const limitations = ["one", "two"];
  const locations: never[] = [];
  const evidenceLinks = ["ev_" + "a".repeat(64)];
  const envelope = evidenceEnvelopeForAdmission(TARGET, PROVIDER, {
    operation: "borrow",
    parameters: {},
    result: {},
    limitations,
    locations,
    evidenceLinks,
  });
  expect(envelope.limitations).toBe(limitations);
  expect(envelope.locations).toBe(locations);
  expect(envelope.evidence_links).toBe(evidenceLinks);
});

it("retains safe auxiliary paths when the direct caller path is unavailable", () => {
  const original = createEvidence(TARGET, PROVIDER, {
    operation: "inspect",
    parameters: {},
    result: null,
  });
  const rebound = withEvidenceCallerInputPath(original, undefined, {
    descriptor_set_path: "./schema.pb",
  });
  expect(rebound.caller_input_path).toBeUndefined();
  expect(rebound.caller_input_paths).toEqual({
    descriptor_set_path: "./schema.pb",
  });
  expect(rebound.evidence_id).toBe(original.evidence_id);
  expect(() =>
    withEvidenceCallerInputPath(original, undefined, {
      descriptor_set_path: "bad\0path",
    }),
  ).toThrow(issueAt(["descriptor_set_path"], "invalid_format"));
});

it("validates a debugger session subject's launch file with the file subject declaration", () => {
  const session = {
    kind: "session",
    session_kind: "rizin",
    id: "00000000-0000-4000-8000-000000000001",
    target: {
      kind: "file",
      sha256: "a".repeat(64),
      format: "file",
      architecture: null,
      selection: null,
    },
  } as const;

  expect(
    evidenceSubject(session),
    "a session bound to its hashed launch file has no file display facts",
  ).toEqual({ identity: session, name: null, local_path: null });
  expect(
    () =>
      evidenceSubject({
        ...session,
        target: { ...session.target, format: "not-a-format" },
      }),
    "the nested launch file obeys the format-owned declaration",
  ).toThrow(unionBranchAt(["identity", "target", "format"], "invalid_union"));
  expect(
    evidenceSubject({ ...session, target: unknownTarget("not-observed") })
      .identity,
    "an unobserved launch target stays an explicit unknown",
  ).toEqual({ ...session, target: unknownTarget("not-observed") });
});

it("still validates profile provider agreement when reusing an immutable snapshot result", () => {
  const result = freezeJsonSnapshot({ ok: true });
  const created = createEvidence(TARGET, PROVIDER, {
    operation: "health",
    parameters: {},
    result,
    analysisProfile: PROFILE,
  });
  expect(created.normalized_result).toBe(result);
  expect(() =>
    createEvidence(
      TARGET,
      { ...PROVIDER, id: "other" },
      {
        operation: "health",
        parameters: {},
        result,
        analysisProfile: PROFILE,
      },
    ),
  ).toThrow(/profile provider/u);
});

it("rejects rejection codes on a selected provider while retaining unselected rejections", () => {
  const original = createEvidence(TARGET, PROVIDER, {
    operation: "inspect",
    parameters: {},
    result: true,
  });
  const selected = {
    provider: PROVIDER,
    selected: true,
    availability: "available" as const,
    target_support: "supported" as const,
    rejection_codes: ["unavailable"],
  };
  expect(() =>
    withEvidenceProviderSelection(original, {
      selection_source: "request",
      candidates: [selected],
    }),
  ).toThrow(issueAt(["candidates"], "custom"));
  expect(
    withEvidenceProviderSelection(original, {
      selection_source: "request",
      candidates: [
        { ...selected, rejection_codes: [] },
        {
          ...selected,
          provider: { ...PROVIDER, id: "other" },
          selected: false,
          availability: "unavailable",
        },
      ],
    }).provider_selection?.candidates[1]?.rejection_codes,
  ).toEqual(["unavailable"]);
});

describe("issue #9196: post-hoc string redaction vs valid ev_* ID", () => {
  it("reproduces that post-hoc string redaction invalidates ev_* ID", () => {
    const hostPath = "/home/alice/work/target.bin";
    const originalEvidence = createEvidence(
      {
        path: hostPath,
        sha256: "b".repeat(64),
        format: "elf",
      },
      PROVIDER,
      {
        operation: "inspect_elf",
        logicalPathFields: {
          parameters: [["path"]],
          result: [["target_location"]],
        },
        parameters: { path: hostPath },
        locations: [{ kind: "artifact-path", path: hostPath }],
        result: { target_location: hostPath },
      },
    );

    expect(originalEvidence.parameters).toEqual({ path: hostPath });
    expect(originalEvidence.locations).toEqual([
      { kind: "artifact-path", path: hostPath },
    ]);

    const sanitizedJson = JSON.stringify(originalEvidence).replaceAll(
      "/home/alice/work",
      "workspace:/",
    );
    const sanitizedRecord = JSON.parse(sanitizedJson);

    expect(() => parseEvidence(sanitizedRecord)).toThrow(
      /Evidence semantic identifier does not match its record/u,
    );
  });
});

describe("issue #9196: opt-in logical path root redaction", () => {
  it("produces identical evidence_id for identical target across different checkout roots", () => {
    const fixtureSha256 = "c".repeat(64);
    const runAlphaEvidence = createEvidence(
      {
        path: "/tmp/run-alpha/app/target.bin",
        sha256: fixtureSha256,
        format: "elf",
      },
      PROVIDER,
      {
        operation: "inspect_elf",
        logicalPathFields: {
          parameters: [["path"]],
          result: [["target_location"]],
        },
        parameters: { path: "/tmp/run-alpha/app/target.bin" },
        locations: [
          { kind: "artifact-path", path: "/tmp/run-alpha/app/target.bin" },
        ],
        result: {
          target_location: "/tmp/run-alpha/app/target.bin",
          status: "ok",
        },
      },
      {
        logicalRoot: { root: "/tmp/run-alpha/app" },
      },
    );

    const runBetaEvidence = createEvidence(
      {
        path: "/tmp/run-beta/app/target.bin",
        sha256: fixtureSha256,
        format: "elf",
      },
      PROVIDER,
      {
        operation: "inspect_elf",
        logicalPathFields: {
          parameters: [["path"]],
          result: [["target_location"]],
        },
        parameters: { path: "/tmp/run-beta/app/target.bin" },
        locations: [
          { kind: "artifact-path", path: "/tmp/run-beta/app/target.bin" },
        ],
        result: {
          target_location: "/tmp/run-beta/app/target.bin",
          status: "ok",
        },
      },
      {
        logicalRoot: { root: "/tmp/run-beta/app" },
      },
    );

    expect(runAlphaEvidence.evidence_id).toBe(runBetaEvidence.evidence_id);

    const alphaSerialized = JSON.stringify(runAlphaEvidence);
    const betaSerialized = JSON.stringify(runBetaEvidence);
    expect(alphaSerialized).not.toContain("run-alpha");
    expect(betaSerialized).not.toContain("run-beta");

    expect(runAlphaEvidence.parameters).toEqual({
      path: "workspace://target.bin",
    });
    expect(runAlphaEvidence.locations).toEqual([
      { kind: "artifact-path", path: "workspace://target.bin" },
    ]);

    expect(parseEvidence(runAlphaEvidence)).toEqual(runAlphaEvidence);
    expect(parseEvidence(runBetaEvidence)).toEqual(runBetaEvidence);

    expect(runAlphaEvidence.limitations).toEqual(
      expect.arrayContaining([
        expect.stringContaining(
          "Local filesystem paths under configured logical root were normalized",
        ),
      ]),
    );

    const bundle = createEvidenceBundle([runAlphaEvidence]);
    expect(JSON.stringify(bundle)).not.toContain("run-alpha");
  });

  it("fails closed when path is outside logicalRoot unless allowOutsideRoot is enabled", () => {
    const fixtureSha256 = "d".repeat(64);
    expect(() =>
      createEvidence(
        {
          path: "/tmp/outside/target.bin",
          sha256: fixtureSha256,
          format: "elf",
        },
        PROVIDER,
        {
          operation: "inspect_elf",
          logicalPathFields: {
            parameters: [["path"]],
            result: [["target_location"]],
          },
          parameters: { path: "/tmp/outside/target.bin" },
          result: { status: "ok" },
        },
        {
          logicalRoot: { root: "/tmp/run-alpha/app" },
        },
      ),
    ).toThrow(/outside the configured logical root/u);

    const evidence = createEvidence(
      {
        path: "/tmp/outside/target.bin",
        sha256: fixtureSha256,
        format: "elf",
      },
      PROVIDER,
      {
        operation: "inspect_elf",
        logicalPathFields: {
          parameters: [["path"]],
          result: [["target_location"]],
        },
        parameters: { path: "/tmp/outside/target.bin" },
        result: { status: "ok" },
      },
      {
        logicalRoot: { root: "/tmp/run-alpha/app", allowOutsideRoot: true },
      },
    );
    expect(parseEvidence(evidence)).toEqual(evidence);
    expect(evidence.limitations).toContain(
      "logical-root redaction incomplete; host-local path retained.",
    );
  });
});

it("preserves unconfigured behavior byte-for-byte when logicalRoot is omitted", () => {
  const hostPath = "/home/alice/project/file.bin";
  const evidence = createEvidence(
    {
      path: hostPath,
      sha256: "e".repeat(64),
      format: "elf",
    },
    PROVIDER,
    {
      operation: "inspect_elf",
      logicalPathFields: {
        parameters: [["path"]],
        result: [["target_location"]],
      },
      parameters: { path: hostPath },
      result: { status: "ok" },
    },
  );

  expect(evidence.parameters).toEqual({ path: hostPath });
  expect(evidence.limitations).toEqual([]);
  expect(parseEvidence(evidence)).toEqual(evidence);
});

it.skipIf(process.platform === "win32")(
  "maps double-slash filesystem subjects and artifact locations",
  () => {
    const path = "//tmp/redaction-root/file";
    const evidence = createEvidence(
      { path, sha256: "a".repeat(64), format: "file" },
      PROVIDER,
      {
        operation: "inspect",
        logicalPathFields: {
          parameters: [["path"]],
          result: [["target_location"]],
        },
        parameters: { path },
        result: {},
        locations: [{ kind: "artifact-path", path }],
      },
      { logicalRoot: { root: "/tmp/redaction-root" } },
    );
    expect(evidence.subject?.local_path).toBe("workspace://file");
    expect(evidence.parameters.path).toBe("workspace://file");
    expect(evidence.locations).toEqual([
      { kind: "artifact-path", path: "workspace://file" },
    ]);
    expect(parseEvidence(evidence).evidence_id).toBe(evidence.evidence_id);
  },
);

it("maps a sealed result and retains outside-root subject disclosure", () => {
  const result = freezeJsonSnapshot({
    target_location: "/tmp/redaction-root/file",
  });
  const steps = createImmutableEvidenceSteps(
    { path: "/outside/file", sha256: "a".repeat(64), format: "file" },
    PROVIDER,
    {
      operation: "inspect",
      logicalPathFields: {
        parameters: [["path"]],
        result: [["target_location"]],
      },
      parameters: {},
      result,
    },
    { logicalRoot: { root: "/tmp/redaction-root", allowOutsideRoot: true } },
  );
  let current = steps.next();
  while (!current.done) current = steps.next();
  expect(current.value.normalized_result).toEqual({
    target_location: "workspace://file",
  });
  expect(current.value.subject?.local_path).toBe("/outside/file");
  expect(current.value.limitations).toContain(
    "logical-root redaction incomplete; host-local path retained.",
  );
  expect(parseEvidence(current.value).evidence_id).toBe(
    current.value.evidence_id,
  );
});

it("creates equivalent cooperative and synchronous Evidence after mapping a sealed result", () => {
  const result = freezeJsonSnapshot({
    target_location: "/tmp/work/file",
    entries: Array.from({ length: 12_000 }, (_, id) => ({ id })),
  });
  const input = {
    operation: "inspect",
    parameters: {},
    logicalPathFields: { result: [["target_location"]] },
    result,
  };
  const options = { logicalRoot: { root: "/tmp/work" } };
  const expected = createEvidence(undefined, PROVIDER, input, options);
  const steps = createImmutableEvidenceSteps(
    undefined,
    PROVIDER,
    input,
    options,
  );
  let yields = 0;
  let current = steps.next();
  while (!current.done) {
    yields += 1;
    current = steps.next();
  }
  expect(yields).toBeGreaterThan(0);
  expect(current.value).toEqual(expected);
  expect(result.target_location).toBe("/tmp/work/file");
});

it("discloses an outside-root target even when no observation path is mapped", () => {
  const evidence = createEvidence(
    { path: "/outside/file", sha256: "a".repeat(64), format: "file" },
    PROVIDER,
    {
      operation: "inspect",
      logicalPathFields: {
        parameters: [["path"]],
        result: [["target_location"]],
      },
      parameters: {},
      result: {},
    },
    { logicalRoot: { root: "/tmp/redaction-root", allowOutsideRoot: true } },
  );
  expect(evidence.subject?.local_path).toBe("/outside/file");
  expect(evidence.limitations).toContain(
    "logical-root redaction incomplete; host-local path retained.",
  );
});

it("uses the same Evidence identity for equivalent logical prefixes", () => {
  const target = {
    path: "/tmp/work/app",
    sha256: "a".repeat(64),
    format: "file" as const,
  };
  const input = {
    operation: "inspect",
    logicalPathFields: {
      parameters: [["path"]],
      result: [["target_location"]],
    },
    parameters: { path: target.path },
    result: {},
  };
  const first = createEvidence(target, PROVIDER, input, {
    logicalRoot: { root: "/tmp/work", logicalPrefix: "logical://app" },
  });
  const second = createEvidence(target, PROVIDER, input, {
    logicalRoot: { root: "/tmp/work", logicalPrefix: "logical://app/" },
  });
  expect(first.subject?.local_path).toBe(second.subject?.local_path);
  expect(first.limitations).toEqual(second.limitations);
  expect(first.evidence_id).toBe(second.evidence_id);
});

it("retains a root-only logical prefix for root-valued paths", () => {
  const path = "/tmp/work";
  const evidence = createEvidence(
    { path, sha256: "a".repeat(64), format: "file" },
    PROVIDER,
    {
      operation: "inspect",
      logicalPathFields: { parameters: [["path"]] },
      parameters: { path },
      result: {},
      locations: [{ kind: "artifact-path", path }],
    },
    { logicalRoot: { root: path, logicalPrefix: "/" } },
  );
  expect(evidence.subject?.local_path).toBe("/");
  expect(evidence.parameters.path).toBe("/");
  expect(evidence.locations[0]).toMatchObject({ path: "/" });
});

it("leaves decoded file data untouched and discloses missing path declarations", () => {
  const value = {
    source_path: "/outside/source",
    nested: { path: "/tmp/work/inside" },
  };
  const evidence = createEvidence(
    { path: "/tmp/work/file.plist", sha256: "a".repeat(64), format: "file" },
    PROVIDER,
    { operation: "inspect_plist", parameters: {}, result: { value } },
    { logicalRoot: { root: "/tmp/work" } },
  );
  expect(evidence.normalized_result).toEqual({ value });
  expect(evidence.limitations).toContain(
    "logical-root redaction incomplete; producer did not declare filesystem field locations.",
  );
  expect(parseEvidence(evidence).evidence_id).toBe(evidence.evidence_id);
});

it("maps only explicitly declared nested parameter, result, and raw-result paths", () => {
  const evidence = createEvidence(
    undefined,
    PROVIDER,
    {
      operation: "inspect_fixture",
      logicalPathFields: {
        parameters: [["protobuf", "schema", "descriptor_set_path"]],
        result: [["artifact", "path"]],
        rawResult: [["output", "input_path"]],
      },
      parameters: {
        protobuf: {
          schema: {
            descriptor_set_path: "/tmp/work/schema.pb",
            message_type: "x",
          },
        },
      },
      result: {
        artifact: { path: "/tmp/work/capture.har" },
        value: { path: "/outside/preserved" },
      },
      rawResult: {
        output: { input_path: "/tmp/work/input" },
        value: { input_path: "/outside/preserved" },
      },
    },
    { logicalRoot: { root: "/tmp/work" } },
  );
  expect(evidence.parameters).toMatchObject({
    protobuf: {
      schema: {
        descriptor_set_path: "workspace://schema.pb",
        message_type: "x",
      },
    },
  });
  expect(evidence.normalized_result).toEqual({
    artifact: { path: "workspace://capture.har" },
    value: { path: "/outside/preserved" },
  });
  expect(evidence.raw_result).toEqual({
    output: { input_path: "workspace://input" },
    value: { input_path: "/outside/preserved" },
  });
  expect(evidence.limitations).toContain(
    "logical-root mapping covers only producer-declared filesystem fields; other recorded data may contain host paths.",
  );
  expect(parseEvidence(evidence).evidence_id).toBe(evidence.evidence_id);
});
