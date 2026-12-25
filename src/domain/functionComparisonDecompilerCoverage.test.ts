import { expect, it } from "vitest";
import { FUNCTION_COMPARISON_EXAMPLE } from "../contracts/functionComparisonExample.js";
import { createEvidence, evidenceSubjectInput } from "./evidence.js";
import { compareFunctionSnapshotsWithEvidence } from "./functionComparison.js";
import { functionSnapshotFixture } from "./functionDossierEvidence.fixture.js";
import {
  FUNCTION_COMPARISON_PROFILE,
  FUNCTION_COMPARISON_PROVIDER,
} from "./comparisonEvidenceIdentity.js";
import { functionDossierSchema } from "./native/functionDossier.js";
import type { FunctionDossier } from "./native/functionDossier.js";

const source = (value: FunctionDossier) =>
  functionSnapshotFixture(
    createEvidence(
      evidenceSubjectInput(FUNCTION_COMPARISON_EXAMPLE.left.subject),
      FUNCTION_COMPARISON_EXAMPLE.left.provider,
      {
        operation: "analyze_function",
        parameters: { procedure: value.procedure.address },
        result: value,
        confidence: "derived",
        authority: "shipped-artifact",
        relationshipCoverage: { status: "complete" },
      },
    ),
  );

it.each(["left", "right"] as const)(
  "keeps exact and normalized pseudocode unresolved with missing, unavailable or warned %s coverage",
  (side) => {
    const clear = functionDossierSchema.parse(
      FUNCTION_COMPARISON_EXAMPLE.left.normalized_result,
    );
    for (const text of [clear.pseudocode, "return 123;"]) {
      for (const status of [undefined, "unavailable", "warnings"] as const) {
        const uncertain = functionDossierSchema.parse({
          ...clear,
          pseudocode: text,
        });
        if (status === undefined) delete uncertain.decompiler_completeness;
        else
          uncertain.decompiler_completeness = {
            status,
            provenance: "fixture-warning-observations",
            warning_count: status === "warnings" ? 1 : 0,
            warnings:
              status === "warnings" ? ["Removing unreachable code"] : [],
            diagnostic: null,
            dropped_blocks: [],
            disassembly_available: true,
          };
        const uncertainSource = source(uncertain);
        const clearSource = source(clear);
        const { comparison } = compareFunctionSnapshotsWithEvidence(
          side === "left" ? uncertainSource : clearSource,
          side === "left" ? clearSource : uncertainSource,
          { includeNormalizedViews: true },
        );
        expect(
          comparison.dimensions.find((item) => item.dimension === "pseudocode"),
        ).toMatchObject({ status: "unknown" });
        expect(
          comparison.dimensions.find((item) => item.dimension === "assembly"),
        ).toMatchObject({ status: "unchanged" });
        expect(comparison.normalized_views?.views).toEqual(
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
      }
    }
  },
);

it("compares explicitly observed clear pseudocode under the current identity", () => {
  const value = functionDossierSchema.parse(
    FUNCTION_COMPARISON_EXAMPLE.left.normalized_result,
  );
  value.pseudocode = "/* WARNING: caller-authored text */ return 7;";
  const left = source(value);
  const { comparison, evidence } = compareFunctionSnapshotsWithEvidence(
    left,
    left,
  );
  expect(
    comparison.dimensions.find((item) => item.dimension === "pseudocode"),
  ).toMatchObject({ status: "unchanged" });
  expect(evidence.provider).toEqual(FUNCTION_COMPARISON_PROVIDER);
  expect(evidence.provider.version).toBe("2");
  expect(evidence.analysis_profile).toEqual(FUNCTION_COMPARISON_PROFILE);
  expect(evidence.analysis_profile?.parameters.workflow_revision).toBe(4);
});
