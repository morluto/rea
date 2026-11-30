import { z } from "zod";
import { jsonValueSchema } from "../jsonValue.js";
import {
  callPathGoalStatusSchema,
  callPathSearchScopeSchema,
  nativeCallPathTraceSchema,
} from "../native/nativeCallPathTrace.js";
import { ok } from "../result.js";
import {
  boundedViewLimitations,
  completeWithinViewCoverage,
} from "./analysisViewCoverage.js";
import { invalidAnalysisView } from "./analysisViewErrors.js";
import {
  createAnalysisViewResultReader,
  type AnalysisViewParent,
} from "./analysisViewParent.js";
import {
  assertOwnedView,
  type AdmittedView,
  type SummaryAnalysisView,
} from "./analysisViewShape.js";

export const nativeCallPathTraceSummarySchema = z.strictObject({
  start: z.string(),
  goal: z.string().nullable(),
  direction: z.enum(["forward", "backward"]),
  goal_status: callPathGoalStatusSchema,
  search_scope: callPathSearchScopeSchema,
  nodes: z.int().nonnegative(),
  edges: z.int().nonnegative(),
  traversal_path_length: z.int().nonnegative(),
  failures: z.int().nonnegative(),
  nodes_visited: z.int().min(1),
  unknowns: z.int().nonnegative(),
  truncated: z.boolean(),
});

const readTrace = createAnalysisViewResultReader(nativeCallPathTraceSchema);

/** Project a bounded summary for retained `trace_call_path` Evidence. */
export const projectNativeCallPathTraceView = (
  parent: AnalysisViewParent,
  view: AdmittedView,
) => {
  if (view.kind !== "summary")
    return invalidAnalysisView(
      "Native call path traces support summary views.",
    );
  assertOwnedView<SummaryAnalysisView>(view, "summary");
  const parsed = readTrace(parent);
  if (!parsed.ok) return parsed;
  const trace = parsed.value;
  return ok({
    kind: "summary" as const,
    view,
    parent_evidence_id: parent.evidenceId,
    parent_operation: "trace_call_path" as const,
    parent_digest: parent.evidenceId.slice(3),
    artifact: parent.artifact ?? null,
    source_provider: parent.provider ?? null,
    source_analysis_profile_digest: parent.analysisProfile?.digest ?? null,
    source_parameters: jsonValueSchema.parse(parent.parameters ?? null),
    limitations: boundedViewLimitations(parent),
    unknowns: [
      "Summary counts describe retained call-path observations; inspect or export complete parent Evidence for full nodes, edges, shortest path, failures, and limitations.",
    ],
    summary: {
      start: trace.start,
      goal: trace.goal,
      direction: trace.direction,
      goal_status: trace.goal_status,
      search_scope: trace.search_scope,
      nodes: trace.nodes.length,
      edges: trace.edges.length,
      traversal_path_length: trace.traversal_path.length,
      failures: trace.failures.length,
      nodes_visited: trace.traversal.nodes_visited,
      unknowns: trace.residual_unknowns.length,
      truncated: trace.truncated,
    },
    coverage: completeWithinViewCoverage(
      trace.nodes.length + trace.edges.length + trace.failures.length,
    ),
  });
};
