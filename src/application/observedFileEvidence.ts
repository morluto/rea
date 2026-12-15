import { fileOffsetRangeLocation } from "./binaryDiagnostics/artifactRange.js";
import {
  createEvidence,
  type Evidence,
  type EvidenceLocation,
  type EvidenceProvider,
  type EvidenceSubjectTarget,
} from "../domain/evidence.js";

/** Report fields shared by file inspection Evidence producers. */
export interface FileInspectionReport {
  readonly artifact: { readonly path: string; readonly sha256: string };
  readonly limitations: readonly string[];
}

/** Bind a file inspection to its reported bytes and ordered source locations. */
export const observedFileEvidence = (
  report: FileInspectionReport,
  provider: EvidenceProvider,
  operation: string,
  parameters: unknown,
  additionalLocations: readonly EvidenceLocation[] = [],
  subject: Pick<EvidenceSubjectTarget, "format" | "architecture"> = {
    format: "file",
  },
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
  );

/** Build observed file Evidence with the caller's selected parameters. */
export const observedFileEvidenceFor =
  (operation: string, selectParameters = (input: object) => input) =>
  (report: FileInspectionReport, provider: EvidenceProvider, input: object) =>
    observedFileEvidence(report, provider, operation, selectParameters(input));

/** Build observed Evidence for an inspection that covers the full file. */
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
