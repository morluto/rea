import { isDeepStrictEqual } from "node:util";
import type { ExecutionOptions } from "../../ports/AnalysisProvider.js";
import type { NativeBuildProvenancePort } from "../../ports/binaryDiagnostics/NativeBuildProvenancePort.js";
import type { AnalysisError } from "../../domain/analysisErrorBase.js";
import { createEvidence, type Evidence } from "../../domain/evidence.js";
import {
  nativeBuildProvenanceFindingLimit,
  nativeBuildProvenanceLimitations,
  NATIVE_BUILD_PROVENANCE_SOURCES,
  nativeBuildProvenanceCoverage,
  inspectNativeBuildProvenanceInputSchema,
  nativeBuildProvenanceSchema,
  type InspectNativeBuildProvenanceInput,
  type NativeBuildProvenance,
} from "../../domain/native/nativeBuildProvenance.js";
import type { Result } from "../../domain/result.js";
import { executeArtifactInspection } from "../ArtifactInspectionExecution.js";

const OPERATION = "inspect_native_build_provenance";

/** Shared caller validation, output parsing, and Evidence provenance. */
export class NativeBuildProvenanceService {
  constructor(readonly provider: NativeBuildProvenancePort) {}

  close(): Promise<void> {
    return this.provider.close?.() ?? Promise.resolve();
  }

  inspect(
    rawInput: unknown,
    options?: ExecutionOptions,
  ): Promise<Result<Evidence, AnalysisError>> {
    return executeArtifactInspection(
      {
        operation: OPERATION,
        inputSchema: inspectNativeBuildProvenanceInputSchema,
        outputSchema: nativeBuildProvenanceSchema,
        provider: this.provider,
        invalidOutputMessage:
          "Build provenance provider returned malformed output or changed artifact identity.",
        toParameters: (input) => input,
        validateReport: (report, parameters) =>
          report.artifact.path === parameters.path &&
          validReport(report, parameters),
        buildEvidence: (value, identity, parameters) => {
          const locations = [
            { kind: "artifact-path" as const, path: value.artifact.path },
            ...value.findings.flatMap((finding) =>
              finding.location === null
                ? []
                : [
                    {
                      kind: "file-offset-range" as const,
                      start: finding.location.offset,
                      end: finding.location.offset + finding.location.bytes,
                    },
                  ],
            ),
          ];
          const derived = value.findings.some(
            (finding) => finding.confidence === "derived",
          );
          return createEvidence(
            {
              path: value.artifact.path,
              format: value.format,
              sha256: value.artifact.sha256,
              ...(value.architecture === null
                ? {}
                : { architecture: value.architecture }),
            },
            identity,
            {
              operation: OPERATION,
              parameters,
              result: value,
              confidence: derived ? "derived" : "observed",
              limitations: value.limitations,
              locations,
            },
          );
        },
      },
      rawInput,
      options,
    );
  }
}

const validReport = (
  report: NativeBuildProvenance,
  input: InspectNativeBuildProvenanceInput,
): boolean =>
  report.artifact.bytes <= input.max_file_bytes &&
  validPage(report, input) &&
  isDeepStrictEqual(
    report.limitations,
    nativeBuildProvenanceLimitations(
      input.max_findings,
      report.omitted_findings,
    ),
  ) &&
  validCollection(report, input) &&
  report.sources.every(
    (entry, index) => entry.source === NATIVE_BUILD_PROVENANCE_SOURCES[index],
  ) &&
  report.findings.every(
    (finding) =>
      finding.location === null ||
      finding.location.offset + finding.location.bytes <= report.artifact.bytes,
  );

/** The page is the one requested, and it lies inside the collected findings. */
const validPage = (
  { findings, coverage, omitted_findings, sources }: NativeBuildProvenance,
  input: InspectNativeBuildProvenanceInput,
): boolean =>
  coverage.offset === input.offset &&
  coverage.limit === input.limit &&
  coverage.returned_findings === findings.length &&
  findings.length <= input.limit &&
  findings.length ===
    Math.max(
      0,
      Math.min(input.limit, coverage.total_findings - input.offset),
    ) &&
  coverage.status === nativeBuildProvenanceCoverage(sources, omitted_findings);

/** Retained collection facts and recovery describe the caller's actual allowance. */
const validCollection = (
  { coverage, omitted_findings }: NativeBuildProvenance,
  input: InspectNativeBuildProvenanceInput,
): boolean =>
  coverage.total_findings <= input.max_findings &&
  (omitted_findings === 0
    ? coverage.omission_limits === undefined
    : coverage.total_findings === input.max_findings &&
      isDeepStrictEqual(coverage.omission_limits, [
        nativeBuildProvenanceFindingLimit(input.max_findings),
      ]));
