import type { ExecutionOptions } from "../../ports/AnalysisProvider.js";
import type { DelphiBinaryPort } from "../../ports/binaryDiagnostics/DelphiBinaryPort.js";
import type { AnalysisError } from "../../domain/analysisErrorBase.js";
import type { Evidence } from "../../domain/evidence.js";
import {
  delphiBinarySchema,
  inspectDelphiBinaryInputSchema,
  type DelphiBinaryReport,
} from "../../domain/native/delphiBinary.js";
import type { Result } from "../../domain/result.js";
import { callerAnalysisParameters } from "../AnalysisInput.js";
import { executeArtifactInspection } from "../ArtifactInspectionExecution.js";
import { observedFileEvidence } from "../observedFileEvidence.js";
import { artifactRangeLocation, insideArtifact } from "./artifactRange.js";

const OPERATION = "inspect_delphi_binary";

/** Shared caller validation, output parsing and Evidence provenance for CLI/MCP. */
export class DelphiBinaryService {
  constructor(readonly provider: DelphiBinaryPort) {}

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
        inputSchema: inspectDelphiBinaryInputSchema,
        outputSchema: delphiBinarySchema,
        provider: this.provider,
        retainCompletedReport: true,
        invalidOutputMessage:
          "Delphi binary provider returned malformed output or changed artifact identity.",
        toParameters: (input) => input,
        validateReport: (report, parameters) =>
          report.artifact.path === parameters.path && validReport(report),
        buildEvidence: (value, identity, parameters) =>
          observedFileEvidence(
            value,
            identity,
            OPERATION,
            callerAnalysisParameters(rawInput)(parameters),
            resourceRanges(value).map(artifactRangeLocation),
            { format: "pe" },
          ),
      },
      rawInput,
      options,
    );
  }
}

/** The decoded resources: PACKAGEINFO, DVCLAL and each form stream. */
const resourceRanges = (report: DelphiBinaryReport) => [
  ...(report.package_info === null ? [] : [report.package_info]),
  ...(report.dvclal === null ? [] : [report.dvclal]),
  ...report.forms.items,
];

/** Every reported range and VMT lies inside the artifact. */
const validReport = (report: DelphiBinaryReport): boolean => {
  const inside = insideArtifact(report.artifact.bytes);
  return (
    resourceRanges(report).every(inside) &&
    report.vmt.classes.every((entry) =>
      inside({ offset: entry.vmt_offset, bytes: 0 }),
    )
  );
};
