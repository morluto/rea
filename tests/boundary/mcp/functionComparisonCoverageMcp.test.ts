import { fileIdentity } from "../../fixtures/evidenceSubject.js";
import { canonicalOutputSchema } from "../../fixtures/canonicalOutputSchema.js";
import { Ajv2020 } from "ajv/dist/2020.js";
import { expect, it } from "vitest";

import { DISCOVER_TOOLS } from "../../../src/contracts/catalog/catalogDiscovery.js";
import { FUNCTION_COMPARISON_EXAMPLE } from "../../../src/contracts/functionComparisonExample.js";
import {
  createEvidence,
  parseEvidence,
  evidenceSubjectInput,
} from "../../../src/domain/evidence.js";
import { functionDossierSchema } from "../../../src/domain/native/functionDossier.js";
import { jsonValueSchema } from "../../../src/domain/jsonValue.js";
import { createTestBinarySession } from "../../fixtures/binarySession.js";
import { createApplicationMcpHarness } from "../../fixtures/applicationMcpHarness.js";
import type { RelationshipCoverage } from "../../../src/domain/relationshipCoverage.js";
import { functionComparisonResultSchema } from "../../../src/domain/functionComparisonSchemas.js";

it("explains cross-file name matches in the comparison search preview", async () => {
  const { client } = await createApplicationMcpHarness({
    serverOptions: {
      environment: { REA_MCP_TOOL_CATALOG_PROFILE: "hot-cold" },
    },
  });
  const preview = await client.callTool({
    name: "discover_tools",
    arguments: { query: "compare_functions", load: false },
  });
  const { tools } = DISCOVER_TOOLS.outputSchema.parse(
    preview.structuredContent,
  );
  const comparison = tools.find(({ name }) => name === "compare_functions");
  expect(comparison?.description).toContain(
    "Across files, calls and references can match by procedure name even when addresses differ. Check the linked records for addresses and compare bytes separately.",
  );
});

const sourceWithCoverage = (
  template: typeof FUNCTION_COMPARISON_EXAMPLE.left,
  observation: string,
  result: typeof template.normalized_result,
  relationshipCoverage: RelationshipCoverage,
) => {
  return createEvidence(
    {
      path: `${template.subject.local_path}/${observation}`,
      sha256: fileIdentity(template.subject).sha256,
      format: fileIdentity(template.subject).format,
    },
    template.provider,
    {
      operation: "analyze_function",
      parameters: { ...template.parameters, observation },
      result,
      confidence: template.confidence,
      authority: template.authority,
      relationshipCoverage,
    },
  );
};

const expectAdvertisedComparisonSchema = async (
  client: Awaited<ReturnType<typeof createApplicationMcpHarness>>["client"],
  payload: unknown,
) => {
  const advertised = (await client.listTools()).tools.find(
    ({ name }) => name === "compare_functions",
  );
  if (advertised === undefined)
    throw new Error("compare_functions did not advertise its output schema");
  const outputSchema: Record<string, unknown> = canonicalOutputSchema(
    advertised.name,
  );
  const validator = new Ajv2020({ strict: false, validateFormats: false });
  expect(validator.validateSchema(outputSchema)).toBe(true);
  const validate = validator.compile(outputSchema);
  expect(validate(payload), JSON.stringify(validate.errors)).toBe(true);
};

const expectDiscoveryConsumers = async (
  client: Awaited<ReturnType<typeof createApplicationMcpHarness>>["client"],
  comparison: ReturnType<typeof parseEvidence>,
  label: "partial" | "unreported" | "complete",
) => {
  const unknowns = await client.callTool({
    name: "list_unknowns",
    arguments: { domain: "function-comparison" },
  });
  expect(unknowns.isError).not.toBe(true);
  const unknownItems = (
    unknowns.structuredContent as { result: { items: unknown[] } }
  ).result.items;
  if (label === "complete") expect(unknownItems).toHaveLength(0);
  else
    expect(unknownItems).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          comparison_conclusion_scope: expect.objectContaining({
            comparison_evidence_id: comparison.evidence_id,
            dimensions: expect.arrayContaining(["calls"]),
          }),
        }),
      ]),
    );
  const changed = await client.callTool({
    name: "find_changed_behavior",
    arguments: { comparisons: [comparison] },
  });
  expect(changed.isError, JSON.stringify(changed.structuredContent)).not.toBe(
    true,
  );
  const changedEvidence = parseEvidence(changed.structuredContent);
  const findings = (
    changedEvidence.normalized_result as { findings: { items: unknown[] } }
  ).findings.items;
  if (label === "complete") expect(findings).toHaveLength(0);
  else
    expect(findings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          dimension: "calls",
          classification: "unresolved_branch",
        }),
      ]),
    );
};

const expectHistoricalDiscovery = async (
  session: ReturnType<typeof createTestBinarySession>,
  client: Awaited<ReturnType<typeof createApplicationMcpHarness>>["client"],
  comparison: ReturnType<typeof parseEvidence>,
) => {
  const current = functionComparisonResultSchema.parse(
    comparison.normalized_result,
  );
  const historical = createEvidence(
    evidenceSubjectInput(comparison.subject),
    comparison.provider,
    {
      predicateType: comparison.predicate_type,
      operation: comparison.operation,
      parameters: comparison.parameters,
      result: {
        ...current,
        dimensions: current.dimensions.map((dimension) => {
          if (dimension.dimension !== "calls") return dimension;
          const { discovery_status: _discovery, ...historicalDimension } =
            dimension;
          return { ...historicalDimension, limitations: [] };
        }),
      },
      confidence: comparison.confidence,
      authority: comparison.authority,
      limitations: comparison.limitations,
      evidenceLinks: comparison.evidence_links,
    },
  );
  expect(session.recordEvidence(historical).ok).toBe(true);
  const prior = await verify(
    (name, arguments_) => client.callTool({ name, arguments: arguments_ }),
    historical,
    ["calls"],
  );
  expect(prior.normalized_result).toMatchObject({
    claims: {
      items: [{ status: "unknown", observed_status: "unchanged" }],
    },
  });
  const historicalChanged = await client.callTool({
    name: "find_changed_behavior",
    arguments: { comparisons: [historical] },
  });
  expect(historicalChanged.isError).not.toBe(true);
  expect(
    parseEvidence(historicalChanged.structuredContent).normalized_result,
  ).toMatchObject({
    findings: {
      items: expect.arrayContaining([
        expect.objectContaining({
          dimension: "calls",
          classification: "unresolved_branch",
        }),
      ]),
    },
  });
  expect(session.evidenceById(historical.evidence_id)).toEqual(historical);
};

it.each(["complete", "partial"] as const)(
  "retains %s discovery when a call facet is unavailable",
  async (discoveryStatus) => {
    const session = createTestBinarySession(() => {
      throw new Error("offline comparison must not launch a provider");
    });
    const { client } = await createApplicationMcpHarness({ session });
    const original = functionDossierSchema.parse(
      FUNCTION_COMPARISON_EXAMPLE.left.normalized_result,
    );
    const unavailable = {
      ...original,
      facet_availability: {
        ...original.facet_availability,
        callers: { available: false as const, reason: "Read unavailable." },
      },
    };
    const coverage: RelationshipCoverage = {
      status: "complete",
      discovery: {
        callers: { status: "complete" },
        callees:
          discoveryStatus === "complete"
            ? { status: "complete" }
            : { status: "partial", reason: "Some bodies unclassified." },
      },
    };
    const left = sourceWithCoverage(
      FUNCTION_COMPARISON_EXAMPLE.left,
      "facet-left",
      unavailable,
      coverage,
    );
    const right = sourceWithCoverage(
      FUNCTION_COMPARISON_EXAMPLE.right,
      "facet-right",
      original,
      coverage,
    );
    const compared = await client.callTool({
      name: "compare_functions",
      arguments: { left, right },
    });
    expect(compared.isError).not.toBe(true);
    const comparison = parseEvidence(compared.structuredContent);
    expect(comparison.normalized_result).toMatchObject({
      dimensions: expect.arrayContaining([
        expect.objectContaining({
          dimension: "calls",
          status: "unknown",
          discovery_status: discoveryStatus,
          limitations: expect.arrayContaining([
            "Left: callers: Read unavailable.",
          ]),
        }),
      ]),
    });
    const changed = await client.callTool({
      name: "find_changed_behavior",
      arguments: { comparisons: [comparison] },
    });
    expect(changed.isError).not.toBe(true);
    const findings = (
      parseEvidence(changed.structuredContent).normalized_result as {
        findings: {
          items: Array<{ dimension: string; limitations: string[] }>;
        };
      }
    ).findings.items;
    const calls = findings.find((finding) => finding.dimension === "calls");
    expect(calls).toBeDefined();
    expect(calls?.limitations).not.toContain(
      "Static call discovery coverage was not recorded in the comparison.",
    );
  },
);

it.each(["compact"] as const)(
  "qualifies observed calls and verifies discovery independently (%s)",
  async (profile) => {
    for (const [label, coverage, status] of [
      [
        "partial",
        {
          status: "complete",
          discovery: {
            callers: { status: "complete" },
            callees: {
              status: "partial",
              reason: "The fixture body is classified as data.",
            },
          },
        },
        "unknown",
      ],
      ["unreported", { status: "complete" }, "unknown"],
      [
        "complete",
        {
          status: "complete",
          discovery: {
            callers: { status: "complete" },
            callees: { status: "complete" },
          },
        },
        "pass",
      ],
    ] as const) {
      const session = createTestBinarySession(() => {
        throw new Error("offline comparison must not launch a provider");
      });
      const { client } = await createApplicationMcpHarness({
        session,
        serverOptions: {
          environment: { REA_MCP_OUTPUT_SCHEMA_PROFILE: profile },
        },
      });
      const left = sourceWithCoverage(
        FUNCTION_COMPARISON_EXAMPLE.left,
        `${label}-left`,
        FUNCTION_COMPARISON_EXAMPLE.left.normalized_result,
        coverage,
      );
      const right = sourceWithCoverage(
        FUNCTION_COMPARISON_EXAMPLE.right,
        `${label}-right`,
        FUNCTION_COMPARISON_EXAMPLE.left.normalized_result,
        coverage,
      );
      const compared = await client.callTool({
        name: "compare_functions",
        arguments: { left, right },
      });
      if (compared.isError) throw new Error(JSON.stringify(compared));
      const comparison = parseEvidence(compared.structuredContent);
      if (label === "partial")
        await expectAdvertisedComparisonSchema(
          client,
          compared.structuredContent,
        );
      expect(comparison.normalized_result).toMatchObject({
        dimensions: expect.arrayContaining([
          expect.objectContaining({
            dimension: "calls",
            status: "unchanged",
            ...(label === "partial"
              ? {
                  limitations: expect.arrayContaining([
                    expect.stringContaining(
                      "The fixture body is classified as data.",
                    ),
                  ]),
                }
              : {}),
          }),
        ]),
      });
      await expectDiscoveryConsumers(client, comparison, label);
      const result = await verify(
        (name, arguments_) => client.callTool({ name, arguments: arguments_ }),
        comparison,
        ["calls"],
      );
      expect(result.normalized_result).toMatchObject({
        claims: {
          items: [
            {
              claim_id: "calls",
              status,
              observed_status: "unchanged",
              ...(label === "partial"
                ? {
                    limitations: expect.arrayContaining([
                      expect.stringContaining(
                        "The fixture body is classified as data.",
                      ),
                    ]),
                  }
                : {}),
            },
          ],
        },
      });
      if (label === "unreported")
        await expectHistoricalDiscovery(session, client, comparison);
    }
  },
);

const verify = async (
  call: (
    name: string,
    arguments_: Record<string, unknown>,
  ) => Promise<{
    readonly isError?: boolean | undefined;
    readonly structuredContent?: unknown | undefined;
  }>,
  comparison: ReturnType<typeof parseEvidence>,
  dimensions: readonly ("calls" | "overall" | "pseudocode")[],
) => {
  const response = await call("verify_reconstruction", {
    specification: {
      name: "Function call coverage verification",
      claims: dimensions.map((dimension) => ({
        kind: "structural-function",
        claim_id: dimension,
        title: `Check ${dimension}`,
        comparison_evidence_id: comparison.evidence_id,
        dimension,
      })),
    },
  });
  expect(response.isError, JSON.stringify(response.structuredContent)).not.toBe(
    true,
  );
  return parseEvidence(response.structuredContent);
};

it("keeps an observed call-set difference without claiming a verified difference", async () => {
  const session = createTestBinarySession(() => {
    throw new Error("offline comparison must not launch a provider");
  });
  const { client } = await createApplicationMcpHarness({ session });
  const original = functionDossierSchema.parse(
    FUNCTION_COMPARISON_EXAMPLE.left.normalized_result,
  );
  const coverage: RelationshipCoverage = {
    status: "complete",
    discovery: {
      callers: { status: "complete" },
      callees: { status: "partial", reason: "Not all bodies were classified." },
    },
  };
  const left = sourceWithCoverage(
    FUNCTION_COMPARISON_EXAMPLE.left,
    "difference-left",
    jsonValueSchema.parse({ ...original, callees: [] }),
    coverage,
  );
  const {
    signature: _signature,
    locals: _locals,
    ...helper
  } = original.procedure;
  const right = sourceWithCoverage(
    FUNCTION_COMPARISON_EXAMPLE.right,
    "difference-right",
    jsonValueSchema.parse({
      ...original,
      callees: [{ ...helper, address: "0x2000", name: "helper" }],
    }),
    coverage,
  );
  const response = await client.callTool({
    name: "compare_functions",
    arguments: { left, right },
  });
  if (response.isError) throw new Error(JSON.stringify(response));
  const comparison = parseEvidence(response.structuredContent);
  expect(comparison.normalized_result).toMatchObject({
    dimensions: expect.arrayContaining([
      expect.objectContaining({
        dimension: "calls",
        status: "changed",
        limitations: expect.arrayContaining([
          expect.stringContaining("Not all bodies were classified."),
        ]),
      }),
    ]),
  });
  const changed = await client.callTool({
    name: "find_changed_behavior",
    arguments: { comparisons: [comparison] },
  });
  expect(changed.isError).not.toBe(true);
  expect(
    parseEvidence(changed.structuredContent).normalized_result,
  ).toMatchObject({
    findings: {
      items: expect.arrayContaining([
        expect.objectContaining({
          dimension: "calls",
          classification: "derived_relationship",
        }),
        expect.objectContaining({
          dimension: "calls",
          classification: "unresolved_branch",
        }),
      ]),
    },
  });
  const result = await verify(
    (name, arguments_) => client.callTool({ name, arguments: arguments_ }),
    comparison,
    ["calls"],
  );
  expect(result.normalized_result).toMatchObject({
    claims: { items: [{ status: "unknown", observed_status: "changed" }] },
  });
});

const assertChangedDespiteUnknownCalls = async (
  call: Parameters<typeof verify>[0],
  left: ReturnType<typeof parseEvidence>,
): Promise<void> => {
  const changedRight = sourceWithCoverage(
    FUNCTION_COMPARISON_EXAMPLE.right,
    "coverage-changed-right",
    jsonValueSchema.parse({
      ...functionDossierSchema.parse(
        FUNCTION_COMPARISON_EXAMPLE.right.normalized_result,
      ),
      pseudocode: "return 1;",
    }),
    {
      status: "unknown",
      reason: "Call graph unavailable.",
      limited_directions: ["callers", "callees"],
    },
  );
  const changed = await call("compare_functions", {
    left,
    right: changedRight,
  });
  expect(changed.isError, JSON.stringify(changed.structuredContent)).not.toBe(
    true,
  );
  const changedComparison = parseEvidence(changed.structuredContent);
  expect(changedComparison.normalized_result).toMatchObject({
    status: "changed",
    dimensions: expect.arrayContaining([
      expect.objectContaining({ dimension: "calls", status: "unknown" }),
      expect.objectContaining({ dimension: "pseudocode", status: "changed" }),
    ]),
  });
  const verification = await verify(call, changedComparison, ["overall"]);
  expect(verification.normalized_result).toMatchObject({
    status: "fail",
    summary: { total: 1, passed: 0, failed: 1, unknown: 0 },
    claims: {
      items: [
        expect.objectContaining({
          claim_id: "overall",
          status: "fail",
          observed_status: "changed",
        }),
      ],
    },
  });
};

it("keeps incomplete calls unknown through public comparison and verification while preserving confirmed changes", async () => {
  const session = createTestBinarySession(() => {
    throw new Error("Function comparison must not launch a provider");
  });
  const { client } = await createApplicationMcpHarness({
    session,
    clientIdentity: { name: "function-coverage-test", version: "1" },
    serverOptions: {
      environment: {
        ...process.env,
        REA_MCP_MAX_INPUT_ELEMENTS: process.env.REA_MCP_MAX_INPUT_ELEMENTS,
      },
    },
  });
  const left = sourceWithCoverage(
    FUNCTION_COMPARISON_EXAMPLE.left,
    "coverage-left",
    FUNCTION_COMPARISON_EXAMPLE.left.normalized_result,
    { status: "complete" },
  );
  const right = sourceWithCoverage(
    FUNCTION_COMPARISON_EXAMPLE.right,
    "coverage-right",
    FUNCTION_COMPARISON_EXAMPLE.left.normalized_result,
    {
      status: "unknown",
      reason: "Call graph unavailable.",
      limited_directions: ["callers", "callees"],
    },
  );
  expect(left.subject.identity.kind).toBe("file");
  expect(right.subject.identity.kind).toBe("file");
  const compared = await client.callTool({
    name: "compare_functions",
    arguments: { left, right },
  });
  expect(compared.isError, JSON.stringify(compared.structuredContent)).not.toBe(
    true,
  );
  const comparison = parseEvidence(compared.structuredContent);
  expect(session.evidenceById(left.evidence_id)?.subject).toEqual(
    expect.any(Object),
  );
  expect(session.evidenceById(right.evidence_id)?.subject).toEqual(
    expect.any(Object),
  );
  expect(comparison.normalized_result).toMatchObject({
    status: "unknown",
    summary: { unchanged: 7, changed: 0, unknown: 1 },
    dimensions: expect.arrayContaining([
      expect.objectContaining({
        dimension: "calls",
        status: "unknown",
        conclusion_kind: "unresolved_branch",
        left_count: 0,
        right_count: 0,
        limitations: expect.arrayContaining([
          "Right: Call graph unavailable.",
          "Left: Static direct-call discovery is not established for callers and callees.",
          "Right: Static direct-call discovery is not established for callers and callees.",
        ]),
        evidence_links: [left.evidence_id, right.evidence_id],
      }),
    ]),
  });
  expect(comparison.evidence_links).toEqual(
    expect.arrayContaining([left.evidence_id, right.evidence_id]),
  );

  const unknowns = await client.callTool({
    name: "list_unknowns",
    arguments: { domain: "function-comparison" },
  });
  expect(unknowns.isError).not.toBe(true);
  expect(unknowns.structuredContent).toMatchObject({
    result: {
      items: [
        expect.objectContaining({
          domain: "function-comparison",
          status: "open",
          supporting_evidence_ids: expect.arrayContaining([
            left.evidence_id,
            right.evidence_id,
          ]),
        }),
      ],
    },
  });

  const verification = await verify(
    async (name, arguments_) =>
      client.callTool({ name, arguments: arguments_ }),
    comparison,
    ["calls", "overall", "pseudocode"],
  );
  expect(verification.normalized_result).toMatchObject({
    status: "unknown",
    summary: { total: 3, passed: 1, failed: 0, unknown: 2 },
    claims: {
      items: expect.arrayContaining([
        expect.objectContaining({
          claim_id: "calls",
          status: "unknown",
          observed_status: "unknown",
        }),
        expect.objectContaining({
          claim_id: "overall",
          status: "unknown",
          observed_status: "unknown",
        }),
        expect.objectContaining({
          claim_id: "pseudocode",
          status: "pass",
          observed_status: "unchanged",
        }),
      ]),
    },
  });

  await assertChangedDespiteUnknownCalls(
    async (name, arguments_) =>
      client.callTool({ name, arguments: arguments_ }),
    left,
  );
});
