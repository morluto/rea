import { fileOffsetRangeLocation } from "./binaryDiagnostics/artifactRange.js";
import {
  createEvidence,
  type Evidence,
  type EvidenceCreationOptions,
  type EvidenceLocation,
  type EvidenceProvider,
  type EvidenceSubjectTarget,
} from "../domain/evidence.js";

export interface FileInspectionReport {
  readonly artifact: { readonly path: string; readonly sha256: string };
  readonly limitations: readonly string[];
}

export const observedFileEvidence = (
  report: FileInspectionReport,
  provider: EvidenceProvider,
  operation: string,
  parameters: unknown,
  additionalLocations: readonly EvidenceLocation[] = [],
  subject: Pick<EvidenceSubjectTarget, "format" | "architecture"> = {
    format: "file",
  },
  creation?: EvidenceCreationOptions,
): Evidence =>
  createEvidence(
    {
      ...subject,
      path: report.artifact.path,
      sha256: report.artifact.sha256,
    },
    provider,
    {
      operation,
      parameters,
      result: report,
      confidence: "observed",
      limitations: report.limitations,
      locations: [
        { kind: "artifact-path", path: report.artifact.path },
        ...additionalLocations,
      ],
    },
    creation,
  );

export const observedFileEvidenceFor =
  (operation: string, selectParameters = (input: object) => input) =>
  (report: FileInspectionReport, provider: EvidenceProvider, input: object) =>
    observedFileEvidence(report, provider, operation, selectParameters(input));

export const observedWholeFileEvidenceFor =
  (operation: string, selectParameters: (input: object) => object) =>
  (
    report: FileInspectionReport & {
      readonly artifact: { readonly bytes: number };
    },
    provider: EvidenceProvider,
    input: object,
  ): Evidence =>
    observedFileEvidence(report, provider, operation, selectParameters(input), [
      fileOffsetRangeLocation(0, report.artifact.bytes),
    ]);
