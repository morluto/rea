import { unknownTarget } from "../../../src/domain/targetIdentity.js";
import { STDIO_DEFAULT_MAX_BUFFER_SIZE } from "@modelcontextprotocol/server";
import { expect, it, onTestFinished } from "vitest";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createTestProviderRouter } from "../../fixtures/binarySession.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { parseMcpToolError } from "../../fixtures/mcpToolError.js";
import { BinarySession } from "../../../src/application/binary/BinarySession.js";
import { InvestigationRecords } from "../../../src/application/investigation/InvestigationRecords.js";
import { createAnalysisExecution } from "../../../src/ports/AnalysisProvider.js";
import { createAnalysisExecutionEvidence } from "../../../src/domain/analysisObservation.js";
import { UNRETAINED_EVIDENCE_EXPORT_GUIDANCE } from "../../../src/domain/analysisErrorPresentation.js";
import { createEvidence, type Evidence } from "../../../src/domain/evidence.js";
import { safeParseEvidence } from "../../../src/domain/evidenceValidation.js";
import { ok } from "../../../src/domain/result.js";
import { createServer } from "../../../src/server/createServer.js";
import { connectFixtureClient } from "../../support/mcp/mcpFixture.js";

const IDENTITY = { id: "fixture", name: "Fixture", version: "1" };
const CALL = {
  name: "address_name",
  arguments: { document: "fixture", address: "0x100" },
};

const sourceEvidence = (result: string) =>
  createEvidence(
    unknownTarget("not-observed"),
    IDENTITY,
    { operation: "health", parameters: {}, result },
    { immutable: true },
  );

const openPublicationSession = async (
  result: string,
  sources: readonly Evidence[],
  limits: ConstructorParameters<typeof InvestigationRecords>[0],
  environment: NodeJS.ProcessEnv = process.env,
) => {
  const path = join(
    await createTestTempDirectory("rea-source-publication-"),
    "fixture.com",
  );
  await writeFile(path, Buffer.from([0xb8, 0, 0x4c, 0xcd, 0x21]));
  const execution = createAnalysisExecution(result, IDENTITY, {
    sourceEvidence: sources,
  });
  const router = createTestProviderRouter(() => ({
    execute: async () => ok(execution),
    close: async () => ok(null),
  }));
  const records = new InvestigationRecords(limits);
  const session = new BinarySession(router, records);
  const resources: Array<{ close(): Promise<void> }> = [];
  onTestFinished(async () => {
    for (const resource of resources) await resource.close();
    await session.close();
  });
  const client = await connectFixtureClient(
    createServer({ kind: "session", session }, { environment }),
    { name: "source-publication", version: "1" },
    resources,
  );
  const opened = await client.callTool({
    name: "open_binary",
    arguments: { path, format: "dos-com" },
  });
  expect(opened.isError).not.toBe(true);
  const refusedCall = async () => {
    const response = await client.callTool(CALL, { timeout: 120_000 });
    expect(response.isError).toBe(true);
    return parseMcpToolError(response).error;
  };
  return { client, execution, path, records, refusedCall, session };
};

const HEADROOM_OMISSION = {
  code: "resource_constraint",
  details: {
    completed_observation_omitted: {
      reason: "insufficient-authentication-headroom",
      source_closure: "not-established",
    },
  },
};

type SourceKind =
  | "small"
  | "invalid"
  | "invalid-id"
  | "invalid-json"
  | "invalid-null"
  | "large"
  | "large-limited";

const assertPublication = ({
  error,
  source,
  primary,
  sourceKind,
  primaryKind,
  preexisting,
  differentPath,
  selectedPath,
  session,
}: {
  error: ReturnType<typeof parseMcpToolError>["error"];
  source: Evidence;
  primary: Evidence | undefined;
  sourceKind: SourceKind;
  primaryKind: "small" | "large";
  preexisting: boolean;
  differentPath: boolean;
  selectedPath: string;
  session: BinarySession;
}): void => {
  expect(error.code).toBe(
    sourceKind.startsWith("invalid")
      ? "evidence_integrity_mismatch"
      : "resource_constraint",
  );
  if (error.code === "resource_constraint") {
    expect(error.remediation.action).toContain(
      UNRETAINED_EVIDENCE_EXPORT_GUIDANCE,
    );
  }
  if (sourceKind === "small")
    expect(error.details).toMatchObject({
      partial_observation: {
        kind: "unretained-evidence",
        evidence: { evidence_id: source.evidence_id },
      },
    });
  if (sourceKind === "large" || sourceKind === "large-limited")
    expect(error.details).toMatchObject({
      partial_observation_omitted: {
        reason: "mcp-response-limit",
        evidence_id: source.evidence_id,
      },
    });
  if (sourceKind.startsWith("invalid"))
    expect(error.details).not.toHaveProperty("partial_observation");
  if (preexisting && differentPath)
    expect(error.details).toMatchObject({
      completed_observation: {
        kind: "unretained-evidence",
        evidence: {
          evidence_id: primary!.evidence_id,
          subject: { local_path: selectedPath },
        },
      },
    });
  else if (preexisting)
    expect(error.details).toMatchObject({
      completed_observation: {
        kind: "retained-evidence",
        source_closure: "not-established",
        evidence_id: primary!.evidence_id,
      },
    });
  else if (sourceKind === "invalid-id" || sourceKind === "invalid-null")
    expect(error.details).toMatchObject({
      completed_observation: {
        kind: "unretained-observation",
        source_closure: "not-established",
        observation: {
          operation: "address_name",
          result: "completed primary",
        },
      },
    });
  else if (primaryKind === "small") {
    expect(error.details).toMatchObject({
      completed_observation: {
        kind: "unretained-evidence",
        source_closure: "not-established",
        evidence: {
          operation: "address_name",
          normalized_result: "completed primary",
        },
      },
    });
    const details = error.details;
    if (details === undefined) throw new Error("Expected error details");
    const record = (details.completed_observation as { evidence: unknown })
      .evidence;
    const parsed = safeParseEvidence(record);
    if (!parsed.ok) throw parsed.error;
    expect(parsed.value.evidence_links).toEqual([source.evidence_id]);
    expect(session.hasEvidence(parsed.value.evidence_id)).toBe(false);
  } else
    expect(error.details).toMatchObject({
      completed_observation_omitted: {
        reason: "mcp-response-limit",
        retention: "unretained",
      },
    });
};

it.each([
  { source: "small", primary: "small" },
  { source: "invalid", primary: "small" },
  { source: "invalid-id", primary: "small" },
  { source: "invalid-json", primary: "small" },
  { source: "invalid-null", primary: "small" },
  { source: "large", primary: "small" },
  { source: "large-limited", primary: "small" },
  { source: "small", primary: "large" },
  { source: "large", primary: "large" },
  { source: "large", primary: "small", preexisting: true },
  { source: "large", primary: "small", preexisting: true, differentPath: true },
] satisfies readonly {
  source: SourceKind;
  primary: "small" | "large";
  preexisting?: boolean;
  differentPath?: boolean;
}[])(
  "retains independently bounded primary and source failure ($source source, $primary primary, preexisting: $preexisting, different path: $differentPath)",
  async ({
    source: sourceKind,
    primary: primaryKind,
    preexisting = false,
    differentPath = false,
  }) => {
    const base = sourceEvidence(
      sourceKind.startsWith("large")
        ? "s".repeat(STDIO_DEFAULT_MAX_BUFFER_SIZE + 65536)
        : "source fact",
    );
    const source =
      sourceKind === "invalid"
        ? { ...base, normalized_result: "tampered" }
        : sourceKind === "invalid-null"
          ? (null as unknown as typeof base)
          : sourceKind === "invalid-json"
            ? ({
                ...base,
                normalized_result: undefined,
              } as unknown as typeof base)
            : sourceKind === "invalid-id"
              ? { ...base, evidence_id: "not-a-valid-id" }
              : base;
    const result =
      primaryKind === "large"
        ? "p".repeat(STDIO_DEFAULT_MAX_BUFFER_SIZE + 65536)
        : "completed primary";
    const { client, execution, path, records, refusedCall, session } =
      await openPublicationSession(result, [source], {
        maximumRepresentationBytes: preexisting ? 20000 : 0,
        ...(sourceKind === "large-limited"
          ? { availableAuthenticationBytes: () => 200000 }
          : {}),
      });
    const target = session.activeTarget();
    if (target === undefined) throw new Error("Expected open target");
    const primary = preexisting
      ? createAnalysisExecutionEvidence(
          CALL.name,
          CALL.arguments,
          {
            ...execution,
            subject: differentPath
              ? { ...target, path: `${path}.old` }
              : target,
          },
          "observed",
        )
      : undefined;
    if (primary !== undefined)
      expect(session.recordEvidence(primary).ok).toBe(true);
    assertPublication({
      error: await refusedCall(),
      source,
      primary,
      sourceKind,
      primaryKind,
      preexisting,
      differentPath,
      selectedPath: path,
      session,
    });
    expect(records.statistics().evidenceRecords).toBe(preexisting ? 1 : 0);
    const summary = await client.callTool({
      name: "get_evidence_bundle",
      arguments: { detail: "summary" },
    });
    expect(summary.isError).not.toBe(true);
  },
);

it("reports omission when the primary cannot be safely authenticated", async () => {
  const source = sourceEvidence("source");
  const { refusedCall } = await openPublicationSession("primary", [source], {
    maximumRepresentationBytes: 0,
    availableAuthenticationBytes: () => 0,
  });
  const error = await refusedCall();
  expect(error).toMatchObject(HEADROOM_OMISSION);
  expect(error.details).toMatchObject({
    partial_observation: {
      kind: "unretained-evidence",
      evidence: { evidence_id: source.evidence_id },
    },
  });
  expect(error.details).not.toHaveProperty("completed_observation");
});

it("accounts for a wide source ID list before constructing recovery Evidence", async () => {
  const sources = Array<Evidence>(5000).fill(sourceEvidence("source"));
  const { refusedCall } = await openPublicationSession("primary", sources, {
    maximumRepresentationBytes: 0,
    availableAuthenticationBytes: () => 100000,
  });
  const error = await refusedCall();
  expect(error).toMatchObject(HEADROOM_OMISSION);
  expect(error.details).not.toHaveProperty("completed_observation");
});

it("reports omitted primary when a retained provider source precedes an authentication refusal", async () => {
  const source = sourceEvidence("historical source");
  const { records, refusedCall, session } = await openPublicationSession(
    "completed primary",
    [source],
    {
      maximumRepresentationBytes: 1000000,
      availableAuthenticationBytes: () => 0,
    },
    { ...process.env, REA_MCP_OUTPUT_SCHEMA_PROFILE: "compact" },
  );
  expect(await refusedCall()).toMatchObject(HEADROOM_OMISSION);
  expect(records.statistics().evidenceRecords).toBe(1);
  expect(session.hasEvidence(source.evidence_id)).toBe(true);
});

it("accounts for source links before admitting a completed direct observation", async () => {
  const source = sourceEvidence("source");
  const { records, refusedCall, session } = await openPublicationSession(
    "primary",
    Array<Evidence>(5000).fill(source),
    {
      maximumRepresentationBytes: 1000000,
      availableAuthenticationBytes: () => 100000,
    },
  );
  const error = await refusedCall();
  expect(error).toMatchObject(HEADROOM_OMISSION);
  expect(error.details?.reported_limits).toMatchObject({
    available_heap_bytes: 100000,
  });
  const reported = error.details?.reported_limits as
    | { projected_value_bytes: number }
    | undefined;
  expect(reported?.projected_value_bytes).toBeGreaterThan(100000);
  expect(records.statistics().evidenceRecords).toBe(1);
  expect(session.hasEvidence(source.evidence_id)).toBe(true);
});
