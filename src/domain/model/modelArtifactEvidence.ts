import { unknownTarget } from "../targetIdentity.js";
import {
  createEvidence,
  type Evidence,
  type EvidenceProvider,
} from "../evidence.js";
import type {
  ModelArtifact,
  ModelArtifactInput,
  ModelArtifactPartial,
} from "./modelArtifact.js";

/** One Evidence interpretation for success and observations retained by file finalization failures. */
export const createModelArtifactEvidence = (
  report: ModelArtifact,
  provider: EvidenceProvider,
  parameters: ModelArtifactInput,
): Evidence => {
  const source = report.artifact;
  return createEvidence(
    source.sha256 === null
      ? unknownTarget("not-observed")
      : { path: source.path, sha256: source.sha256, format: "file" },
    provider,
    {
      operation: "inspect_model_artifact",
      parameters: { path: parameters.path, hash: parameters.hash },
      result: report,
      confidence: "observed",
      locations: [
        { kind: "artifact-path", path: source.path },
        { kind: "file-offset-range", start: 0, end: source.header_length },
      ],
      limitations: [
        ...(source.sha256 === null
          ? [
              report.format === "ort"
                ? "The full-file Evidence subject is unset because hash full was not requested; normalized_result.artifact.header_sha256 commits to the complete bounded ORT container."
                : "Full-file identity is unknown in header-only mode; normalized_result.artifact records a scoped header SHA-256 and exact source path/extent.",
            ]
          : []),
        ...report.limitations,
      ],
    },
  );
};

/** Evidence for completed GGUF facts retained before final identity verification. */
export const createModelArtifactPartialEvidence = (
  partial: ModelArtifactPartial,
  provider: EvidenceProvider,
  parameters: ModelArtifactInput,
): Evidence =>
  createEvidence(unknownTarget("not-observed"), provider, {
    operation: "inspect_model_artifact",
    parameters: { path: parameters.path, hash: parameters.hash },
    result: partial,
    confidence: "observed",

    // Each retained row already owns its exact source offset and length.
    locations: [{ kind: "artifact-path", path: partial.artifact.path }],
    limitations: [
      "The interrupted read did not complete final file identity verification; digest and identity remain unknown.",
      ...partial.limitations,
    ],
  });
