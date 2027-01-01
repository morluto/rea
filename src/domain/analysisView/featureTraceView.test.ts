import { expect, it } from "vitest";
import { JAVASCRIPT_APPLICATION_EVIDENCE_EXAMPLE } from "../../contracts/javascript/javascriptRuntimeReconciliationExample.js";
import { buildFeatureTraceReport } from "../../../tests/fixtures/featureTraceReport.js";
import {
  PAGED_TEXTS,
  readProjectedPages,
} from "../../../tests/support/viewPages.js";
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

it("keeps every feature-trace row across byte-bounded pages", () => {
  const parent = buildTraceParent(PAGED_TEXTS, { includeHandoffs: true });
  const { paths, native_handoffs, graph } = parent.normalizedResult;
  const { nodes, edges } = graph!;
  for (const [view, expected] of [
    [{ collection: "paths" }, paths],
    [
      { collection: "nodes", include_observations: true },
      nodes.map(({ node_id, observations }) =>
        expect.objectContaining({ node_id, observations }),
      ),
    ],
    [
      { collection: "edges", where: { relations: ["imports"] } },
      edges.filter(({ relation }) => relation === "imports"),
    ],
    [{ collection: "native_handoffs" }, native_handoffs],
  ] as const)
    expect(
      readProjectedPages(parent, { kind: "feature-trace", ...view }, "items"),
    ).toEqual(expected);
});
