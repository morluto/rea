import type { AnalysisError } from "../../domain/analysisErrorBase.js";
import { createEvidence, type Evidence } from "../../domain/evidence.js";
import {
  mapSoliditySourceInputSchema,
  soliditySourceMapReportSchema,
} from "../../domain/evm/soliditySourceMapInspection.js";
import type { Result } from "../../domain/result.js";
import type { ExecutionOptions } from "../../ports/AnalysisProvider.js";
import type { SoliditySourceMapPort } from "../../ports/evm/SoliditySourceMapPort.js";
import { callerAnalysisParameters } from "../AnalysisInput.js";
import { executeArtifactInspection } from "../ArtifactInspectionExecution.js";

const OPERATION = "map_solidity_source";

export class SoliditySourceMapService {
  constructor(readonly provider: SoliditySourceMapPort) {}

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
        inputSchema: mapSoliditySourceInputSchema,
        outputSchema: soliditySourceMapReportSchema,
        provider: this.provider,
        invalidOutputMessage:
          "Solidity source mapping returned malformed output or changed the selected files, contract, code kind or PCs.",
        validateReport: (report, input) =>
          report.artifact.path === input.path &&
          report.artifact.bytes <= input.max_artifact_bytes &&
          (input.expected_sha256 === undefined
            ? report.artifact_binding === "unverified"
            : report.artifact_binding === "matched" &&
              report.artifact.sha256 === input.expected_sha256) &&
          report.selection.source_unit === input.source_unit &&
          report.selection.contract === input.contract &&
          report.selection.code === input.code &&
          report.mappings.length === input.pcs.length &&
          report.mappings.every(({ pc }, index) => pc === input.pcs[index]) &&
          report.sources.length === (input.sources?.length ?? 0) &&
          report.sources.every(
            ({ name, path, bytes }, index) =>
              name === input.sources?.[index]?.name &&
              path === input.sources[index].path &&
              bytes <= input.max_source_bytes,
          ),
        buildEvidence: (report, identity, parameters) =>
          createEvidence(
            {
              path: report.artifact.path,
              format: "file",
              sha256: report.artifact.sha256,
            },
            identity,
            {
              operation: OPERATION,
              parameters: callerAnalysisParameters(rawInput)(parameters),
              result: report,
              confidence: "derived",
              limitations: report.limitations,
              locations: [report.artifact, ...report.sources].map(
                ({ path }) => ({ kind: "artifact-path", path }),
              ),
            },
          ),
      },
      rawInput,
      options,
    );
  }
}
