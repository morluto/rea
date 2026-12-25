import { expect, it } from "vitest";
import { FUNCTION_COMPARISON_EXAMPLE } from "../../../src/contracts/functionComparisonExample.js";
import {
  createEvidence,
  evidenceSubjectInput,
  parseEvidence,
} from "../../../src/domain/evidence.js";
import { functionDossierSchema } from "../../../src/domain/native/functionDossier.js";
import { functionComparisonResultSchema } from "../../../src/domain/functionComparisonSchemas.js";
import { changedBehaviorResultSchema } from "../../../src/domain/changedBehavior.js";
import { createApplicationMcpHarness } from "../../fixtures/applicationMcpHarness.js";
import { createTestBinarySession } from "../../fixtures/binarySession.js";

it("keeps missing decompiler coverage unresolved through public comparison and changed-behavior tools", async () => {
  const session = createTestBinarySession(() => {
    throw new Error("Retained comparison must not launch a provider");
  });
  const { client } = await createApplicationMcpHarness({ session });
  const original = FUNCTION_COMPARISON_EXAMPLE.left;
  const dossier = functionDossierSchema.parse(original.normalized_result);
  delete dossier.decompiler_completeness;
  const legacy = createEvidence(
    evidenceSubjectInput(original.subject),
    original.provider,
    {
      operation: original.operation,
      parameters: original.parameters,
      result: dossier,
      confidence: original.confidence,
      authority: original.authority,
      relationshipCoverage: { status: "complete" },
    },
  );
  const reply = await client.callTool({
    name: "compare_functions",
    arguments: {
      left: legacy,
      right: FUNCTION_COMPARISON_EXAMPLE.right,
      include_normalized_views: true,
    },
  });
  expect(reply.isError, JSON.stringify(reply)).not.toBe(true);
  const comparison = parseEvidence(reply.structuredContent);
  expect(comparison.provider).toMatchObject({
    id: "rea-function-comparison",
    version: "2",
  });
  expect(comparison.analysis_profile?.parameters.workflow_revision).toBe(4);
  const result = functionComparisonResultSchema.parse(
    comparison.normalized_result,
  );
  expect(result.dimensions).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ dimension: "pseudocode", status: "unknown" }),
      expect.objectContaining({ dimension: "assembly", status: "unchanged" }),
    ]),
  );
  expect(result.normalized_views?.views).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        dimension: "pseudocode_normalized",
        status: "unknown",
      }),
      expect.objectContaining({
        dimension: "assembly_normalized",
        status: "unchanged",
      }),
    ]),
  );
  const changed = await client.callTool({
    name: "find_changed_behavior",
    arguments: { comparisons: [comparison] },
  });
  expect(changed.isError, JSON.stringify(changed)).not.toBe(true);
  const findings = changedBehaviorResultSchema.parse(
    parseEvidence(changed.structuredContent).normalized_result,
  ).findings.items;
  expect(findings).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        dimension: "pseudocode",
        classification: "unresolved_branch",
      }),
    ]),
  );
});
