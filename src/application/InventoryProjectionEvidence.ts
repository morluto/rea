import { unknownTarget } from "../domain/targetIdentity.js";
import { projectAndroidInventory } from "../domain/android/androidApplication.js";
import { projectHarmonyInventory } from "../domain/harmony/harmonyApplication.js";
import {
  ANDROID_APPLICATION_PROVIDER,
  HARMONY_APPLICATION_PROVIDER,
} from "../domain/investigationProviders.js";
import {
  resolveEvidenceRequest,
  type EvidenceLookup,
} from "./EvidenceInputResolver.js";
import type { ExecutionOptions } from "../ports/AnalysisProvider.js";
import type { AnalysisInputError } from "../domain/analysisErrorCore.js";
import type { AnalysisError } from "../domain/analysisErrorBase.js";
import {
  createEvidence,
  type Evidence,
  type EvidenceProvider,
  evidenceSubjectInput,
} from "../domain/evidence.js";
import type { JsonValue } from "../domain/jsonValue.js";
import type { ParsedInventorySet } from "../domain/artifactInventoryEvidence.js";
import {
  applicationInventoryProjectionInputSchema,
  readApplicationInventoryProjection,
} from "../domain/mobileApplicationGraphProjection.js";
import { ok, type Result } from "../domain/result.js";

interface InventoryProjectionResult {
  readonly root_sha256: string;
  readonly source_evidence_ids: readonly string[];
  readonly limitations: readonly string[];
}

export interface InventoryProjectionEvidenceResult {
  readonly evidence: Evidence;
  readonly sources: readonly Evidence[];
}

interface InventoryProjectionSpec<
  Output extends InventoryProjectionResult & JsonValue,
> {
  readonly project: (
    input: ParsedInventorySet,
  ) => Result<Output, AnalysisInputError>;
  readonly operation: string;
  readonly predicateType: string;
  readonly provider: EvidenceProvider;
}

type ProjectionEvidenceSpec = Omit<
  InventoryProjectionSpec<InventoryProjectionResult & JsonValue>,
  "project"
>;

export const resolveApplicationProjection = <
  Schema extends typeof applicationInventoryProjectionInputSchema,
>(
  operation: string,
  schema: Schema,
  rawInput: unknown,
  lookup: EvidenceLookup | undefined,
  signal: AbortSignal | undefined,
) => {
  const request = resolveEvidenceRequest(operation, rawInput, schema, lookup, {
    ...(signal === undefined ? {} : { signal }),
    completeProducers: ["inventory_artifact", "inspect_artifact"],
  });
  if (!request.ok) return request;
  const { input } = request.value;
  const source = readApplicationInventoryProjection(
    { inventory_evidence: input.inventory_evidence },
    operation,
  );
  return source.ok ? ok({ source: source.value, input }) : source;
};

export const applicationProjectionEvidence = <
  Output extends InventoryProjectionResult & JsonValue,
>(
  { predicateType, operation, provider }: ProjectionEvidenceSpec,
  source: ParsedInventorySet,
  result: Output,
  parameters: Readonly<Record<string, JsonValue>> = {},
): InventoryProjectionEvidenceResult => {
  const first = source.evidence[0];
  return {
    evidence: createEvidence(
      first === undefined
        ? unknownTarget("derived-from-linked-evidence")
        : evidenceSubjectInput(first.subject),
      provider,
      {
        predicateType,
        operation,
        parameters: {
          inventory_evidence_ids: [...result.source_evidence_ids],
          ...parameters,
        },
        result,
        rawResult: null,
        confidence: "inferred",
        authority: "analyst-inference",
        environment: null,
        limitations: result.limitations,
        evidenceLinks: result.source_evidence_ids,
      },
    ),
    sources: source.evidence,
  };
};

const createApplicationProjection =
  <Output extends InventoryProjectionResult & JsonValue>(
    spec: InventoryProjectionSpec<Output>,
  ) =>
  (
    rawInput: unknown,
    lookup?: EvidenceLookup,
    execution?: Pick<ExecutionOptions, "signal">,
  ): Result<InventoryProjectionEvidenceResult, AnalysisError> => {
    const resolved = resolveApplicationProjection(
      spec.operation,
      applicationInventoryProjectionInputSchema,
      rawInput,
      lookup,
      execution?.signal,
    );
    if (!resolved.ok) return resolved;
    const { source } = resolved.value;
    const projected = spec.project(source);
    return projected.ok
      ? ok(applicationProjectionEvidence(spec, source, projected.value))
      : projected;
  };

export const projectAndroidApplicationEvidence = createApplicationProjection({
  project: projectAndroidInventory,
  operation: "project_android_application_graph",
  predicateType: "rea.android-application-graph",
  provider: ANDROID_APPLICATION_PROVIDER,
});

export const projectHarmonyApplicationEvidence = createApplicationProjection({
  project: projectHarmonyInventory,
  operation: "project_harmony_application_graph",
  predicateType: "rea.harmony-application-graph",
  provider: HARMONY_APPLICATION_PROVIDER,
});
