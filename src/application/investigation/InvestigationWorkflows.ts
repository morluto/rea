import type { z } from "zod";
import type { ResolvedEvidenceRequestInput } from "../../domain/evidenceInputContract.js";
import { unknownTarget } from "../../domain/targetIdentity.js";
import {
  callPathRequestSchema,
  staticRuntimeCorrelationRequestSchema,
} from "../../contracts/investigationInputContracts.js";
import {
  changedBehaviorInputSchema,
  findChangedBehavior,
} from "../../domain/changedBehavior.js";
import { buildCallPath } from "../../domain/callPath.js";
import { correlateStaticAndRuntime } from "../../domain/staticRuntimeCorrelation.js";
import { verifyReconstruction } from "../../domain/reconstructionVerification.js";
import { reconstructionVerificationInputSchema } from "../../domain/reconstructionVerificationSchemas.js";
import { analysisInputErrorFromIssues } from "../../domain/inputIssueProjection.js";
import {
  createEvidence,
  type Evidence,
  type EvidenceObservationInput,
  type EvidenceProvider,
} from "../../domain/evidence.js";
import { createAnalysisProfile } from "../../domain/analysisProfile.js";
import { readImmutableEvidence } from "../../domain/evidenceValidation.js";
import { AnalysisError } from "../../domain/analysisErrorBase.js";
import {
  CALL_PATH_PROVIDER,
  CHANGED_BEHAVIOR_PROVIDER,
  RECONSTRUCTION_PROVIDER,
  STATIC_RUNTIME_PROVIDER,
} from "../../domain/investigationProviders.js";
import type { RecordUnknownInput } from "../../domain/residualUnknown.js";
import { err, ok, type Result } from "../../domain/result.js";
import { resolveEvidenceRequest } from "../EvidenceInputResolver.js";
import type { EvidenceReader } from "./InvestigationRecordPort.js";
import type { EvidenceWorkflowExecution } from "./EvidenceWorkflowExecution.js";
import { resolveInvestigationEvidenceClosure } from "./InvestigationEvidence.js";
import { workflowUnknownInput } from "./WorkflowUnknown.js";

export interface InvestigationWorkflowExecution extends EvidenceWorkflowExecution {
  readonly unknown: RecordUnknownInput | undefined;
}

type Reader = Pick<EvidenceReader, "evidenceForAnalysis">;
type UnknownDescription = {
  readonly unresolved: boolean;
  readonly question: string;
  readonly domain: string;
  readonly requiredAuthority: "shipped-artifact" | "controlled-replay" | null;
  readonly requiredConfidence: "observed" | "derived";
  readonly probes: readonly {
    readonly operation: string;
    readonly rationale: string;
  }[];
};

type InvestigationObservation = Omit<
  EvidenceObservationInput,
  "authority" | "limitations" | "evidenceLinks" | "result"
> & {
  readonly provider: EvidenceProvider;
  readonly result: {
    readonly evidence_links: readonly string[];
    readonly limitations: readonly string[];
  };
};

const retainedEvidenceWorkflow =
  <Schema extends z.ZodType>(
    operation: string,
    schema: Schema,
    project: (
      input: ResolvedEvidenceRequestInput<z.output<Schema>>,
      reader: Reader,
    ) => Result<InvestigationWorkflowExecution, AnalysisError>,
  ) =>
  (
    input: unknown,
    reader: Reader,
    signal?: AbortSignal,
  ): Result<InvestigationWorkflowExecution, AnalysisError> => {
    const selected = resolveEvidenceRequest(
      operation,
      input,
      schema,
      reader.evidenceForAnalysis.bind(reader),
      {
        ...(signal === undefined ? {} : { signal }),
        referenceScope: "retained-closure",
        readEvidence: readImmutableEvidence,
      },
    );
    if (!selected.ok) return selected;
    try {
      return project(selected.value.input, reader);
    } catch (cause: unknown) {
      if (cause instanceof AnalysisError) return err(cause);
      throw cause;
    }
  };

const finish = (
  reader: Reader,
  sources: readonly Evidence[],
  { provider, result, ...observation }: InvestigationObservation,
  description: UnknownDescription,
): Result<InvestigationWorkflowExecution, AnalysisError> => {
  const closure = resolveInvestigationEvidenceClosure(
    reader,
    result.evidence_links,
    sources,
  );
  if (!closure.ok) return closure;
  const evidence = createEvidence(
    unknownTarget("derived-from-linked-evidence"),
    provider,
    {
      ...observation,
      result,
      authority: "analyst-inference",
      limitations: result.limitations,
      evidenceLinks: closure.value,
    },
  );
  if (!description.unresolved)
    return ok({ evidence, sources, unknown: undefined });
  const unknown = workflowUnknownInput(evidence.evidence_id, {
    question: description.question,
    severity: "high",
    domain: description.domain,
    required_authority: description.requiredAuthority,
    required_confidence: description.requiredConfidence,
    required_environment: null,
    recommended_probes: [...description.probes],
    relationships: [],
  });
  return unknown.ok
    ? ok({ evidence, sources, unknown: unknown.value })
    : unknown;
};

/** Compose exact existing dossiers without starting a provider or resending payloads. */
export const buildCallPathEvidence = retainedEvidenceWorkflow(
  "build_call_path",
  callPathRequestSchema,
  (input, reader) => {
    const result = buildCallPath(input);
    const sources = input.functions;
    return finish(
      reader,
      sources,
      {
        provider: CALL_PATH_PROVIDER,
        predicateType: "rea.call-path",
        operation: "build_call_path",
        analysisProfile: createAnalysisProfile(CALL_PATH_PROVIDER, {
          workflow_revision: 2,
        }),
        parameters: {
          start: input.start.address,
          goal: input.goal.address,
          // Omission and an explicit count preference are different requests, so
          // record one only when the caller selected it. The effective default is
          // applied by buildCallPath, where the count is consumed.
          ...(input.max_paths === undefined
            ? {}
            : { max_paths: input.max_paths }),
        },
        result,
        confidence: "derived",
      },
      {
        unresolved: result.status === "unknown",
        question:
          "Can the requested call path be established from complete analysis?",
        domain: "call-path",
        requiredAuthority: "shipped-artifact",
        requiredConfidence: "derived",
        probes: [
          {
            operation: "analyze_function",
            rationale:
              "Inspect reachable code and compare independent provider observations where call discovery is uncertain.",
          },
        ],
      },
    );
  },
);

/** Aggregate caller-selected comparisons and preserve their exact source closure. */
export const findChangedBehaviorEvidence = retainedEvidenceWorkflow(
  "find_changed_behavior",
  changedBehaviorInputSchema,
  (input, reader) => {
    const { result, comparisonEvidenceIds } = findChangedBehavior(input);
    const sources = input.comparisons;
    return finish(
      reader,
      sources,
      {
        provider: CHANGED_BEHAVIOR_PROVIDER,
        predicateType: "rea.changed-behavior",
        operation: "find_changed_behavior",
        parameters: { comparison_evidence_ids: [...comparisonEvidenceIds] },
        result,
        confidence: "derived",
      },
      {
        unresolved:
          result.behavior_status === "unknown" ||
          result.behavior_status === "truncated",
        question:
          "Did both versions behave the same under a complete controlled replay?",
        domain: "changed-behavior",
        requiredAuthority: "controlled-replay",
        requiredConfidence: "observed",
        probes: [
          {
            operation: "capture_process_scenario",
            rationale:
              "Capture both versions under the same bounded scenario and environment.",
          },
        ],
      },
    );
  },
);

/** Keep correlation hypotheses explicit while resolving record transport centrally. */
export const correlateStaticAndRuntimeEvidence = retainedEvidenceWorkflow(
  "correlate_static_and_runtime",
  staticRuntimeCorrelationRequestSchema,
  (input, reader) => {
    const sources = [...input.static_comparisons, ...input.runtime_comparisons];
    const supplied = new Map(
      sources.map((source) => [source.evidence_id, source]),
    );
    const result = correlateStaticAndRuntime(input, {
      sourceEvidence: (id) =>
        supplied.get(id) ?? reader.evidenceForAnalysis(id),
    });
    return finish(
      reader,
      sources,
      {
        provider: STATIC_RUNTIME_PROVIDER,
        predicateType: "rea.static-runtime-correlation",
        operation: "correlate_static_and_runtime",
        parameters: { mapping_count: input.mappings.length },
        result,
        confidence: "inferred",
      },
      {
        unresolved:
          result.status === "unknown" || result.status === "truncated",
        question: "Does runtime behavior match the available static analysis?",
        domain: "static-runtime-correlation",
        requiredAuthority: null,
        requiredConfidence: "derived",
        probes: [
          {
            operation: "capture_process_scenario",
            rationale:
              "Repeat runtime observations and complete the mapped static comparison Evidence.",
          },
        ],
      },
    );
  },
);

/**
 * Verify a reconstruction specification against the session's immutable
 * Evidence bundle. The verification reads the bundle in place, so it retains
 * no sources; its links name the exact session records it relied on.
 */
export const verifyReconstructionEvidence = (
  input: unknown,
  reader: Pick<
    EvidenceReader,
    "evidenceForAnalysis" | "immutableEvidenceBundle"
  >,
): Result<InvestigationWorkflowExecution, AnalysisError> => {
  const parsed = reconstructionVerificationInputSchema.safeParse(input);
  if (!parsed.success)
    return err(
      analysisInputErrorFromIssues(
        "verify_reconstruction",
        parsed.error.issues,
        input,
        { cause: parsed.error },
      ),
    );
  try {
    const result = verifyReconstruction(
      parsed.data.specification,
      reader.immutableEvidenceBundle(),
    );
    return finish(
      reader,
      [],
      {
        provider: RECONSTRUCTION_PROVIDER,
        predicateType: "rea.reconstruction-verification",
        operation: "verify_reconstruction",
        analysisProfile: createAnalysisProfile(RECONSTRUCTION_PROVIDER, {
          workflow_revision: 2,
        }),
        parameters: {
          specification_sha256: result.specification_sha256,
          claim_ids: parsed.data.specification.claims.map(
            ({ claim_id: id }) => id,
          ),
        },
        result,
        confidence: "derived",
      },
      {
        unresolved: result.status === "unknown",
        question: "Does the reconstruction satisfy every declared claim?",
        domain: "reconstruction-verification",
        requiredAuthority: null,
        requiredConfidence: "derived",
        probes: result.recommended_probes.map(({ operation, rationale }) => ({
          operation,
          rationale,
        })),
      },
    );
  } catch (cause: unknown) {
    if (cause instanceof AnalysisError) return err(cause);
    throw cause;
  }
};
