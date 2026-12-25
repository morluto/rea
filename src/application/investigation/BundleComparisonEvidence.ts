import { bundleComparisonMcpInputSchema } from "../../contracts/sessionToolSchemas.js";
import { AnalysisError } from "../../domain/analysisErrorBase.js";
import { cancelledBy } from "../../domain/analysisErrorCore.js";
import {
  compareBundles,
  compareImmutableBundleSteps,
} from "../../domain/bundleComparison.js";
import { createEvidence } from "../../domain/evidence.js";
import type { EvidenceBundle } from "../../domain/evidenceBundle.js";
import { BUNDLE_COMPARISON_PROVIDER } from "../../domain/investigationProviders.js";
import { err, ok, type Result } from "../../domain/result.js";
import { unknownTarget } from "../../domain/targetIdentity.js";
import { dispatchQueuedInterrupts } from "../../process/queuedInterrupts.js";
import type { ArtifactResourceScope } from "../../resources/index.js";
import { parseAnalysisInput } from "../AnalysisInput.js";
import { readComparisonEvidenceBundles } from "../EvidenceBundleFiles.js";
import type { InvestigationWorkflowExecution } from "./InvestigationWorkflows.js";

const OPERATION = "compare_bundles";
const DIGEST_STEPS_PER_CHECKPOINT = 32;

export interface BundleComparisonSources {
  readonly left: EvidenceBundle;
  readonly right: EvidenceBundle;
  readonly recordPairs: Parameters<typeof compareBundles>[2];
}

export const readBundleComparisonSources = async (
  input: unknown,
  options: {
    readonly signal: AbortSignal;
    readonly resources: ArtifactResourceScope;
  },
): Promise<Result<BundleComparisonSources, AnalysisError>> => {
  const request = parseAnalysisInput(
    OPERATION,
    input,
    bundleComparisonMcpInputSchema,
    options.signal,
  );
  if (!request.ok) return request;
  const loaded = await readComparisonEvidenceBundles(
    request.value.left_bundle_path,
    request.value.right_bundle_path,
    options.signal,
    options.resources,
    OPERATION,
  );
  if (!loaded.ok) return loaded;
  return ok({ ...loaded.value, recordPairs: request.value.record_pairs });
};

export const compareBundleSources = async (
  { left, right, recordPairs }: BundleComparisonSources,
  signal?: AbortSignal,
): Promise<Result<ReturnType<typeof compareBundles>, AnalysisError>> => {
  try {
    if (signal === undefined)
      return ok(compareBundles(left, right, recordPairs));
    const steps = compareImmutableBundleSteps(left, right, recordPairs);
    try {
      let pending = 0;
      while (!signal.aborted) {
        const step = steps.next();
        if (step.done) return ok(step.value);
        if (pending++ % DIGEST_STEPS_PER_CHECKPOINT === 0)
          await dispatchQueuedInterrupts();
      }
      return err(cancelledBy(OPERATION, signal));
    } finally {
      steps.return(undefined as never);
    }
  } catch (cause: unknown) {
    if (cause instanceof AnalysisError) return err(cause);
    throw cause;
  }
};

export const bundleComparisonExecution = async (
  sources: BundleComparisonSources,
  signal: AbortSignal,
): Promise<Result<InvestigationWorkflowExecution, AnalysisError>> => {
  const compared = await compareBundleSources(sources, signal);
  if (!compared.ok) return compared;
  const comparison = compared.value;
  const { left, right, recordPairs } = sources;
  const byId = new Map<string, EvidenceBundle["records"][number]>();
  for (const bundle of [left, right])
    for (const record of bundle.records) byId.set(record.evidence_id, record);
  const evidence = createEvidence(
    unknownTarget("derived-from-linked-evidence"),
    BUNDLE_COMPARISON_PROVIDER,
    {
      predicateType: "rea.bundle-comparison",
      operation: OPERATION,
      parameters: {
        left_bundle_sha256: comparison.left_bundle_sha256,
        right_bundle_sha256: comparison.right_bundle_sha256,
        record_pairs: recordPairs,
      },
      result: comparison,
      confidence: "derived",
      authority: "analyst-inference",
      limitations: comparison.limitations,
      evidenceLinks: [...byId.keys()],
    },
  );
  return ok({ evidence, sources: [...byId.values()], unknown: undefined });
};
