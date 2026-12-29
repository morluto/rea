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

it("selects nothing for an empty filter", () => {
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
    coverage: { total: 0 },
  });
});
