import { expect, it } from "vitest";

import {
  MANAGED_APPLICATION_GRAPH_EXAMPLE,
  MANAGED_MEMBER_COMPARISON_EXAMPLE,
  MANAGED_NATIVE_VERIFICATION_EXAMPLE,
  MANAGED_RECONSTRUCTION_IMPORT_EXAMPLE,
} from "../../../src/contracts/managed/managedWorkflowExamples.js";
import { parseEvidence } from "../../../src/domain/evidence.js";
import { createApplicationMcpHarness } from "../../fixtures/applicationMcpHarness.js";
import {
  createTestBinarySession,
  createTestProviderRouter,
} from "../../fixtures/binarySession.js";
import { parseMcpToolError } from "../../fixtures/mcpToolError.js";
import { BinarySession } from "../../../src/application/binary/BinarySession.js";
import { InvestigationRecords } from "../../../src/application/investigation/InvestigationRecords.js";

import {
  managedEvidenceReferenceCases,
  retainedReference,
} from "../../fixtures/managedEvidenceReferences.js";
const cases = [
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
  "preserves completed $name when source retention refuses",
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
        // The session owner reads the session, so retention is known.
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

it("composes managed workflows from retained sources without opening an engine", async () => {
  const { client, session } = await createApplicationMcpHarness({
    session: createTestBinarySession(() => {
      throw new Error("Evidence composition must not open a provider");
    }),
  });

  for (const scenario of cases) {
    const inline = await client.callTool({
      name: scenario.name,
      arguments: scenario.inline,
    });
    expect(inline.isError, JSON.stringify(inline)).not.toBe(true);
    const original = parseEvidence(inline.structuredContent);

    const retained = await client.callTool({
      name: scenario.name,
      arguments: scenario.retained,
    });
    expect(retained.isError, JSON.stringify(retained)).not.toBe(true);
    expect(parseEvidence(retained.structuredContent)).toEqual(original);
    for (const sourceId of original.evidence_links)
      expect(session.hasEvidence(sourceId), sourceId).toBe(true);
  }

  const before = session.exportEvidenceBundle();
  const missingId = `ev_${"f".repeat(64)}`;
  const missing = await client.callTool({
    name: "project_managed_application_graph",
    arguments: {
      managed_members: { kind: "retained-evidence", evidence_id: missingId },
    },
  });
  expect(parseMcpToolError(missing)).toMatchObject({
    error: { details: { evidence_id: missingId, reason: "missing" } },
  });
  expect(session.exportEvidenceBundle()).toEqual(before);

  const wrongRole = await client.callTool({
    name: "project_managed_application_graph",
    arguments: {
      managed_members: retainedReference(
        MANAGED_NATIVE_VERIFICATION_EXAMPLE.managed_boundaries,
      ),
    },
  });
  expect(parseMcpToolError(wrongRole)).toMatchObject({
    error: {
      code: "invalid_request",
      details: {
        issues: [expect.objectContaining({ path: ["managed_members"] })],
      },
    },
  });
  expect(session.exportEvidenceBundle()).toEqual(before);
});

it("asks for one managed Evidence source when none is supplied", async () => {
  const { client } = await createApplicationMcpHarness({
    session: createTestBinarySession(() => {
      throw new Error("Evidence composition must not open a provider");
    }),
  });
  const response = await client.callTool({
    name: "project_managed_application_graph",
    arguments: {},
  });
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
});
