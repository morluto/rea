import type { ApplicationGraphEvidence } from "../../domain/javascript/javascriptApplicationEvidenceSchemas.js";
import type { JavaScriptSourceRange } from "../../domain/javascript/javascriptStaticAnalysisTypes.js";
import type { JavaScriptArtifactAnalysisScope } from "./JavaScriptArtifactAnalysisTypes.js";

const EXTRACTOR = {
  name: "rea-javascript-artifact-reconstruction",
  version: "1",
  executable_sha256: null,
} as const;

/** Coverage shape accepted by reconstruction evidence helpers. */
export type ReconstructionEvidenceCoverage =
  ApplicationGraphEvidence["coverage"];

/** Shared exact artifact location and bounded coverage for static evidence. */
export interface EvidenceInput {
  readonly sha256: string;
  readonly path: string;
  readonly operation: string;
  readonly coverage: ReconstructionEvidenceCoverage;
  readonly limitations?: readonly string[];
  readonly range?: JavaScriptSourceRange;
}

const createGraphEvidence = (
  {
    sha256,
    path,
    operation,
    coverage,
    limitations: inputLimitations,
  }: EvidenceInput,
  {
    range,
    limitations = [...(inputLimitations ?? [])],
    ...classification
  }: Pick<ApplicationGraphEvidence, "authority" | "state" | "confidence"> & {
    readonly range?: JavaScriptSourceRange | undefined;
    readonly limitations?: string[];
  },
): ApplicationGraphEvidence => ({
  ...classification,
  artifact: {
    available: true,
    artifact_id: `art_${sha256}`,
    sha256,
  },
  location: {
    available: true,
    value:
      range === undefined
        ? { kind: "artifact-path", path }
        : { kind: "source-range", source: path, ...range },
  },
  extractor: { ...EXTRACTOR, operation },
  coverage,
  limitations,
  evidence_ids: [],
});

/** Exact artifact-byte evidence for one safely inventoried local file. */
export const artifactObservationEvidence = (
  input: EvidenceInput,
): ApplicationGraphEvidence =>
  createGraphEvidence(input, {
    authority: "artifact-bytes",
    state: "observed",
    confidence: "exact",
  });

/** Exact AST syntax evidence with an actionable source range. */
export const astObservationEvidence = (
  input: EvidenceInput & { readonly range: JavaScriptSourceRange },
): ApplicationGraphEvidence =>
  createGraphEvidence(input, {
    authority: "ast-static-analysis",
    state: "observed",
    confidence: "exact",
    range: input.range,
    limitations: [
      ...(input.limitations ?? []),
      ...(input.coverage.status === "complete"
        ? []
        : [
            "AST coverage is incomplete; omitted or dynamic facts must not be interpreted as absence.",
          ]),
    ],
  });

/** Explicit static relationship inference; never promoted to observation. */
export const staticInferenceEvidence = (
  input: EvidenceInput & {
    readonly confidence?: "high" | "medium" | "low";
  },
): ApplicationGraphEvidence =>
  createGraphEvidence(input, {
    authority: "static-relationship-inference",
    state: "inferred",
    confidence: input.confidence ?? "high",
    range: input.range,
    limitations: [
      "Static syntax does not prove that this relationship executes at runtime.",
      ...(input.limitations ?? []),
    ],
  });

/** Unavailable static fact with the authority of its applicable processing phase. */
export const unavailableStaticEvidence = (
  input: EvidenceInput & {
    readonly authority: JavaScriptArtifactAnalysisScope["authority"];
    readonly limitation: string;
  },
): ApplicationGraphEvidence =>
  createGraphEvidence(input, {
    authority: input.authority,
    state: "unavailable",
    confidence: "unknown",
    limitations: [input.limitation, ...(input.limitations ?? [])],
  });
