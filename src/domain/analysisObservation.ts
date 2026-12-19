import { unknownTarget } from "./targetIdentity.js";
import {
  createEvidence,
  evidenceEnvelopeForAdmission,
  type Evidence,
  type EvidenceAuthority,
  type EvidenceCreationOptions,
  type EvidenceLocation,
  type EvidenceProvider,
  type EvidenceSubjectTarget,
} from "./evidence.js";
import type { AnalysisProfileCommitment } from "./analysisProfile.js";
import type { JsonValue } from "./jsonValue.js";
import type { EvidenceRelationshipCoverage } from "./relationshipCoverage.js";

export interface AnalysisObservation {
  readonly result: JsonValue;
  readonly rawResult: JsonValue | null;
  readonly provider: EvidenceProvider;
  readonly analysisProfile?: AnalysisProfileCommitment;
  readonly limitations: readonly string[];
  readonly relationshipCoverage?: EvidenceRelationshipCoverage;
  readonly locations: readonly EvidenceLocation[];
  readonly sourceEvidence?: readonly Evidence[];
  readonly subject?: EvidenceSubjectTarget | null;
  readonly authority?: EvidenceAuthority;
}

const analysisExecutionEvidenceInput = (
  operation: string,
  input: unknown,
  execution: AnalysisObservation,
  confidence: "observed" | "derived",
) => ({
  operation,
  parameters: input,
  result: execution.result,
  rawResult: execution.rawResult,
  limitations: execution.limitations,
  ...(execution.analysisProfile === undefined
    ? {}
    : { analysisProfile: execution.analysisProfile }),
  ...(execution.relationshipCoverage === undefined
    ? {}
    : { relationshipCoverage: execution.relationshipCoverage }),
  ...(execution.authority === undefined
    ? {}
    : { authority: execution.authority }),
  locations: execution.locations,
  confidence,
});

export const analysisExecutionEnvelopeForAdmission = (
  operation: string,
  input: unknown,
  execution: AnalysisObservation,
  callerTarget?: EvidenceCreationOptions["callerTarget"],
) =>
  evidenceEnvelopeForAdmission(
    execution.subject ?? unknownTarget("not-observed"),
    execution.provider,
    analysisExecutionEvidenceInput(operation, input, execution, "observed"),
    callerTarget,
  );

export const createAnalysisExecutionEvidence = (
  operation: string,
  input: unknown,
  execution: AnalysisObservation,
  confidence: "observed" | "derived",
  options?: EvidenceCreationOptions & {
    readonly authority?: Evidence["authority"];
  },
): Evidence =>
  createEvidence(
    execution.subject ?? unknownTarget("not-observed"),
    execution.provider,
    {
      ...analysisExecutionEvidenceInput(
        operation,
        input,
        execution,
        confidence,
      ),
      evidenceLinks:
        execution.sourceEvidence?.map(({ evidence_id }) => evidence_id) ?? [],
      ...(options?.authority === undefined
        ? {}
        : { authority: options.authority }),
    },
    options,
  );

export const observedExecutionEvidence =
  (operation: string, input: unknown) =>
  (execution: AnalysisObservation): Evidence =>
    createAnalysisExecutionEvidence(operation, input, execution, "observed");
