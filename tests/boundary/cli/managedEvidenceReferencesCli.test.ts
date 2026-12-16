import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";

import {
  MANAGED_APPLICATION_GRAPH_EXAMPLE,
  MANAGED_MEMBER_COMPARISON_EXAMPLE,
  MANAGED_NATIVE_VERIFICATION_EXAMPLE,
  MANAGED_RECONSTRUCTION_IMPORT_EXAMPLE,
} from "../../../src/contracts/managed/managedWorkflowExamples.js";
import { BinarySession } from "../../../src/application/binary/BinarySession.js";
import { InvestigationRecords } from "../../../src/application/investigation/InvestigationRecords.js";
import { analysisViewResultSchema } from "../../../src/domain/analysisView/analysisViewResult.js";
import {
  createEvidenceBundle,
  parseEvidenceBundle,
} from "../../../src/domain/evidenceBundle.js";
import { parseEvidence } from "../../../src/domain/evidence.js";
import { managedApplicationGraphResultSchema } from "../../../src/domain/managed/managedApplicationGraph.js";
import { managedMemberComparisonResultSchema } from "../../../src/domain/managed/managedMemberComparison.js";
import { managedReconstructionImportResultSchema } from "../../../src/domain/managed/managedReconstruction.js";
import { managedNativeVerificationResultSchema } from "../../../src/domain/managed/managedNativeVerificationSchemas.js";
import { createApplicationMcpHarness } from "../../fixtures/applicationMcpHarness.js";
import { createTestProviderRouter } from "../../fixtures/binarySession.js";
import { parseMcpToolError } from "../../fixtures/mcpToolError.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { cliTest } from "../../support/cli/cliFixture.js";
import { evidenceResult } from "../../support/mcp/toolResult.js";
import { SESSION_TOOL_CONTRACTS } from "../../../src/contracts/sessionToolContracts.js";
import { cliCommandFor } from "../../../src/contracts/cliCommandNames.js";

const sessionToolContract = (name: string) => {
  const contract = SESSION_TOOL_CONTRACTS.find((item) => item.name === name);
  if (contract === undefined)
    throw new Error(`Missing session contract ${name}`);
  return contract;
};

import {
  managedEvidenceReferenceCases,
  retainedReference,
} from "../../fixtures/managedEvidenceReferences.js";

const managedReferenceCases = [
  {
    name: "compare_managed_members",
    inline: MANAGED_MEMBER_COMPARISON_EXAMPLE,
    retained: {
      left: retainedReference(MANAGED_MEMBER_COMPARISON_EXAMPLE.left),
      right: retainedReference(MANAGED_MEMBER_COMPARISON_EXAMPLE.right),
    },
  },
  managedEvidenceReferenceCases.verification,
  managedEvidenceReferenceCases.reconstruction,
  managedEvidenceReferenceCases.graph,
] as const;

const managedWorkflowSchemas = {
  compare_managed_members: managedMemberComparisonResultSchema,
  verify_managed_native_boundaries: managedNativeVerificationResultSchema,
  import_managed_reconstruction: managedReconstructionImportResultSchema,
  project_managed_application_graph: managedApplicationGraphResultSchema,
} as const;

const parseManagedWorkflow = (
  reply: Parameters<typeof evidenceResult>[0],
  name: keyof typeof managedWorkflowSchemas,
) =>
  evidenceResult(
    reply,
    managedWorkflowSchemas[name] as {
      parse(value: unknown): unknown;
    },
  );

cliTest(
  "uses an explicitly selected bundle for managed Evidence workflows without rewriting it",
  async ({ cli }) => {
    const directory = await createTestTempDirectory("rea-managed-ref-cli-");
    const bundleName = " selected evidence.json";
    const members = MANAGED_RECONSTRUCTION_IMPORT_EXAMPLE.static_members;
    const records = [
      members,
      MANAGED_NATIVE_VERIFICATION_EXAMPLE.managed_boundaries,
      ...MANAGED_NATIVE_VERIFICATION_EXAMPLE.native_observations,
    ];
    const bytes = JSON.stringify(createEvidenceBundle(records));
    await writeFile(join(directory, bundleName), bytes);

    for (const scenario of [
      managedEvidenceReferenceCases.graph,
      managedEvidenceReferenceCases.reconstruction,
      managedEvidenceReferenceCases.verification,
    ]) {
      const command = cliCommandFor(scenario.name);
      const inline = await cli.run({
        arguments: [command, JSON.stringify(scenario.inline), "--json"],
        cwd: directory,
      });
      expect(inline.exitCode, inline.stderr).toBe(0);
      const retained = await cli.run({
        arguments: [
          command,
          JSON.stringify(scenario.retained),
          "--evidence-bundle",
          bundleName,
          "--json",
        ],
        cwd: directory,
      });
      expect(retained.exitCode, retained.stderr).toBe(0);
      expect(parseEvidence(retained.json)).toEqual(parseEvidence(inline.json));
    }

    const missingContext = await cli.run({
      arguments: [
        "project-managed-application-graph",
        JSON.stringify(managedEvidenceReferenceCases.graph.retained),
        "--json",
      ],
      cwd: directory,
    });
    expect(missingContext.exitCode, missingContext.stderr).toBe(1);
    expect(missingContext.json).toMatchObject({
      details: { evidence_id: members.evidence_id, reason: "missing" },
    });
    expect(await readFile(join(directory, bundleName), "utf8")).toBe(bytes);
  },
);

cliTest(
  "refuses a malformed document before reading the selected Evidence bundle",
  async ({ cli }) => {
    const directory = await createTestTempDirectory("rea-evidence-input-cli-");
    for (const command of [
      cliCommandFor("project_managed_application_graph"),
      cliCommandFor("trace_application_feature"),
      cliCommandFor("compare_source_to_bundle"),
      cliCommandFor("reconcile_javascript_runtime"),
      cliCommandFor("compare_wasm_interfaces"),
      cliCommandFor("compare_static_and_observed_endpoints"),
    ]) {
      const refused = await cli.run({
        arguments: [
          command,
          "[]",
          "--evidence-bundle",
          "absent.json",
          "--json",
        ],
        cwd: directory,
      });
      expect(refused.exitCode, command).toBe(1);
      expect(refused.json, command).toMatchObject({ code: "invalid_request" });
      expect(JSON.stringify(refused.json), command).not.toContain(
        "absent.json",
      );
    }
  },
);

cliTest.for(managedReferenceCases)(
  "resolves retained summary IDs for $name through packaged MCP without opening an engine",
  async (scenario, { cli }) => {
    const call = await cli.sharedMcpCall!();
    const initial = await call(scenario.name, scenario.inline);
    expect(initial.isError, JSON.stringify(initial)).not.toBe(true);
    parseManagedWorkflow(initial, scenario.name);
    const original = parseEvidence(initial.structuredContent);

    // Compare the normalized CLI result with the packaged MCP result for the
    // same managed Evidence inputs. `compare_managed_members` takes file paths
    // on the CLI, so only the Evidence-document workflows compare here.
    if (scenario.name !== "compare_managed_members") {
      const cliInline = await cli.run({
        arguments: [
          cliCommandFor(scenario.name),
          JSON.stringify(scenario.inline),
          "--json",
        ],
      });
      expect(cliInline.exitCode, cliInline.stderr).toBe(0);
      const cliEvidence = parseEvidence(cliInline.json);
      expect(cliEvidence.normalized_result).toEqual(original.normalized_result);
    }
    const summarize = async (value: unknown): Promise<unknown> => {
      if (Array.isArray(value)) return Promise.all(value.map(summarize));
      if (
        typeof value !== "object" ||
        value === null ||
        !("kind" in value) ||
        value.kind !== "retained-evidence"
      )
        return value;
      const source = value as {
        kind: "retained-evidence";
        evidence_id: string;
      };
      if (
        source.evidence_id ===
        MANAGED_NATIVE_VERIFICATION_EXAMPLE.managed_boundaries.evidence_id
      )
        return source;
      const response = await call("inspect_analysis_view", {
        source,
        view: { kind: "summary" },
      });
      expect(response.isError, JSON.stringify(response)).not.toBe(true);
      const summaryEvidence = parseEvidence(response.structuredContent);
      const summary = evidenceResult(response, analysisViewResultSchema);
      expect(summary).toMatchObject({
        kind: "summary",
        parent_evidence_id: source.evidence_id,
      });
      return retainedReference(summaryEvidence);
    };
    const entries = await Promise.all(
      Object.entries(scenario.retained).map(
        async ([key, value]) => [key, await summarize(value)] as const,
      ),
    );
    const compared = await call(scenario.name, Object.fromEntries(entries));
    expect(compared.isError, JSON.stringify(compared)).not.toBe(true);
    parseManagedWorkflow(compared, scenario.name);
    expect(parseEvidence(compared.structuredContent)).toEqual(original);
  },
);

cliTest(
  "composes managed Evidence workflows from retained sources through packaged MCP without opening an engine",
  async ({ cli }) => {
    const call = await cli.sharedMcpCall!();
    const retainedBundle = async () => {
      const response = await call("get_evidence_bundle", {
        detail: "complete",
      });
      expect(response.isError, JSON.stringify(response)).not.toBe(true);
      return parseEvidenceBundle(
        sessionToolContract("get_evidence_bundle").outputSchema.parse(
          response.structuredContent,
        ).result,
      );
    };
    for (const scenario of managedReferenceCases) {
      const inline = await call(scenario.name, scenario.inline);
      expect(inline.isError, JSON.stringify(inline)).not.toBe(true);
      parseManagedWorkflow(inline, scenario.name);
      const original = parseEvidence(inline.structuredContent);

      const retained = await call(scenario.name, scenario.retained);
      expect(retained.isError, JSON.stringify(retained)).not.toBe(true);
      parseManagedWorkflow(retained, scenario.name);
      expect(parseEvidence(retained.structuredContent)).toEqual(original);
      const retainedIds = new Set(
        (await retainedBundle()).records.map(({ evidence_id }) => evidence_id),
      );
      for (const sourceId of original.evidence_links)
        expect(retainedIds.has(sourceId), sourceId).toBe(true);
    }

    const before = await retainedBundle();
    const missingId = `ev_${"f".repeat(64)}`;
    const missing = await call("project_managed_application_graph", {
      managed_members: { kind: "retained-evidence", evidence_id: missingId },
    });
    expect(parseMcpToolError(missing)).toMatchObject({
      error: { details: { evidence_id: missingId, reason: "missing" } },
    });
    expect(await retainedBundle()).toEqual(before);

    const wrongRole = await call("project_managed_application_graph", {
      managed_members: retainedReference(
        MANAGED_NATIVE_VERIFICATION_EXAMPLE.managed_boundaries,
      ),
    });
    expect(parseMcpToolError(wrongRole)).toMatchObject({
      error: {
        code: "invalid_request",
        details: {
          issues: [expect.objectContaining({ path: ["managed_members"] })],
        },
      },
    });
    expect(await retainedBundle()).toEqual(before);
  },
);

cliTest(
  "asks for one managed Evidence source when none is supplied through packaged MCP",
  async ({ cli }) => {
    const call = await cli.sharedMcpCall!();
    const response = await call("project_managed_application_graph", {});
    expect(parseMcpToolError(response).error).toMatchObject({
      code: "invalid_request",
      details: {
        issues: [
          {
            path: [],
            reason: "missing_argument",
            expected: [
              ["managed_artifact"],
              ["managed_members"],
              ["managed_native_boundaries"],
            ],
            message:
              "Provide managed_artifact, or managed_members, or managed_native_boundaries.",
          },
        ],
      },
    });
  },
);

it.each([
  {
    name: "import_managed_reconstruction",
    input: MANAGED_RECONSTRUCTION_IMPORT_EXAMPLE,
    source: MANAGED_RECONSTRUCTION_IMPORT_EXAMPLE.static_members,
  },
  {
    name: "project_managed_application_graph",
    input: MANAGED_APPLICATION_GRAPH_EXAMPLE,
    source: MANAGED_APPLICATION_GRAPH_EXAMPLE.managed_members,
  },
])(
  "preserves completed $name when MCP session source retention refuses",
  async ({ name, input, source }) => {
    const session = new BinarySession(
      createTestProviderRouter(() => {
        throw new Error("Evidence composition must not open a provider");
      }),
      new InvestigationRecords({ maximumRepresentationBytes: 0 }),
    );
    const { client } = await createApplicationMcpHarness({ session });
    const response = await client.callTool({ name, arguments: input });
    const error = parseMcpToolError(response).error;
    expect(error).toMatchObject({
      code: "resource_constraint",
      details: {
        partial_observation: {
          kind: "unretained-evidence",
          evidence: source,
        },
        completed_observation: {
          kind: "unretained-evidence",
          source_closure: "not-established",
          evidence: { operation: name, evidence_links: [source.evidence_id] },
        },
      },
    });
    const completed = error.details?.completed_observation;
    if (
      typeof completed !== "object" ||
      completed === null ||
      Array.isArray(completed)
    )
      throw new Error("Expected completed Evidence");
    const evidence = parseEvidence(completed.evidence);
    expect(session.hasEvidence(evidence.evidence_id)).toBe(false);
    expect(session.hasEvidence(source.evidence_id)).toBe(false);
    expect(session.exportEvidenceBundle().records).toEqual([]);
  },
);
