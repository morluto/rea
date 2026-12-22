import type { AnalysisError } from "../../domain/analysisErrorBase.js";
import { createEvidence, type Evidence } from "../../domain/evidence.js";
import {
  inspectMfcRuntimeClassesInputSchema,
  mfcRuntimeClassesSchema,
} from "../../domain/native/mfcRuntimeClasses.js";
import { peSubjectArchitecture } from "../../domain/peMachine.js";
import type { Result } from "../../domain/result.js";
import type { ExecutionOptions } from "../../ports/AnalysisProvider.js";
import type { MfcRuntimeClassesPort } from "../../ports/binaryDiagnostics/MfcRuntimeClassesPort.js";
import { callerAnalysisParameters } from "../AnalysisInput.js";
import * as inspection from "../ArtifactInspectionExecution.js";
import { BinaryDiagnosticService } from "./BinaryDiagnosticService.js";

const OPERATION = "inspect_mfc_runtime_classes";

export class MfcRuntimeClassesService extends BinaryDiagnosticService<MfcRuntimeClassesPort> {
  inspect(
    rawInput: unknown,
    options?: ExecutionOptions,
  ): Promise<Result<Evidence, AnalysisError>> {
    const selectedParameters = callerAnalysisParameters(rawInput);
    return inspection.executeArtifactInspection(
      {
        operation: OPERATION,
        inputSchema: inspectMfcRuntimeClassesInputSchema,
        outputSchema: mfcRuntimeClassesSchema,
        provider: this.provider,
        invalidOutputMessage:
          "MFC runtime-class provider returned malformed output or changed artifact identity.",
        validateReport: inspection.reportAtPath(
          ({ page, classes }, { kind, offset, limit }) =>
            page.kind === kind &&
            page.offset === offset &&
            page.limit === limit &&
            page.returned === classes.length &&
            classes.length <= limit,
        ),
        buildEvidence: (value, identity, parameters) => {
          const { path, sha256 } = value.artifact;
          const architecture = peSubjectArchitecture(
            value.machine,
            value.format,
          );
          return createEvidence(
            {
              path,
              format: "pe",
              sha256,
              ...(architecture === undefined ? {} : { architecture }),
            },
            identity,
            {
              operation: OPERATION,
              parameters: selectedParameters(parameters),
              result: value,
              confidence: "derived",
              limitations: value.limitations,
              locations: [{ kind: "artifact-path", path }],
            },
          );
        },
      },
      rawInput,
      options,
    );
  }
}
