import { canonicalOutputSchema } from "../../fixtures/canonicalOutputSchema.js";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { McpServer } from "@modelcontextprotocol/server";
import { expect, it, onTestFinished } from "vitest";
import { Ajv2020 } from "ajv/dist/2020.js";
import { SESSION_TOOL_CONTRACTS } from "../../../src/contracts/sessionToolContracts.js";
import { toolRegistrationOptions } from "../../../src/server/toolRegistrationOptions.js";

import { createFunctionCoordinateContext } from "../../../src/domain/native/functionCoordinateContext.js";
import { FUNCTION_COMPARISON_EXAMPLE } from "../../../src/contracts/functionComparisonExample.js";
import { functionProcedureFixture as procedure } from "../../../src/domain/functionDossierEvidence.fixture.js";
import { createAnalysisProfile } from "../../../src/domain/analysisProfile.js";
import { createEvidence, parseEvidence } from "../../../src/domain/evidence.js";
import { functionComparisonResultSchema } from "../../../src/domain/functionComparisonSchemas.js";
import { functionDossierSchema } from "../../../src/domain/native/functionDossier.js";

import { reconstructionVerificationResultSchema } from "../../../src/domain/reconstructionVerificationSchemas.js";
import { createApplicationMcpHarness } from "../../fixtures/applicationMcpHarness.js";
import { createTestBinarySession } from "../../fixtures/binarySession.js";
import { createMcpSchemaValidation } from "../../fixtures/mcpSchemaValidation.js";

const example = FUNCTION_COMPARISON_EXAMPLE.left;
const dossier = functionDossierSchema.parse(example.normalized_result);
const provider = { ...example.provider, version: "1" };
const mapping = {
  loader: "auto-from-header",
  language_id: "auto-from-header",
  compiler_spec_id: "auto-default",
  load_segment: null,
  address_coordinates: null,
  entry_point: null,
};
const profile = createAnalysisProfile(provider, {
  architecture: "arm64",
  ...mapping,
  function_coordinate_context: createFunctionCoordinateContext(mapping),
});
type Reference = (typeof dossier.outgoing_references)[number];

const createHarness = () =>
  createApplicationMcpHarness({
    session: createTestBinarySession(() => {
      throw new Error("Function comparison must not launch a provider");
    }),
  });

const call = (sourceAddress: string, targetAddress: string): Reference => ({
  source_address: sourceAddress,
  target_address: targetAddress,
  source_procedure: procedure(sourceAddress, "worker"),
  target_procedure: procedure(targetAddress, "helper"),
  kind: {
    available: true,
    provenance: "controlled-reference-fact",
    type: "UNCONDITIONAL_CALL",
    flow: true,
    call: true,
    jump: false,
    data: false,
    read: false,
    write: false,
    indirect: false,
    computed: false,
    conditional: false,
    terminal: false,
    primary: true,
    operand_index: 0,
    external: false,
  },
});

const evidence = (
  id: string,
  digest: string,
  entry: Partial<typeof dossier.procedure>,
  targets: readonly string[] = [],
) =>
  createEvidence(
    {
      path: `/fixture/function-reference/${id}`,
      sha256: digest.repeat(64),
      format: "mach-o",
      architecture: "arm64",
    },
    provider,
    {
      operation: "analyze_function",
      analysisProfile: profile,
      parameters: { ...example.parameters, observation: id },
      result: {
        ...dossier,
        procedure: { ...dossier.procedure, ...entry },
        callees: targets.map((target) => procedure(target, "helper")),
        callers: [],
        incoming_references: [],
        outgoing_references: targets.map((target) =>
          call(entry.address ?? dossier.procedure.address, target),
        ),
      },
      confidence: "derived",
      authority: "shipped-artifact",
      relationshipCoverage: {
        status: "complete",
        discovery: {
          callers: { status: "complete" },
          callees: { status: "complete" },
        },
      },
    },
  );

const compare = async (
  client: Client,
  left: ReturnType<typeof evidence>,
  right: ReturnType<typeof evidence>,
) => {
  const response = await client.callTool({
    name: "compare_functions",
    arguments: { left, right },
  });
  expect(
    response.isError,
    JSON.stringify({
      content: response.content,
      structured: response.structuredContent,
    }),
  ).not.toBe(true);
  const resultEvidence = parseEvidence(response.structuredContent);
  expect(resultEvidence.operation).toBe("compare_functions");
  expect(resultEvidence.evidence_links).toEqual(
    expect.arrayContaining([left.evidence_id, right.evidence_id]),
  );
  return {
    evidence: resultEvidence,
    result: functionComparisonResultSchema.parse(
      resultEvidence.normalized_result,
    ),
  };
};

const verifyDimension = async (
  client: Client,
  comparisonEvidenceId: string,
  dimension: "references" | "calls",
  {
    status: observedStatus,
    verification: status,
  }: {
    readonly status: "unchanged" | "changed" | "unknown";
    readonly verification: "pass" | "fail" | "unknown";
  },
) => {
  const claimId = `${dimension}-${comparisonEvidenceId}`;
  const response = await client.callTool({
    name: "verify_reconstruction",
    arguments: {
      specification: {
        name: `Reference identity check ${comparisonEvidenceId}`,
        claims: [
          {
            kind: "structural-function",
            claim_id: claimId,
            title: `${dimension} facts agree`,
            comparison_evidence_id: comparisonEvidenceId,
            dimension,
          },
        ],
      },
    },
  });
  expect(response.isError, JSON.stringify(response.content)).not.toBe(true);
  const verification = reconstructionVerificationResultSchema.parse(
    parseEvidence(response.structuredContent).normalized_result,
  );
  expect.soft(verification).toMatchObject({
    status,
    summary: {
      total: 1,
      passed: status === "pass" ? 1 : 0,
      failed: status === "fail" ? 1 : 0,
      unknown: status === "unknown" ? 1 : 0,
    },
    claims: {
      items: [
        expect.objectContaining({
          claim_id: claimId,
          status,
          observed_status: observedStatus,
        }),
      ],
    },
  });
};

it("preserves call endpoint identity through public comparisons and selected reconstruction claims", async () => {
  const { client, session } = await createHarness();
  const observedCalls = (
    id: string,
    digest: string,
    entry: string,
    targets: readonly string[],
  ) => evidence(id, digest, { address: entry, name: "worker" }, targets);
  const original = observedCalls("original-calls", "1", "0x1000", [
    "ram:0x2000",
  ]);
  const cases = [
    {
      left: original,
      right: original,
      status: "unchanged",
      verification: "unknown",
    },
    {
      left: original,
      right: observedCalls("distinct-helpers", "1", "0x1100", ["ram:0x3000"]),
      status: "changed",
      verification: "fail",
    },
    {
      left: original,
      right: observedCalls("cross-build-helper", "2", "0x1100", ["ram:0x3000"]),
      status: "unchanged",
      verification: "pass",
    },
    {
      left: observedCalls("duplicate-helpers-left", "3", "0x1000", [
        "0x2000",
        "0x3000",
      ]),
      right: observedCalls("duplicate-helpers-right", "4", "0x1100", [
        "0x4000",
        "0x5000",
      ]),
      status: "unknown",
      verification: "unknown",
    },
  ] as const;
  for (const test of cases) {
    const compared = await compare(client, test.left, test.right);
    expect(
      compared.result.dimensions.find((value) => value.dimension === "calls"),
    ).toMatchObject({
      status: test.status,
      evidence_links: [test.left.evidence_id, test.right.evidence_id],
    });
    for (const dimension of ["calls", "references"] as const)
      await verifyDimension(
        client,
        compared.evidence.evidence_id,
        dimension,
        test,
      );
    for (const source of [test.left, test.right])
      expect(
        session.evidenceById(source.evidence_id)?.normalized_result,
      ).toEqual(source.normalized_result);
  }
});

it("distinguishes same-entry renames from different entries through retained MCP Evidence", async () => {
  const harness = await createHarness();
  const left = evidence("before-rename", "a", {
    address: "0x1000",
    name: "evaluate",
  });
  const right = evidence("after-rename", "a", {
    address: "0x01000",
    name: "renamed_evaluate",
    symbol: {
      ...procedure("0x1000", "evaluate").symbol,
      source: "user_defined",
    },
  });
  const first = await compare(harness.client, left, right);
  expect(first.result.function_match).toMatchObject({
    status: "matched",
    method: "same-entry",
    entry_address: "0x1000",
    left_name: "evaluate",
    right_name: "renamed_evaluate",
  });
  expect(
    first.result.dimensions.find(({ dimension }) => dimension === "identity"),
  ).toMatchObject({ status: "changed" });
  const repeated = await harness.client.callTool({
    name: "compare_functions",
    arguments: {
      left: { kind: "retained-evidence", evidence_id: left.evidence_id },
      right: { kind: "retained-evidence", evidence_id: right.evidence_id },
    },
  });
  expect(repeated.isError).not.toBe(true);
  expect(parseEvidence(repeated.structuredContent).normalized_result).toEqual(
    first.result,
  );
  const contract = SESSION_TOOL_CONTRACTS.find(
    ({ name }) => name === "compare_functions",
  );
  if (contract === undefined)
    throw new Error("compare_functions contract is missing");
  const schemaServer = new McpServer({
    name: "comparison-schema",
    version: "1",
  });
  const schemaClient = new Client(
    { name: "comparison-schema", version: "1" },
    { jsonSchemaValidator: createMcpSchemaValidation() },
  );
  const [clientTransport, serverTransport] =
    InMemoryTransport.createLinkedPair();
  onTestFinished(async () => {
    await schemaClient.close();
    await schemaServer.close();
  });
  schemaServer.registerTool(
    contract.name,
    toolRegistrationOptions(contract),
    async () => ({
      content: [],
      structuredContent: repeated.structuredContent,
    }),
  );
  await schemaServer.connect(serverTransport);
  await schemaClient.connect(clientTransport);
  const advertised = (await schemaClient.listTools()).tools.find(
    ({ name }) => name === "compare_functions",
  );
  if (advertised === undefined)
    throw new Error("compare_functions output schema is missing");
  const outputSchema = canonicalOutputSchema(advertised.name);
  const ajv = new Ajv2020({ strict: false, validateFormats: false });
  expect(ajv.validateSchema(outputSchema)).toBe(true);
  const validate = ajv.compile(outputSchema);
  expect(
    validate(repeated.structuredContent),
    JSON.stringify(validate.errors),
  ).toBe(true);
  const sdkResult = await schemaClient.callTool({
    name: contract.name,
    arguments: {
      left: { kind: "retained-evidence", evidence_id: left.evidence_id },
      right: { kind: "retained-evidence", evidence_id: right.evidence_id },
    },
  });
  expect(sdkResult.structuredContent).toEqual(repeated.structuredContent);
  expect(
    validate({
      ...first.evidence,
      normalized_result: {
        ...first.result,
        function_match: {
          status: "matched",
          method: "same-entry",
          left_name: "evaluate",
          right_name: "renamed_evaluate",
        },
      },
    }),
  ).toBe(false);
  const different = evidence("distinct-entry", "a", {
    address: "0x2000",
    name: "evaluate",
  });
  expect(
    (await compare(harness.client, left, different)).result.function_match,
  ).toMatchObject({ status: "mismatched", method: "explicit" });
});
