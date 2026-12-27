import { unknownTarget } from "../../../src/domain/targetIdentity.js";
import { canonicalOutputSchema } from "../../fixtures/canonicalOutputSchema.js";
import { Ajv2020 } from "ajv/dist/2020.js";
import type { AnySchema } from "ajv";
import { sessionOutputSchemas } from "../../../src/contracts/toolOutputSchemaGroups.js";
import { functionSnapshotFixture } from "../../../src/domain/functionDossierEvidence.fixture.js";
import { ok as resultOk } from "../../../src/domain/result.js";
import { describe, expect, it, vi } from "vitest";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { createApplicationMcpHarness } from "../../fixtures/applicationMcpHarness.js";
import { parseMcpToolError } from "../../fixtures/mcpToolError.js";
import { createEvidenceBundle } from "../../../src/domain/evidenceBundle.js";
import { compareFunctions } from "../../../src/domain/functionComparison.js";

import { createTestBinarySession } from "../../fixtures/binarySession.js";
import { FUNCTION_COMPARISON_EXAMPLE } from "../../../src/contracts/functionComparisonExample.js";
import { createEvidence, parseEvidence } from "../../../src/domain/evidence.js";
import { observed } from "../../fixtures/analysisExecution.js";
import {
  reconstructionClaimResultSchema,
  reconstructionVerificationResultSchema,
} from "../../../src/domain/reconstructionVerificationSchemas.js";
import { functionDossierSchema } from "../../../src/domain/native/functionDossier.js";
import { functionCfgDossier } from "../../fixtures/functionCfgDossier.js";
import { observeToolCall } from "../../support/mcpToolCallObserver.js";
import { observeOutcome } from "../../support/lifecycleHarness.js";
import * as comparisonTextParsing from "../../../src/domain/functionComparisonTextParsing.js";

it.each([
  { entryOffset: 0n, status: "unchanged" },
  { entryOffset: 0x10n, status: "changed" },
  { entryOffset: 1n, status: "unknown" },
])(
  "compares retained CFG entry blocks through MCP: $status",
  async ({ entryOffset, status }) => {
    const session = createTestBinarySession(() => {
      throw new Error("Retained CFG comparison must not launch a provider");
    });
    const { client } = await createApplicationMcpHarness({ session });
    const source = (side: "1" | "2", offset: bigint) => {
      const value = functionCfgDossier(
        side === "1" ? 0x1000n : 0x2000n,
        offset,
      );
      return createEvidence(
        {
          path: `/fixture/cfg-${side}.elf`,
          sha256: side.repeat(64),
          format: "elf",
        },
        FUNCTION_COMPARISON_EXAMPLE.left.provider,
        {
          operation: "analyze_function",
          parameters: { procedure: value.procedure.address },
          result: value,
          confidence: "derived",
          relationshipCoverage: { status: "complete" },
        },
      );
    };
    const left = source("1", 0n);
    const right = source("2", entryOffset);
    const response = await client.callTool({
      name: "compare_functions",
      arguments: { left, right },
    });
    expect(
      response.isError,
      JSON.stringify(response.structuredContent),
    ).not.toBe(true);
    const comparison = parseEvidence(response.structuredContent);
    expect(comparison.normalized_result).toMatchObject({
      status,
      dimensions: expect.arrayContaining([
        expect.objectContaining({
          dimension: "cfg",
          status,
          left_count: 3,
          right_count: 3,
        }),
      ]),
    });
    expect(comparison.evidence_links).toEqual(
      expect.arrayContaining([left.evidence_id, right.evidence_id]),
    );
    for (const original of [left, right])
      expect(
        session
          .exportEvidenceBundle()
          .records.find(
            ({ evidence_id }) => evidence_id === original.evidence_id,
          ),
      ).toEqual(original);
  },
);

it.each([
  { leftSpace: "ram", rightSpace: "ram" },
  { leftSpace: "overlay%2f1", rightSpace: "overlay%2F1" },
  { leftSpace: "ram", rightSpace: "rom" },
])(
  "compares qualified function coordinates and retains their source spelling: $leftSpace",
  async ({ leftSpace, rightSpace }) => {
    const session = createTestBinarySession(() => {
      throw new Error(
        "Retained function comparison must not launch a provider",
      );
    });
    const harness = await createApplicationMcpHarness({ session });
    const source = (side: "1" | "2", space: string) => {
      const example = FUNCTION_COMPARISON_EXAMPLE.left;
      const value = functionDossierSchema.parse(example.normalized_result);
      const entry = `${space}:0x${side}000`;
      const site = `${space}:0X0${side}004`;
      value.procedure.address = entry;
      value.basic_blocks = [
        { start: entry, end: site, successors: [site] },
        {
          start: `${space}:0x${side}004`,
          end: `${space}:0x${side}008`,
          successors: [],
        },
      ];
      value.comments = [{ address: site, kind: "comment", text: "marker" }];
      value.referenced_strings = [
        { address: "rom:0x9000", source_address: site, value: "marker" },
      ];
      value.referenced_names = [
        { address: "rom:0xa000", source_address: site, value: "helper" },
      ];
      value.swift_string_literal_omissions = [];
      value.swift_string_literals = [
        {
          source_address: site,
          value: "swift marker",
          representation: "small",
          address: null,
          registers: ["x0", "x1"],
          words: ["0x0", "0xe"],
        },
      ];
      return createEvidence(
        {
          path: `/fixture/function-${side}`,
          sha256: side.repeat(64),
          format: "elf",
        },
        example.provider,
        {
          operation: "analyze_function",
          parameters: { procedure: entry },
          result: value,
          confidence: "derived",
          relationshipCoverage: { status: "complete" },
        },
      );
    };
    const left = source("1", leftSpace);
    const right = source("2", rightSpace);
    const response = await harness.client.callTool({
      name: "compare_functions",
      arguments: { left, right },
    });
    expect(
      response.isError,
      JSON.stringify(response.structuredContent),
    ).not.toBe(true);
    const comparison = parseEvidence(response.structuredContent);
    expect(comparison.normalized_result).toMatchObject({
      dimensions: expect.arrayContaining(
        ["cfg", "comments", "strings_names"].map((dimension) =>
          expect.objectContaining({ dimension, status: "unchanged" }),
        ),
      ),
    });
    const retained = session.exportEvidenceBundle();
    for (const original of [left, right])
      expect(
        retained.records.find(
          ({ evidence_id }) => evidence_id === original.evidence_id,
        ),
      ).toEqual(original);
  },
);

const functionVerificationRequest = (
  comparisonId: string,
  dimensions: readonly string[],
) => ({
  name: "verify_reconstruction",
  arguments: {
    specification: {
      name: "Function pseudocode comparison",
      claims: dimensions.map((dimension) => ({
        kind: "structural-function",
        claim_id: dimension,
        title: `${dimension} agrees`,
        comparison_evidence_id: comparisonId,
        dimension,
      })),
    },
  },
});

it.each([
  { comparisonStatus: "unchanged", verificationStatus: "unknown" },
  { comparisonStatus: "changed", verificationStatus: "fail" },
] as const)(
  "verifies public $comparisonStatus function comparison as $verificationStatus",
  async ({ comparisonStatus, verificationStatus }) => {
    let providerLaunches = 0;
    const session = createTestBinarySession(() => {
      providerLaunches += 1;
      throw new Error("Function verification must not launch a provider");
    });
    const left = FUNCTION_COMPARISON_EXAMPLE.left;
    const right =
      comparisonStatus === "changed"
        ? FUNCTION_COMPARISON_EXAMPLE.right
        : createEvidence(
            {
              path: "/tmp/function-unchanged",
              sha256: "2".repeat(64),
              format: "mach-o",
            },
            left.provider,
            {
              operation: left.operation,
              parameters: left.parameters,
              result: left.normalized_result,
              confidence: left.confidence,
              authority: left.authority,
              ...(left.relationship_coverage === null
                ? {}
                : { relationshipCoverage: left.relationship_coverage }),
            },
          );
    const { client } = await createApplicationMcpHarness({
      session,
      clientIdentity: { name: "function-claims", version: "1" },
    });
    const compared = await client.callTool({
      name: "compare_functions",
      arguments: { left, right },
    });
    expect(compared.isError).not.toBe(true);
    const comparison = parseEvidence(compared.structuredContent);
    expect(comparison.limitations).not.toContainEqual(
      expect.stringContaining(
        "without address or generated-name normalization",
      ),
    );
    expect(comparison.normalized_result).toMatchObject({
      status: comparisonStatus,
      dimensions: expect.arrayContaining(
        ["pseudocode", "assembly"].map((dimension) =>
          expect.objectContaining({
            dimension,
            limitations: expect.arrayContaining([
              expect.stringContaining(
                "without address or generated-name normalization",
              ),
            ]),
          }),
        ),
      ),
    });
    expect(comparison.parameters).toEqual({
      left_evidence_id: left.evidence_id,
      right_evidence_id: right.evidence_id,
    });
    expect(comparison.evidence_links).toEqual(
      expect.arrayContaining([left.evidence_id, right.evidence_id]),
    );

    const verified = await client.callTool(
      functionVerificationRequest(comparison.evidence_id, [
        "pseudocode",
        "assembly",
        "cfg",
        "overall",
      ]),
    );
    expect(
      verified.isError,
      JSON.stringify(verified.structuredContent),
    ).not.toBe(true);
    const verification = parseEvidence(verified.structuredContent);
    expect(verification.normalized_result).toMatchObject({
      status: verificationStatus,
      summary: {
        total: 4,
        passed: comparisonStatus === "unchanged" ? 3 : 2,
        failed: verificationStatus === "fail" ? 2 : 0,
        unknown: comparisonStatus === "unchanged" ? 1 : 0,
      },
      claims: {
        items: expect.arrayContaining([
          expect.objectContaining({
            dimension: "pseudocode",
            status: comparisonStatus === "unchanged" ? "pass" : "fail",
            observed_status: comparisonStatus,
            comparison_evidence_id: comparison.evidence_id,
            left_evidence_ids: [left.evidence_id],
            right_evidence_ids: [right.evidence_id],
            limitations: expect.arrayContaining([
              expect.stringContaining(
                "without address or generated-name normalization",
              ),
            ]),
          }),
        ]),
      },
    });
    const claims = reconstructionVerificationResultSchema.parse(
      verification.normalized_result,
    ).claims.items;
    for (const claim of claims) {
      const caveats = claim.limitations.join(" ");
      if (claim.dimension === "cfg")
        expect(caveats).not.toMatch(/generated-name normalization/u);
      else expect(caveats).toMatch(/generated-name normalization/u);
      if (claim.dimension === "assembly" || claim.dimension === "overall")
        expect(caveats).toMatch(/Assembly is opaque/u);
      else expect(caveats).not.toMatch(/Assembly is opaque/u);
    }
    expect(
      session
        .exportEvidenceBundle()
        .records.find(({ evidence_id: id }) => id === comparison.evidence_id),
    ).toEqual(comparison);
    expect(providerLaunches).toBe(0);
  },
);

it("stops reconstruction verification between claims when the MCP client cancels", async () => {
  const session = createTestBinarySession(() => {
    throw new Error("Reconstruction verification must not launch a provider");
  });
  const { client } = await createApplicationMcpHarness({ session });
  const { left, right } = FUNCTION_COMPARISON_EXAMPLE;
  const compared = await client.callTool({
    name: "compare_functions",
    arguments: { left, right },
  });
  expect(compared.isError, JSON.stringify(compared.content)).not.toBe(true);
  const comparison = parseEvidence(compared.structuredContent);
  const snapshot = session.immutableEvidenceBundle();
  const sourceIds = [
    left.evidence_id,
    right.evidence_id,
    comparison.evidence_id,
  ];
  expect(snapshot.records.map(({ evidence_id }) => evidence_id)).toEqual(
    expect.arrayContaining(sourceIds),
  );

  const request = functionVerificationRequest(comparison.evidence_id, [
    "pseudocode",
    "assembly",
  ]);
  const { name } = request;
  const retainedBefore = session.investigationStatistics().evidence_records;
  const controller = new AbortController();
  const reason = new Error("stop after verifying the first claim");
  const parse = reconstructionClaimResultSchema.parse.bind(
    reconstructionClaimResultSchema,
  );
  let cancellation: NodeJS.Immediate | undefined;
  const verifiedClaim = vi
    .spyOn(reconstructionClaimResultSchema, "parse")
    .mockImplementationOnce((value, options) => {
      const result = parse(value, options);
      cancellation = setImmediate(() => controller.abort(reason));
      return result;
    });
  const observed = observeToolCall(name, { kind: "none" });
  try {
    await expect(
      client.callTool(request, {
        signal: controller.signal,
        onprogress: () => undefined,
      }),
    ).rejects.toMatchObject({
      code: "REQUEST_TIMEOUT",
      message: expect.stringContaining(reason.message),
    });
    const serverSide = new Promise<never>(() => undefined);
    await observed.cancelled(
      serverSide,
      "reconstruction verification cancellation",
    );
    await observed.settled(serverSide, "cancelled reconstruction verification");
    expect(observed.replies).toEqual([]);
    expect(verifiedClaim.mock.results[0]?.value).toMatchObject({
      claim_id: "pseudocode",
      comparison_evidence_id: comparison.evidence_id,
      left_evidence_ids: [left.evidence_id],
      right_evidence_ids: [right.evidence_id],
    });
    expect({
      verifiedClaims: verifiedClaim.mock.results.map(
        ({ value }) => value.claim_id,
      ),
      retained: session.investigationStatistics().evidence_records,
    }).toEqual({
      verifiedClaims: ["pseudocode"],
      retained: retainedBefore,
    });
    expect(observed.progress).toEqual([`prepare: Preparing ${name}`]);
  } finally {
    if (cancellation !== undefined) clearImmediate(cancellation);
    controller.abort();
    observed.restore();
    verifiedClaim.mockRestore();
  }

  await expect(client.ping()).resolves.toEqual({});
  const progress: (string | undefined)[] = [];
  const retried = await client.callTool(request, {
    onprogress: ({ message }) => progress.push(message),
  });
  expect(retried.isError, JSON.stringify(retried.content)).not.toBe(true);
  expect(progress[0]).toBe(`prepare: Preparing ${name}`);
  expect(progress.at(-1)).toBe(`complete: Completed ${name}`);
  const verification = parseEvidence(retried.structuredContent);
  expect([...verification.evidence_links].sort()).toEqual(
    [...sourceIds].sort(),
  );
  const result = reconstructionVerificationResultSchema.parse(
    verification.normalized_result,
  );
  expect(result.summary.total).toBe(2);
  expect(
    result.claims.items.map(({ claim_id, comparison_evidence_id }) => [
      claim_id,
      comparison_evidence_id,
    ]),
  ).toEqual([
    ["assembly", comparison.evidence_id],
    ["pseudocode", comparison.evidence_id],
  ]);
});

const wrongKindFunctionEvidence = (mismatch: "operation" | "predicate") =>
  createEvidence(
    unknownTarget("not-observed"),
    { id: "fixture", name: "Fixture", version: "1" },
    {
      operation:
        mismatch === "operation" ? "inventory_artifact" : "analyze_function",
      predicateType:
        mismatch === "predicate" ? "rea.artifact-inventory" : "rea.analysis",
      parameters: {},
      result: {},
    },
  );

describe("function comparison MCP integration", () => {
  it("records linked comparison Evidence and its residual unknown", async () => {
    const session = createTestBinarySession(() => ({
      health: () => Promise.resolve(),
      execute: () => Promise.resolve(observed(null)),
      close: () => Promise.resolve(resultOk(null)),
    }));
    expect(session.recordEvidence(FUNCTION_COMPARISON_EXAMPLE.left).ok).toBe(
      true,
    );
    expect(session.recordEvidence(FUNCTION_COMPARISON_EXAMPLE.right).ok).toBe(
      true,
    );
    const { client } = await createApplicationMcpHarness({
      session,
      clientIdentity: { name: "function-comparison-test", version: "1" },
    });
    const result = await client.callTool({
      name: "compare_functions",
      arguments: {
        left: FUNCTION_COMPARISON_EXAMPLE.left,
        right: FUNCTION_COMPARISON_EXAMPLE.right,
      },
    });
    expect(result.isError).not.toBe(true);
    const leftId = FUNCTION_COMPARISON_EXAMPLE.left.evidence_id;
    const rightId = FUNCTION_COMPARISON_EXAMPLE.right.evidence_id;
    expect(result.structuredContent).toMatchObject({
      parameters: { left_evidence_id: leftId, right_evidence_id: rightId },
      normalized_result: {
        status: "changed",
        summary: { unchanged: 7, changed: 1, unknown: 0 },
      },
      evidence_id: expect.stringMatching(/^ev_[a-f0-9]{64}$/u),
    });
    expect(result.structuredContent).toMatchObject({
      normalized_result: {
        dimensions: Array.from({ length: 8 }, () =>
          expect.objectContaining({ evidence_links: [leftId, rightId] }),
        ),
      },
    });
    const comparison = parseEvidence(result.structuredContent);
    const unknowns = await client.callTool({
      name: "list_unknowns",
      arguments: { domain: "function-comparison" },
    });
    expect(unknowns.structuredContent).toMatchObject({
      result: {
        items: [
          expect.objectContaining({
            domain: "function-comparison",
            status: "contradicted",
            comparison_conclusion_scope: {
              comparison_evidence_id: comparison.evidence_id,
              dimensions: ["calls", "pseudocode"],
            },
            supporting_evidence_ids: [leftId, comparison.evidence_id],
            contradicting_evidence_ids: [rightId],
            recommended_probes: [
              expect.objectContaining({
                rationale:
                  "Capture complete dossiers for both functions under the same target context.",
              }),
            ],
          }),
        ],
      },
    });
  });
});

describe("function comparison input-kind diagnostics", () => {
  it.each([
    { side: "left", mismatch: "operation" },
    { side: "right", mismatch: "predicate" },
  ] as const)(
    "rejects inline $side Evidence with the wrong $mismatch as an input-selection error",
    async ({ side, mismatch }) => {
      const session = createTestBinarySession(() => {
        throw new Error("Wrong-kind function input must not launch a provider");
      });
      const harness = await createApplicationMcpHarness({ session });
      const wrong = wrongKindFunctionEvidence(mismatch);
      const good =
        FUNCTION_COMPARISON_EXAMPLE[side === "left" ? "right" : "left"];
      const result = await harness.client.callTool({
        name: "compare_functions",
        arguments:
          side === "left"
            ? { left: wrong, right: good }
            : { left: good, right: wrong },
      });
      expect(parseMcpToolError(result).error).toMatchObject({
        code: "invalid_request",
        category: "invalid_input",
        recovery: {
          kind: "inspect_input_contract",
          operation: "compare_functions",
        },
        details: {
          operation: "compare_functions",
          issues: [
            {
              path: [side],
              reason: "invalid_value",
              expected: {
                operation: "analyze_function",
                predicate_type: "rea.analysis",
              },
              observed: {
                operation: wrong.operation,
                predicate_type: wrong.predicate_type,
              },
            },
          ],
        },
      });
    },
  );

  it("names the retained wrong-kind Evidence side", async () => {
    const session = createTestBinarySession(() => {
      throw new Error("Wrong-kind retained input must not launch a provider");
    });
    const wrong = wrongKindFunctionEvidence("operation");
    expect(session.recordEvidence(wrong).ok).toBe(true);
    expect(session.recordEvidence(FUNCTION_COMPARISON_EXAMPLE.right).ok).toBe(
      true,
    );
    const harness = await createApplicationMcpHarness({ session });
    const result = await harness.client.callTool({
      name: "compare_functions",
      arguments: {
        left: { kind: "retained-evidence", evidence_id: wrong.evidence_id },
        right: {
          kind: "retained-evidence",
          evidence_id: FUNCTION_COMPARISON_EXAMPLE.right.evidence_id,
        },
      },
    });
    expect(parseMcpToolError(result).error).toMatchObject({
      code: "invalid_request",
      category: "invalid_input",
      details: {
        issues: [
          {
            path: ["left"],
            observed: { operation: "inventory_artifact" },
          },
        ],
      },
    });
    expect(session.exportEvidenceBundle().records).toHaveLength(2);
  });

  it("keeps tampered function Evidence an integrity failure", async () => {
    const session = createTestBinarySession(() => {
      throw new Error("Tampered function input must not launch a provider");
    });
    const harness = await createApplicationMcpHarness({ session });
    const tampered = {
      ...FUNCTION_COMPARISON_EXAMPLE.left,
      limitations: [
        ...FUNCTION_COMPARISON_EXAMPLE.left.limitations,
        "tampered",
      ],
    };
    const result = await harness.client.callTool({
      name: "compare_functions",
      arguments: { left: tampered, right: FUNCTION_COMPARISON_EXAMPLE.right },
    });
    expect(parseMcpToolError(result).error).toMatchObject({
      code: "evidence_integrity_mismatch",
      category: "integrity_mismatch",
      details: { side: "left", issue_path: ["evidence_id"] },
    });
  });
});

it.each([
  { status: "changed", expected: "fail" },
  { status: "unknown", expected: "unknown" },
  { status: "unchanged", expected: "unknown" },
] as const)(
  "checks the aggregate status of imported $status function comparisons",
  async ({ status, expected }) => {
    const left = FUNCTION_COMPARISON_EXAMPLE.left;
    const right =
      status === "changed"
        ? FUNCTION_COMPARISON_EXAMPLE.right
        : createEvidence(
            {
              path: "/fixture/function-right",
              sha256: "3".repeat(64),
              format: "mach-o",
            },
            status === "unknown"
              ? { ...left.provider, id: "other-provider" }
              : left.provider,
            {
              operation: left.operation,
              parameters: left.parameters,
              result: left.normalized_result,
              confidence: left.confidence,
              authority: left.authority,
              relationshipCoverage: { status: "complete" },
            },
          );
    const result = compareFunctions(
      functionSnapshotFixture(left),
      functionSnapshotFixture(right),
    );
    expect(result.status).toBe(status);
    const provider = {
      id: "rea-function-comparison",
      name: "REA function comparison",
      version: "1",
    };
    const observation = {
      operation: "compare_functions",
      predicateType: "rea.function-comparison",
      parameters: {
        left_evidence_id: left.evidence_id,
        right_evidence_id: right.evidence_id,
      },
      confidence: "derived" as const,
      authority: "analyst-inference" as const,
      evidenceLinks: [left.evidence_id, right.evidence_id],
    };
    const consistent = createEvidence(
      unknownTarget("derived-from-linked-evidence"),
      provider,
      {
        ...observation,
        result: result,
      },
    );
    const inconsistent =
      status === "unchanged"
        ? null
        : createEvidence(
            unknownTarget("derived-from-linked-evidence"),
            provider,
            {
              ...observation,
              result: { ...result, status: "unchanged" },
            },
          );
    const directory = await createTestTempDirectory("rea-function-status-");
    const path = join(directory, "bundle.json");
    await writeFile(
      path,
      JSON.stringify(
        createEvidenceBundle([
          left,
          right,
          consistent,
          ...(inconsistent === null ? [] : [inconsistent]),
        ]),
      ),
    );
    const session = createTestBinarySession(() => {
      throw new Error("Imported comparison must not launch a provider");
    });
    const harness = await createApplicationMcpHarness({ session });
    const imported = await harness.client.callTool({
      name: "import_evidence_bundle",
      arguments: { path },
    });
    expect(imported.isError).not.toBe(true);
    const verification = (evidence_id: string) =>
      harness.client.callTool({
        name: "verify_reconstruction",
        arguments: {
          specification: {
            name: "Function aggregate",
            claims: [
              {
                kind: "structural-function",
                claim_id: "overall",
                title: "Function agrees",
                comparison_evidence_id: evidence_id,
                dimension: "overall",
              },
            ],
          },
        },
      });
    if (inconsistent !== null) {
      const rejected = await verification(inconsistent.evidence_id);
      expect(parseMcpToolError(rejected).error).toMatchObject({
        code: "evidence_integrity_mismatch",
        details: { constraint: "status-matches-dimensions" },
      });
      expect(harness.session.evidenceById(inconsistent.evidence_id)).toEqual(
        inconsistent,
      );
    }
    const verified = await verification(consistent.evidence_id);
    expect(verified.isError).not.toBe(true);
    expect(
      parseEvidence(verified.structuredContent).normalized_result,
    ).toMatchObject({ status: expected });
    await harness.client.ping();
  },
);

describe("opt-in function comparison normalized views", () => {
  const relocationPair = () => {
    const left = FUNCTION_COMPARISON_EXAMPLE.left;
    const captured = left.normalized_result as {
      procedure: Record<string, unknown>;
    } & Record<string, unknown>;
    return [
      left,
      createEvidence(
        {
          path: "/tmp/function-relocated",
          sha256: "3".repeat(64),
          format: "mach-o",
        },
        left.provider,
        {
          operation: left.operation,
          parameters: left.parameters,
          result: {
            ...captured,
            procedure: {
              ...captured.procedure,
              address: "0x2000",
              name: "FUN_00401100",
            },
            basic_blocks: [{ start: "0x2000", end: "0x2001", successors: [] }],
          },
          confidence: left.confidence,
          authority: left.authority,
        },
      ),
    ] as const;
  };

  it("keeps the exact contract when the caller does not opt in", async () => {
    const [left, right] = relocationPair();
    const { client } = await createApplicationMcpHarness();
    const response = await client.callTool({
      name: "compare_functions",
      arguments: { left, right },
    });
    const evidence = parseEvidence(response.structuredContent);
    expect(evidence.normalized_result).not.toHaveProperty("normalized_views");
    expect(evidence.parameters).not.toHaveProperty("include_normalized_views");
  });

  it("returns labelled views that cite both Evidence records when requested", async () => {
    const [left, right] = relocationPair();
    const { client } = await createApplicationMcpHarness();
    const response = await client.callTool({
      name: "compare_functions",
      arguments: { left, right, include_normalized_views: true },
    });
    expect(response.isError).not.toBe(true);
    const exact = client.callTool({
      name: "compare_functions",
      arguments: { left, right },
    });
    const evidence = parseEvidence(response.structuredContent);
    const exactResult = sessionOutputSchemas.compare_functions.parse(
      (await exact).structuredContent,
    ).normalized_result;
    expect(evidence.parameters).toMatchObject({
      left_evidence_id: left.evidence_id,
      right_evidence_id: right.evidence_id,
      include_normalized_views: true,
    });
    expect(evidence.parameters).not.toHaveProperty(
      "max_named_symbol_code_units",
    );
    expect(evidence.normalized_result).toMatchObject({
      normalized_views: {
        policy: "rea-address-normalized-text-v1",
        views: [
          {
            dimension: "pseudocode_normalized",
            evidence_links: [left.evidence_id, right.evidence_id],
          },
          {
            dimension: "assembly_normalized",
            evidence_links: [left.evidence_id, right.evidence_id],
          },
        ],
      },
    });
    expect(
      (evidence.normalized_result as { dimensions: unknown }).dimensions,
    ).toEqual(exactResult.dimensions);
  });

  it("stops scanning normalized pseudocode after SDK cancellation", async () => {
    const tokenCount = 520;
    const addresses = Array.from(
      { length: tokenCount },
      (_, index) => `0x${(0x500000 + index).toString(16)}`,
    );
    const literals = new Set(addresses);
    const pseudocode = addresses
      .map((address) => `sum += ${address};`)
      .join("\n");
    const example = FUNCTION_COMPARISON_EXAMPLE.left;
    const dossier = functionDossierSchema.parse(example.normalized_result);
    const makeSource = (side: "a" | "b") =>
      createEvidence(
        {
          path: `/fixture/normalized-${side}.bin`,
          sha256: side.repeat(64),
          format: "mach-o",
        },
        example.provider,
        {
          operation: example.operation,
          parameters: example.parameters,
          result: { ...dossier, pseudocode },
          confidence: example.confidence,
          authority: example.authority,
        },
      );
    const left = makeSource("a");
    const right = makeSource("b");
    const { client, session } = await createApplicationMcpHarness();
    expect(session.recordEvidence(left).ok).toBe(true);
    expect(session.recordEvidence(right).ok).toBe(true);

    const request = {
      name: "compare_functions",
      arguments: {
        left: { kind: "retained-evidence", evidence_id: left.evidence_id },
        right: { kind: "retained-evidence", evidence_id: right.evidence_id },
        include_normalized_views: true,
      },
    };
    const controller = new AbortController();
    const parseAddress = comparisonTextParsing.parseAddress;
    let visited = 0;
    const parser = vi
      .spyOn(comparisonTextParsing, "parseAddress")
      .mockImplementation((address) => {
        if (literals.has(address)) {
          visited++;
          if (visited === 1) setImmediate(() => controller.abort());
        }
        return parseAddress(address);
      });
    const observed = observeToolCall(request.name, { kind: "none" });
    const serverSettlement = new Promise<never>(() => undefined);
    try {
      const outcome = await observeOutcome(
        client.callTool(request, { signal: controller.signal }),
      );
      await observed.settled(serverSettlement, "cancelled text normalization");
      expect(visited).toBeGreaterThan(0);
      expect(visited).toBeLessThan(tokenCount);
      expect(outcome.ok).toBe(false);
      await observed.cancelled(
        serverSettlement,
        "SDK normalization cancellation",
      );
      expect(observed.replies).toEqual([]);
      expect(session.recordsForAnalysis()).toEqual([left, right]);
      expect(session.listUnknowns({})).toEqual([]);
    } finally {
      controller.abort();
      observed.restore();
      parser.mockRestore();
    }

    await expect(client.ping()).resolves.toEqual({});
    const retry = await client.callTool(request);
    expect(retry.isError).not.toBe(true);
    expect(parseEvidence(retry.structuredContent)).toMatchObject({
      evidence_links: [left.evidence_id, right.evidence_id],
      normalized_result: {
        normalized_views: {
          views: expect.arrayContaining([
            expect.objectContaining({
              dimension: "pseudocode_normalized",
              status: "unchanged",
              masking: expect.objectContaining({
                left: expect.objectContaining({
                  visible_addresses: tokenCount,
                }),
                right: expect.objectContaining({
                  visible_addresses: tokenCount,
                }),
              }),
            }),
          ]),
        },
      },
    });
  });

  it("records a caller-set named-symbol allowance and requires the views for it", async () => {
    const [left, right] = relocationPair();
    const { client } = await createApplicationMcpHarness();
    const response = await client.callTool({
      name: "compare_functions",
      arguments: {
        left,
        right,
        include_normalized_views: true,
        max_named_symbol_code_units: 2_000_000,
      },
    });
    expect(
      response.isError,
      JSON.stringify(response.structuredContent),
    ).not.toBe(true);
    expect(parseEvidence(response.structuredContent).parameters).toMatchObject({
      include_normalized_views: true,
      max_named_symbol_code_units: 2_000_000,
    });
    const withoutViews = await client.callTool({
      name: "compare_functions",
      arguments: { left, right, max_named_symbol_code_units: 2_000_000 },
    });
    expect(withoutViews.isError).toBe(true);
    expect(JSON.stringify(withoutViews.content)).toContain(
      "set include_normalized_views to true",
    );
  });

  it("returns the same views for retained session references", async () => {
    const [left, right] = relocationPair();
    const { client, session } = await createApplicationMcpHarness();
    for (const evidence of [left, right]) {
      const recorded = session.recordEvidence(evidence);
      if (!recorded.ok) throw recorded.error;
    }
    const compare = async (inputs: object) => {
      const response = await client.callTool({
        name: "compare_functions",
        arguments: { ...inputs, include_normalized_views: true },
      });
      expect(
        response.isError,
        JSON.stringify(response.structuredContent),
      ).not.toBe(true);
      return parseEvidence(response.structuredContent);
    };
    const retained = await compare({
      left: { kind: "retained-evidence", evidence_id: left.evidence_id },
      right: { kind: "retained-evidence", evidence_id: right.evidence_id },
    });
    const inline = await compare({ left, right });
    expect(retained.parameters).toMatchObject({
      left_evidence_id: left.evidence_id,
      right_evidence_id: right.evidence_id,
      include_normalized_views: true,
    });
    expect(retained.normalized_result).toHaveProperty("normalized_views");
    expect(retained.normalized_result).toEqual(inline.normalized_result);
  });
});

describe("opt-in normalized view line-diff allowances", () => {
  it("records caller-set line-diff allowances and refuses them without the views or out of range", async () => {
    const { left, right } = FUNCTION_COMPARISON_EXAMPLE;
    const { client } = await createApplicationMcpHarness();
    const allowances = {
      max_normalized_diff_edits: 20_000,
      normalized_diff_timeout_ms: 250,
    };
    const response = await client.callTool({
      name: "compare_functions",
      arguments: { left, right, include_normalized_views: true, ...allowances },
    });
    expect(
      response.isError,
      JSON.stringify(response.structuredContent),
    ).not.toBe(true);
    expect(parseEvidence(response.structuredContent).parameters).toMatchObject({
      include_normalized_views: true,
      ...allowances,
    });
    const defaults = await client.callTool({
      name: "compare_functions",
      arguments: { left, right, include_normalized_views: true },
    });
    const defaultParameters = parseEvidence(
      defaults.structuredContent,
    ).parameters;
    for (const [parameter, value] of Object.entries(allowances)) {
      expect(defaultParameters).not.toHaveProperty(parameter);
      const withoutViews = await client.callTool({
        name: "compare_functions",
        arguments: { left, right, [parameter]: value },
      });
      expect(withoutViews.isError, parameter).toBe(true);
      expect(JSON.stringify(withoutViews.content)).toContain(
        `${parameter} bounds the normalized views; set include_normalized_views to true`,
      );
      const outOfRange = await client.callTool({
        name: "compare_functions",
        arguments: {
          left,
          right,
          include_normalized_views: true,
          [parameter]: 0,
        },
      });
      expect(outOfRange.isError, parameter).toBe(true);
    }
  });
});

it("advertises Swift literal coverage as a pair through the MCP SDK", async () => {
  const harness = await createApplicationMcpHarness();
  const tool = (await harness.client.listTools()).tools.find(
    ({ name }) => name === "analyze_function",
  );
  if (tool === undefined) throw new Error("Missing output schema");
  const validate = new Ajv2020({
    strict: false,
    validateFormats: false,
  }).compile(canonicalOutputSchema(tool.name) as AnySchema);
  const original = FUNCTION_COMPARISON_EXAMPLE.left;
  for (const [literals, omissions, valid] of [
    [false, false, true],
    [true, true, true],
    [true, false, false],
    [false, true, false],
  ] as const) {
    const dossier = {
      ...functionDossierSchema.parse(original.normalized_result),
      ...(literals ? { swift_string_literals: [] } : {}),
      ...(omissions ? { swift_string_literal_omissions: [] } : {}),
    };
    const evidence = { ...original, normalized_result: dossier };
    expect(functionDossierSchema.safeParse(dossier).success).toBe(valid);
    expect(validate(evidence), JSON.stringify(validate.errors)).toBe(valid);
  }
});
