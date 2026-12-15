import { z } from "zod";
import { analysisErrorProjectionSchema } from "../analysisErrorProjectionSchema.js";
import { coverageStatusSchema } from "../coverage.js";
import { relationshipCoverageSchema } from "../relationshipCoverage.js";

export const callPathGoalStatusSchema = z.enum([
  "not_requested",
  "reached",
  "not_reached",
  "unknown",
]);

export const callPathSearchScopeSchema = z.object({
  graph: z.literal("provider_observed_graph"),
  discovery: coverageStatusSchema,
  observed_goal_status: callPathGoalStatusSchema,
});

/** Canonical Evidence payload for `trace_call_path`. */
export const nativeCallPathTraceSchema = z.object({
  start: z.string(),
  goal: z.string().nullable(),
  direction: z.enum(["forward", "backward"]),
  goal_status: callPathGoalStatusSchema,
  search_scope: callPathSearchScopeSchema,
  nodes: z.array(
    z.object({
      address: z.string(),
      depth: z.int().min(0),
    }),
  ),
  edges: z.array(
    z.object({
      source_address: z.string(),
      target_address: z.string(),
      discovery_depth: z.int().min(1),
    }),
  ),
  traversal_path: z.array(z.string()),
  failures: z.array(
    z.object({
      address: z.string(),
      error: analysisErrorProjectionSchema,
    }),
  ),
  relationship_coverage: z.record(z.string(), relationshipCoverageSchema),
  traversal: z.object({
    nodes_visited: z.int().min(1),
  }),
  truncated: z.boolean(),
  residual_unknowns: z.array(z.string()),
  limitations: z.array(z.string()),
});
