import type { ExecutionOptions } from "../../ports/AnalysisProvider.js";
import type { DevicetreePort } from "../../ports/binaryDiagnostics/DevicetreePort.js";
import type { AnalysisError } from "../../domain/analysisErrorBase.js";
import type { Evidence } from "../../domain/evidence.js";
import {
  inspectDevicetreeInputSchema,
  devicetreeSchema,
} from "../../domain/firmware/devicetree.js";
import type { Result } from "../../domain/result.js";
import { observedFileEvidenceFor } from "../observedFileEvidence.js";
import * as inspection from "../ArtifactInspectionExecution.js";

const OPERATION = "inspect_devicetree";

/** Shared caller validation, output parsing and Evidence provenance for CLI/MCP. */
export class DevicetreeService {
  constructor(readonly provider: DevicetreePort) {}

  close(): Promise<void> {
    return this.provider.close?.() ?? Promise.resolve();
  }

  inspect(
    rawInput: unknown,
    options?: ExecutionOptions,
  ): Promise<Result<Evidence, AnalysisError>> {
    return inspection.executeArtifactInspection(
      {
        operation: OPERATION,
        inputSchema: inspectDevicetreeInputSchema,
        outputSchema: devicetreeSchema,
        provider: this.provider,
        invalidOutputMessage:
          "devicetree provider returned malformed output or changed artifact identity.",
        validateReport: inspection.reportAtPath(
          (report, input) =>
            report.artifact.bytes <= input.max_file_bytes &&
            report.nodes.length <= input.max_nodes &&
            report.coverage.examined_properties <= input.max_properties,
        ),
        buildEvidence: observedFileEvidenceFor(OPERATION),
      },
      rawInput,
      options,
    );
  }
}
