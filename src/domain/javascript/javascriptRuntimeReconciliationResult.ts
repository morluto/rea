import type { JavaScriptApplicationGraph } from "./javascriptApplicationGraph.js";
import { digestCanonicalValue } from "../canonicalDigest.js";
import { uniqueSorted } from "../canonicalOrdering.js";
import { countValues } from "../valueCounts.js";
import {
  reconciliationInputCoverage,
  type ReconciliationInputStatus,
} from "./javascriptRuntimeReconciliationGraph.js";
import type { StaticLoadStateProjection } from "./javascriptRuntimeLoadState.js";
import type { RuntimeMatchingProjection } from "./javascriptRuntimeReconciliationMatching.js";
import type { ParsedStaticLayer } from "./javascriptRuntimeReconciliationParsing.js";
import type { ParsedRuntimeCapture } from "./javascriptRuntimeReconciliationCaptureParsing.js";
import {
  javascriptRuntimeReconciliationResultSchema,
  type JavaScriptRuntimeReconciliationResult,
} from "./javascriptRuntimeReconciliationSchemas.js";
import type { RuntimeProjection } from "./javascriptRuntimeReconciliationRuntime.js";

interface ReconciliationProjection {
  readonly layers: readonly ParsedStaticLayer[];
  readonly captures: readonly ParsedRuntimeCapture[];
  readonly runtime: RuntimeProjection;
  readonly matching: RuntimeMatchingProjection;
  readonly loadStates: StaticLoadStateProjection;
  readonly graph: JavaScriptApplicationGraph;
  readonly omittedGraphItems: number;
}

interface CompletionFlags {
  readonly outputTruncated: boolean;
  readonly inputStatus: ReconciliationInputStatus;
  readonly inputTruncated: boolean;
}

/** Build and verify the deterministic caller-visible reconciliation result. */
export const createJavaScriptRuntimeReconciliationResult = (
  input: ReconciliationProjection,
): JavaScriptRuntimeReconciliationResult => {
  const completion = completionFlags(input);
  const semantic = {
    static_layers: staticLayerSummaries(input.layers),
    runtime_captures: captureSummaries(input.captures, input.runtime),
    graph: input.graph,
    summary: reconciliationSummary(input),
    reconciliations: input.matching.items,
    static_load_states: input.loadStates.states,
    source_map_authority: sourceMapAuthority(input),
    coverage: reconciliationCoverage(input, completion),
    evidence_links: uniqueSorted([
      ...input.layers.map(({ evidence }) => evidence.evidence_id),
      ...input.captures.map(({ evidence }) => evidence.evidence_id),
    ]),
    limitations: reconciliationLimitations(completion),
  };
  return javascriptRuntimeReconciliationResultSchema.parse({
    reconciliation_id: `jrr_${digestCanonicalValue(semantic, "Runtime reconciliation")}`,
    ...semantic,
  });
};

const staticLayerSummaries = (
  layers: readonly ParsedStaticLayer[],
): JavaScriptRuntimeReconciliationResult["static_layers"] =>
  layers.map((layer) => ({
    layer_id: layer.layerId,
    role: layer.role,
    evidence_id: layer.evidence.evidence_id,
    graph_id: layer.graph.graph_id,
    root_artifact_sha256: layer.result.root_artifact_sha256,
    input_path: layer.result.input_path,
    format: layer.result.format,
    runtime_mappings: [...layer.runtimeMappings],
  }));

const captureSummaries = (
  captures: readonly ParsedRuntimeCapture[],
  runtime: RuntimeProjection,
): JavaScriptRuntimeReconciliationResult["runtime_captures"] =>
  captures.map((capture) => {
    const targetNode = runtime.targetNodeByEvidenceId.get(
      capture.evidence.evidence_id,
    );
    if (targetNode === undefined)
      throw new TypeError("Runtime projection omitted a required target node");
    return {
      evidence_id: capture.evidence.evidence_id,
      capture_sha256: capture.captureSha256,
      kind: capture.kind,
      target_node_id: targetNode.node_id,
      target_key: capture.inspection.target.target_id,
      target_location:
        "unresolved_location" in capture.inspection.target
          ? capture.inspection.target.unresolved_location
          : "url" in capture.inspection.target
            ? capture.inspection.target.url
            : capture.inspection.target.file_path,
      frames: capture.inspection.frames.length,
      scripts: capture.inspection.scripts.items.length,
      workers: capture.inspection.workers.length,
      scripts_complete_within_scope: capture.scriptsCompleteWithinScope,
    };
  });

const reconciliationSummary = (
  input: ReconciliationProjection,
): JavaScriptRuntimeReconciliationResult["summary"] => {
  const runtime = countValues(input.runtime.entities.map(({ kind }) => kind));
  const matching = countValues(
    input.matching.items.map(({ status }) => status),
  );
  const loads = countValues(
    input.loadStates.states.map(({ status }) => status),
  );
  return {
    runtime_targets: runtime.get("target") ?? 0,
    runtime_frames: runtime.get("frame") ?? 0,
    runtime_scripts: runtime.get("script") ?? 0,
    runtime_workers: runtime.get("worker") ?? 0,
    matched: matching.get("matched") ?? 0,
    ambiguous: matching.get("ambiguous") ?? 0,
    unmatched: matching.get("unmatched") ?? 0,
    unknown: matching.get("unknown") ?? 0,
    static_loaded: loads.get("loaded") ?? 0,
    static_resident: loads.get("resident-in-loaded-asset") ?? 0,
    static_not_observed: loads.get("not-observed-in-capture") ?? 0,
    static_unknown: loads.get("unknown") ?? 0,
  };
};

const sourceMapAuthority = (
  input: ReconciliationProjection,
): JavaScriptRuntimeReconciliationResult["source_map_authority"] => ({
  used_for_primary_matching: false,
  static_layer_count: input.layers.length,
  runtime_script_declarations: input.captures.reduce(
    (total, capture) =>
      total +
      (capture.kind === "browser"
        ? capture.inspection.scripts.items.filter(
            ({ source_map_url: url }) => url !== null,
          ).length
        : 0),
    0,
  ),
  limitation:
    "Source-map declarations and original-source content retain separate static authority and are not used as primary runtime byte matches.",
});

const reconciliationCoverage = (
  input: ReconciliationProjection,
  completion: CompletionFlags,
): JavaScriptRuntimeReconciliationResult["coverage"] => ({
  status:
    completion.inputStatus === "unknown"
      ? "unknown"
      : completion.outputTruncated || completion.inputStatus === "truncated"
        ? "truncated"
        : completion.inputStatus === "partial"
          ? "partial"
          : "complete-within-inputs",
  // A known input truncation stays visible even when the status is unknown.
  truncated: completion.outputTruncated || completion.inputTruncated,
  omitted_runtime_entities: input.runtime.omittedEntities,
  omitted_reconciliation_items: input.matching.omittedItems,
  omitted_static_load_states: input.loadStates.omittedStates,
  omitted_graph_items: input.omittedGraphItems,
});

const inputCompletion = (input: ReconciliationProjection) => {
  const { status, truncated } = reconciliationInputCoverage(input);
  return { inputStatus: status, inputTruncated: truncated };
};

const completionFlags = (input: ReconciliationProjection): CompletionFlags => ({
  outputTruncated:
    input.runtime.omittedEntities > 0 ||
    input.matching.omittedItems > 0 ||
    input.loadStates.omittedStates > 0 ||
    input.omittedGraphItems > 0,
  ...inputCompletion(input),
});

const reconciliationLimitations = (completion: CompletionFlags): string[] =>
  uniqueSorted([
    "Only caller-supplied, semantically verified Evidence records were reconciled.",
    "Digest equality establishes byte identity but not code reachability, module initialization, or feature execution.",
    "A static module resident in an observed bundle is not reported as executed.",
    "Not-observed means absent from the bounded captures in scope, never globally unloaded.",
    "Caller-declared file and URL mappings are inference inputs and do not expand CDP origin or filesystem-root authority.",
    "Source-map authority remains separate from passive runtime authority.",
    ...(completion.inputStatus === "unknown"
      ? [
          "One or more static graphs could not establish their coverage, so reconciliation coverage is unknown.",
        ]
      : completion.inputStatus !== "complete"
        ? ["One or more static graphs or passive captures were incomplete."]
        : []),
    ...(completion.outputTruncated
      ? [
          "Runtime reconciliation omitted entities or classifications during projection.",
        ]
      : []),
  ]);
