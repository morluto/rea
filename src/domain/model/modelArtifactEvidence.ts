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
  report: ModelArtifact | ModelArtifactPartial,
  provider: EvidenceProvider,
  parameters: ModelArtifactInput,
): Evidence => {
  const source = report.artifact;
  const interrupted = "kind" in report;
  const qualification = interrupted
    ? "The interrupted read did not complete final file identity verification; digest and identity remain unknown."
    : source.sha256 === null
      ? "Full-file identity is unknown in header-only mode; normalized_result.artifact records a scoped header SHA-256 and exact source path/extent."
      : undefined;
  return createEvidence(
    interrupted || source.sha256 === null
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
        ...(interrupted
          ? []
          : [
              {
                kind: "file-offset-range" as const,
                start: 0,
                end: report.artifact.header_length,
              },
            ]),
      ],
      limitations: [
        ...(qualification === undefined ? [] : [qualification]),
        ...report.limitations,
      ],
    },
  );
};
