import { z } from "zod";
import {
  callPathGoalStatusSchema,
  callPathSearchScopeSchema,
  nativeCallPathTraceSchema,
} from "../native/nativeCallPathTrace.js";
import { completeSummaryView } from "./analysisViewBase.js";
import { boundedViewLimitations } from "./analysisViewCoverage.js";
import { createSummaryReportProjector } from "./analysisViewParent.js";
import { nativeViewParentContext } from "./nativeViewContext.js";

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

/** Project a bounded summary for retained call-path Evidence. */
export const projectNativeCallPathTraceView = createSummaryReportProjector(
  nativeCallPathTraceSchema,
  "Native call path traces support summary views.",
  (parent, view, trace) =>
    completeSummaryView(
      {
        ...nativeViewParentContext(parent, "trace_call_path"),
        limitations: boundedViewLimitations(parent),
        unknowns: [
          "Summary counts describe retained call-path observations; inspect or export complete parent Evidence for full nodes, edges, shortest path, failures, and limitations.",
        ],
      },
      view,
      {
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
      trace.nodes.length + trace.edges.length + trace.failures.length,
    ),
);
