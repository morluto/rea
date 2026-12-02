import { unknownTarget } from "../../domain/targetIdentity.js";
import { describe, expect, it } from "vitest";

import { MANAGED_RECONSTRUCTION_IMPORT_EXAMPLE } from "../../contracts/managed/managedWorkflowExamples.js";
import {
  managedReconstructionImportInputSchema,
  resolveManagedReconstructionImport,
} from "../../domain/managed/managedReconstruction.js";
import { managedMemberInspectionSchema } from "../../domain/managed/managedArtifact.js";
import { createEvidence } from "../../domain/evidence.js";
import { AnalysisInputError } from "../../domain/analysisErrorCore.js";
import { importManagedReconstructionEvidence } from "./ManagedReconstructionService.js";

const exampleInput = () =>
  managedReconstructionImportInputSchema.parse(
    MANAGED_RECONSTRUCTION_IMPORT_EXAMPLE,
  );

const exampleMethod = () => {
  const method = exampleInput().methods[0];
  if (method === undefined) throw new Error("missing example method");
  return method;
};

it("managed reconstruction reports UTF-8 byte totals while preserving UTF-16 text lengths", () => {
  const text = 'return "é"; // 😀';
  const method = exampleMethod();
  const result = importManagedReconstructionEvidence({
    ...MANAGED_RECONSTRUCTION_IMPORT_EXAMPLE,
    methods: [
      {
        ...method,
        reconstruction: { ...method.reconstruction, text },
      },
    ],
  });
  if (!result.ok) throw result.error;

  expect(result.value.normalized_result).toMatchObject({
    summary: { total_text_bytes: 20 },
    methods: [{ reconstruction: { text, text_length: 17 } }],
  });
});

it("managed reconstruction rejects stale method locks", () => {
  const staleInput = {
    ...exampleInput(),
    methods: [
      {
        ...exampleMethod(),
        normalized_il_sha256: "6".repeat(64),
      },
    ],
  };
  const rejected = resolveManagedReconstructionImport(staleInput);
  expect(rejected).toMatchObject({
    ok: false,
    error: {
      _tag: "AnalysisInputError",
      operation: "import_managed_reconstruction",
      issues: [
        {
          path: ["methods", 0, "normalized_il_sha256"],
          reason: "invalid_value",
          message: expect.stringMatching(/does not match/u),
        },
      ],
    },
  });
  if (!rejected.ok) expect(rejected.error).toBeInstanceOf(AnalysisInputError);

  const result = importManagedReconstructionEvidence(staleInput);
  expect(result.ok).toBe(false);
  if (!result.ok)
    expect(result.error).toMatchObject({
      _tag: "AnalysisInputError",
      issues: [
        {
          path: ["methods", 0, "normalized_il_sha256"],
          reason: "invalid_value",
          message: expect.stringMatching(/does not match/u),
        },
      ],
    });
});

it("managed reconstruction rejects static Evidence with a token MVID but no module identity", () => {
  const input = exampleInput();
  const members = managedMemberInspectionSchema.parse(
    input.static_members.normalized_result,
  );
  if (members.module === null || members.module.mvid === null)
    throw new Error("Expected fixture module identity and MVID");
  const inconsistentEvidence = createEvidence(
    unknownTarget("not-observed"),
    input.static_members.provider,
    {
      operation: "inspect_managed_members",
      parameters: {},
      result: { ...members, module: null },
      rawResult: null,
      limitations: members.limitations,
    },
  );

  const rejected = resolveManagedReconstructionImport({
    ...input,
    static_members: inconsistentEvidence,
  });
  expect(rejected).toMatchObject({
    ok: false,
    error: {
      _tag: "EvidenceIntegrityError",
      message: `Managed Evidence inspect_managed_members (${inconsistentEvidence.evidence_id}) token scope MVID ${members.identity_scope.requires_mvid} does not match module MVID null`,
    },
  });
});

it("managed reconstruction rejects locks for partial CIL without normalized identity", () => {
  const input = exampleInput();
  const observed = managedMemberInspectionSchema.parse(
    input.static_members.normalized_result,
  );
  const method = observed.methods[0];
  if (method === undefined) throw new Error("missing observed method");
  const partial = {
    ...observed,
    methods: [
      {
        ...method,
        body: {
          ...method.body,
          status: "partial" as const,
          normalized_il_sha256: null,
          truncated_instructions: 1,
          issue: "instruction limit reached",
        },
      },
    ],
    coverage: { state: "partial" as const, issues: [] },
  };
  const partialEvidence = createEvidence(
    unknownTarget("not-observed"),
    input.static_members.provider,
    {
      operation: "inspect_managed_members",
      parameters: {},
      result: partial,
      rawResult: null,
      limitations: partial.limitations,
    },
  );

  const rejected = resolveManagedReconstructionImport({
    ...input,
    static_members: partialEvidence,
    methods: [
      {
        ...exampleMethod(),
        normalized_il_sha256: null,
      },
    ],
  });
  expect(rejected).toMatchObject({
    ok: false,
    error: {
      _tag: "AnalysisInputError",
      operation: "import_managed_reconstruction",
      issues: [
        {
          path: ["methods", 0, "normalized_il_sha256"],
          reason: "invalid_value",
          message: expect.stringMatching(/does not match/u),
        },
      ],
    },
  });
  if (!rejected.ok) expect(rejected.error).toBeInstanceOf(AnalysisInputError);
});
describe("managed reconstruction input diagnostics", () => {
  it("lists schema issues for malformed raw input", () => {
    const result = importManagedReconstructionEvidence({});
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toMatchObject({
      _tag: "AnalysisInputError",
      issues: expect.arrayContaining([
        expect.objectContaining({ reason: "missing_argument" }),
      ]),
    });
  });

  it("keeps the failed domain constraint as an issue message", () => {
    const result = importManagedReconstructionEvidence({
      ...MANAGED_RECONSTRUCTION_IMPORT_EXAMPLE,
      methods: [
        {
          ...exampleMethod(),
          reconstruction: {
            ...exampleMethod().reconstruction,
            text_sha256: "0".repeat(64),
          },
        },
      ],
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBeInstanceOf(AnalysisInputError);
    expect(result.error).toMatchObject({
      _tag: "AnalysisInputError",
      operation: "import_managed_reconstruction",
      issues: [
        {
          path: ["methods", 0, "reconstruction", "text_sha256"],
          reason: "invalid_value",
          message: expect.stringContaining("Reconstruction text hash mismatch"),
        },
      ],
    });
  });

  it("reports nested Evidence schema issues without a misleading request path", () => {
    const input = exampleInput();
    const malformed = createEvidence(
      unknownTarget("not-observed"),
      input.static_members.provider,
      {
        operation: "inspect_managed_members",
        parameters: {},
        result: {
          ...managedMemberInspectionSchema.parse(
            input.static_members.normalized_result,
          ),
          artifact: { sha256: 7 },
        },
        rawResult: null,
      },
    );
    const result = importManagedReconstructionEvidence({
      ...MANAGED_RECONSTRUCTION_IMPORT_EXAMPLE,
      static_members: malformed,
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toMatchObject({
      _tag: "EvidenceIntegrityError",
      message: expect.stringContaining("artifact"),
    });
  });
});

describe("managed reconstruction admission", () => {
  const rejectedIssues = (methods: readonly unknown[]) => {
    const result = importManagedReconstructionEvidence({
      ...MANAGED_RECONSTRUCTION_IMPORT_EXAMPLE,
      methods,
    });
    if (result.ok) throw new Error("expected the import to be refused");
    expect(result.error).toBeInstanceOf(AnalysisInputError);
    return (result.error as AnalysisInputError).issues;
  };

  it("imports one reconstruction of each kind for the same method", () => {
    const method = exampleMethod();
    const il = {
      ...method,
      reconstruction: {
        kind: "decompiled-il",
        language: "il",
        text: "IL_0000: ret",
      },
    };
    const result = importManagedReconstructionEvidence({
      ...MANAGED_RECONSTRUCTION_IMPORT_EXAMPLE,
      methods: [method, il],
    });
    if (!result.ok) throw result.error;
    expect(result.value.normalized_result).toMatchObject({
      summary: {
        imported_methods: 2,
        decompiled_csharp_methods: 1,
        decompiled_il_methods: 1,
        pseudocode_methods: 0,
      },
      methods: [
        {
          token: "0x06000001",
          reconstruction: { kind: "decompiled-csharp", language: "csharp" },
        },
        {
          token: "0x06000001",
          reconstruction: {
            kind: "decompiled-il",
            language: "il",
            text: "IL_0000: ret",
          },
        },
      ],
    });
  });

  it("refuses a second reconstruction of the same kind for one method", () => {
    const method = exampleMethod();
    expect(
      rejectedIssues([
        method,
        {
          ...method,
          reconstruction: { ...method.reconstruction, text: "return 2;" },
        },
      ]),
    ).toMatchObject([
      {
        path: ["methods", 1, "reconstruction", "kind"],
        reason: "invalid_value",
        message:
          "methods[1] repeats the decompiled-csharp reconstruction of 0x06000001 from methods[0]; import one reconstruction of each kind per method.",
      },
    ]);
  });

  it("refuses a kind and language that describe different text", () => {
    const method = exampleMethod();
    expect(
      rejectedIssues([
        {
          ...method,
          reconstruction: { ...method.reconstruction, language: "il" },
        },
      ]),
    ).toMatchObject([
      {
        path: ["methods", 0, "reconstruction", "language"],
        reason: "invalid_value",
        message:
          "language il does not match kind decompiled-csharp, whose text is csharp.",
      },
    ]);
  });

  it("refuses a line range that ends before it starts", () => {
    const method = exampleMethod();
    expect(
      rejectedIssues([
        {
          ...method,
          reconstruction: {
            ...method.reconstruction,
            start_line: 9,
            end_line: 3,
          },
        },
      ]),
    ).toMatchObject([
      {
        path: ["methods", 0, "reconstruction", "end_line"],
        reason: "invalid_value",
        message: "end_line 3 is before start_line 9.",
      },
    ]);
  });

  it("names the lock field that differs from the static observation", () => {
    const method = exampleMethod();
    expect(
      rejectedIssues([{ ...method, token: "0x06000099" }]).map(
        ({ path }) => path,
      ),
    ).toEqual([["methods", 0, "token"]]);
    expect(
      rejectedIssues([{ ...method, signature_sha256: "5".repeat(64) }]).map(
        ({ path }) => path,
      ),
    ).toEqual([["methods", 0, "signature_sha256"]]);
  });
});
