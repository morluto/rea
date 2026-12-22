import { MFC_RUNTIME_CLASSES_PROVIDER } from "../../domain/investigationProviders.js";
import {
  mfcRuntimeClassBudgetLimit,
  type InspectMfcRuntimeClassesInput,
} from "../../domain/native/mfcRuntimeClasses.js";
import type { ExecutionOptions } from "../../ports/AnalysisProvider.js";
import type { MfcRuntimeClassesPort } from "../../ports/binaryDiagnostics/MfcRuntimeClassesPort.js";
import { inspectScopedBufferedArtifact } from "../../providers/inspectBufferedArtifact.js";
import {
  ArtifactResourceScope,
  closeArtifactScope,
} from "../../resources/index.js";
import { parseMfcRuntimeClasses } from "./MfcRuntimeClassesParser.js";
import { projectPeBinaryFailure } from "./PeBinaryFailure.js";

const OPERATION = "inspect_mfc_runtime_classes";

export class MfcRuntimeClassesProvider implements MfcRuntimeClassesPort {
  readonly identity = MFC_RUNTIME_CLASSES_PROVIDER;
  readonly #resources = new ArtifactResourceScope();

  close(): Promise<void> {
    return closeArtifactScope(this.#resources, this.identity, OPERATION);
  }

  inspect(input: InspectMfcRuntimeClassesInput, options?: ExecutionOptions) {
    return inspectScopedBufferedArtifact(
      this.#resources,
      input,
      options,
      (bytes, artifact) =>
        parseMfcRuntimeClasses(bytes, artifact, input, options?.signal),
      (cause, _input, snapshot) =>
        projectPeBinaryFailure(
          cause,
          input,
          {
            operation: OPERATION,
            providerId: this.identity.id,
            fileCeiling: {
              parameterLimit: mfcRuntimeClassBudgetLimit(
                "max_file_bytes",
                input.max_file_bytes,
              ),
            },
            limits: ["max_file_bytes", "max_records"],
            limitRecovery: (parameter, { maximum_bytes, failure }) => ({
              retryable: false,
              limit: mfcRuntimeClassBudgetLimit(
                parameter,
                maximum_bytes,
                failure.limit.required,
              ),
            }),
          },
          snapshot,
        ),
    );
  }
}
