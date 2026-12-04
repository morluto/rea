import type { ExecutionOptions } from "../../ports/AnalysisProvider.js";
import type { VisualBasicPort } from "../../ports/binaryDiagnostics/VisualBasicPort.js";
import type { AnalysisError } from "../../domain/analysisErrorBase.js";
import type { Evidence } from "../../domain/evidence.js";
import {
  inspectVisualBasicInputSchema,
  VB_HEADER_BYTES,
  visualBasicSchema,
  type VisualBasicReport,
} from "../../domain/native/visualBasic.js";
import type { Result } from "../../domain/result.js";
import { callerAnalysisParameters } from "../AnalysisInput.js";
import { executeArtifactInspection } from "../ArtifactInspectionExecution.js";
import { observedFileEvidence } from "../observedFileEvidence.js";
import { artifactRangeLocation, insideArtifact } from "./artifactRange.js";

const OPERATION = "inspect_visual_basic";

/** Shared caller validation, output parsing and Evidence provenance for CLI/MCP. */
export class VisualBasicService {
  constructor(readonly provider: VisualBasicPort) {}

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
        inputSchema: inspectVisualBasicInputSchema,
        outputSchema: visualBasicSchema,
        provider: this.provider,
        retainCompletedReport: true,
        invalidOutputMessage:
          "Visual Basic provider returned malformed output or changed artifact identity.",
        toParameters: (input) => input,
        validateReport: (report, parameters) =>
          report.artifact.path === parameters.path && validReport(report),
        buildEvidence: (value, identity, parameters) =>
          observedFileEvidence(
            value,
            identity,
            OPERATION,
            callerAnalysisParameters(rawInput)(parameters),
            headerRange(value),
            {
              format: "pe",
              ...(value.architecture === null
                ? {}
                : { architecture: value.architecture }),
            },
          ),
      },
      rawInput,
      options,
    );
  }
}

/** The VBHeader's file range, the structure every other one is reached from. */
const headerRange = (report: VisualBasicReport) =>
  report.header === null
    ? []
    : [
        artifactRangeLocation({
          offset: report.header.place.offset,
          bytes: VB_HEADER_BYTES,
        }),
      ];

/** Every reported file offset and range lies inside the artifact. */
const validReport = (report: VisualBasicReport): boolean => {
  const inside = insideArtifact(report.artifact.bytes);
  const places = [
    report.entry,
    report.header?.place,
    report.project?.place,
    report.object_table?.place,
    ...report.objects.flatMap((object) => [
      object.descriptor,
      object.info,
      object.optional_info,
      ...object.controls.map((control) => control.place),
      ...object.methods.map((method) => method.descriptor),
    ]),
    ...report.gui_table.map((entry) => entry.place),
  ];
  const ranges = [
    ...report.objects.flatMap((object) =>
      object.methods.map((method) => method.pcode),
    ),
    ...report.gui_table.map((entry) => entry.form_data),
  ];
  return (
    places.every(
      (place) =>
        place === null ||
        place === undefined ||
        inside({ offset: place.offset, bytes: 0 }),
    ) && ranges.every((range) => range === null || inside(range))
  );
};
