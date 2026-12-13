import { expect, it } from "vitest";
import { JAVASCRIPT_APPLICATION_EVIDENCE_EXAMPLE } from "../../contracts/javascript/javascriptRuntimeReconciliationExample.js";
import { buildFeatureTraceReport } from "../../../tests/fixtures/featureTraceReport.js";
import { projectAnalysisView } from "./analysisView.js";
import type { AnalysisViewParent } from "./analysisViewParent.js";

const buildTraceParent = (
  ...args: Parameters<typeof buildFeatureTraceReport>
) =>
  ({
    predicateType: "rea.analysis",
    evidenceId: `ev_${"a".repeat(64)}`,
    operation: "trace_application_feature",
    normalizedResult: buildFeatureTraceReport(...args),
    subject: JAVASCRIPT_APPLICATION_EVIDENCE_EXAMPLE.subject,
    limitations: [],
  }) satisfies AnalysisViewParent;

it("keeps empty filters and past-end pages empty and exhausted", () => {
  const parent = buildTraceParent(["first", "second"]);
  const emptyFilter = projectAnalysisView(parent, {
    kind: "feature-trace",
    collection: "nodes",
    where: { kinds: [] },
    include_observations: false,
    offset: 0,
    limit: 64,
  });
  if (!emptyFilter.ok) throw emptyFilter.error;
  expect(emptyFilter.value).toMatchObject({
    kind: "feature-trace",
    items: [],
    coverage: {
      status: "empty",
      examined: 0,
      total: 0,
      next_offset: null,
      exhausted: true,
    },
  });
  const pastEnd = projectAnalysisView(parent, {
    kind: "feature-trace",
    collection: "seed_matches",
    offset: 10,
    limit: 64,
  });
  if (!pastEnd.ok) throw pastEnd.error;
  expect(pastEnd.value).toMatchObject({
    kind: "feature-trace",
    items: [],
    coverage: {
      status: "empty",
      examined: 0,
      total: 2,
      next_offset: null,
      exhausted: true,
    },
  });
});
