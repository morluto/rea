import { ArtifactProviderService } from "../ArtifactProviderService.js";
import type { ExecutionOptions } from "../../ports/AnalysisProvider.js";
import type { BeamPort } from "../../ports/erlang/BeamPort.js";
import type { AnalysisError } from "../../domain/analysisErrorBase.js";
import type { Evidence } from "../../domain/evidence.js";
import {
  inspectErlangBeamInputSchema,
  erlangBeamSchema,
  type ErlangBeam,
  type InspectErlangBeamInput,
} from "../../domain/erlang/beam.js";
import type { Result } from "../../domain/result.js";
import { observedFileEvidence } from "../observedFileEvidence.js";
import * as inspection from "../ArtifactInspectionExecution.js";
import {
  artifactRangeLocation,
  insideArtifact,
} from "../binaryDiagnostics/artifactRange.js";

const OPERATION = "inspect_erlang_beam";

export class BeamService extends ArtifactProviderService<BeamPort> {
  inspect(
    rawInput: unknown,
    options?: ExecutionOptions,
  ): Promise<Result<Evidence, AnalysisError>> {
    return inspection.executeArtifactInspection(
      {
        operation: OPERATION,
        inputSchema: inspectErlangBeamInputSchema,
        outputSchema: erlangBeamSchema,
        provider: this.provider,
        retainCompletedReport: true,
        invalidOutputMessage:
          "BEAM provider returned malformed output or changed artifact identity.",
        validateReport: inspection.reportAtPath(validReport),
        buildEvidence: (value, identity, parameters) =>
          observedFileEvidence(value, identity, OPERATION, parameters, [
            artifactRangeLocation(
              value.decompressed === undefined
                ? value.form.location
                : { offset: 0, bytes: value.artifact.bytes },
            ),
          ]),
      },
      rawInput,
      options,
    );
  }
}

const validReport = (
  report: ErlangBeam,
  { max_chunks, max_atoms, max_file_bytes }: InspectErlangBeamInput,
): boolean => {
  const moduleBytes = report.decompressed?.bytes ?? report.artifact.bytes;
  const inside = insideArtifact(moduleBytes);
  if (
    report.artifact.bytes > max_file_bytes ||
    moduleBytes > max_file_bytes ||
    report.coverage.examined_chunks > max_chunks ||
    report.chunks.length > max_chunks ||
    report.coverage.atoms > max_atoms ||
    (report.atoms !== null && report.atoms.length > max_atoms)
  )
    return false;
  if (!inside(report.form.location)) return false;
  if (report.code !== null && !inside(report.code.instructions)) return false;
  return report.chunks.every(
    (chunk) => inside(chunk.location) && inside(chunk.payload.location),
  );
};
