import type { AnalysisOperation } from "../ports/AnalysisProvider.js";
import {
  createAnalysisProfile,
  type AnalysisProfileCommitment,
} from "../domain/analysisProfile.js";
import { REA_WORKFLOW_PROVIDER } from "../domain/investigationProviders.js";

const workflowRevisions = new Map<AnalysisOperation | undefined, number>([
  ["binary_overview", 5],
  ["batch_decompile", 4],
  ["trace_feature", 9],
  ["get_call_graph", 3],
  ["trace_native_values", 3],
  ["trace_call_path", 2],
  // Revision 2 reports Objective-C class-list coverage; revision 3 gives each
  // metadata family its own record allowance.
  ["inspect_native_dispatch_metadata", 3],
]);

/** Commit a workflow result to its upstream profile and applicable semantic revision. */
export const workflowAnalysisProfile = (
  upstream: AnalysisProfileCommitment,
  operation?: AnalysisOperation,
): AnalysisProfileCommitment =>
  createAnalysisProfile(
    REA_WORKFLOW_PROVIDER,
    workflowAnalysisProfileParameters(upstream, operation),
  );

/** The owned profile shape, with null allowed when estimating its envelope. */
export const workflowAnalysisProfileParameters = (
  upstream: AnalysisProfileCommitment | null,
  operation?: AnalysisOperation,
) => ({
  upstream_analysis_profile: upstream,
  source_limitations: "provider-operation-caveats-v1",
  ...(operation === "trace_native_values"
    ? {
        value_flow_limitations: "provider-attributed-v1",
        value_flow_absence: "recorded-versus-unavailable-v1",
      }
    : {}),
  workflow_revision: workflowRevisions.get(operation) ?? 1,
});
