import type { ExecutionOptions } from "../../ports/AnalysisProvider.js";
import type { VisualBasicPort } from "../../ports/binaryDiagnostics/VisualBasicPort.js";
import type { AnalysisError } from "../../domain/analysisErrorBase.js";
import type { Evidence } from "../../domain/evidence.js";
import {
  inspectVisualBasicInputSchema,
  VB_CONTROL_INFO_BYTES,
  VB_ENTRY_STUB_BYTES,
  VB_GUI_TABLE_ENTRY_BYTES,
  VB_HEADER_BYTES,
  VB_OBJECT_INFO_BYTES,
  VB_OBJECT_TABLE_BYTES,
  VB_OPTIONAL_OBJECT_INFO_BYTES,
  VB_PROC_DSC_INFO_BYTES,
  VB_PROJECT_INFO_BYTES,
  VB_PUBLIC_OBJECT_DESCRIPTOR_BYTES,
  visualBasicSchema,
  type VisualBasicAnsiString,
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

/** Every reported structure, string and range lies inside the artifact. */
const validReport = (report: VisualBasicReport): boolean => {
  const inside = insideArtifact(report.artifact.bytes);
  const sized = (
    place: { readonly offset: number } | null | undefined,
    bytes: number,
  ) => (place === null || place === undefined ? [] : [{ ...place, bytes }]);
  // A name's text or hex is the bytes before its NUL, which may be a zero fill.
  const named = (name: VisualBasicAnsiString | null) =>
    name === null
      ? []
      : [
          {
            offset: name.offset,
            bytes: Math.max(
              1,
              name.text === null ? name.hex!.length / 2 : name.text.length,
            ),
          },
        ];
  const header = report.header;
  const ranges = [
    ...sized(report.entry, VB_ENTRY_STUB_BYTES),
    ...sized(header?.place, VB_HEADER_BYTES),
    ...(header === null
      ? []
      : [
          header.project_description,
          header.project_exe_name,
          header.project_help_file,
          header.project_name,
        ].flatMap(named)),
    ...sized(report.project?.place, VB_PROJECT_INFO_BYTES),
    ...sized(report.object_table?.place, VB_OBJECT_TABLE_BYTES),
    ...named(report.object_table?.project_name ?? null),
    ...report.objects.flatMap((object) => [
      ...sized(object.descriptor, VB_PUBLIC_OBJECT_DESCRIPTOR_BYTES),
      ...sized(object.info, VB_OBJECT_INFO_BYTES),
      ...sized(object.optional_info, VB_OPTIONAL_OBJECT_INFO_BYTES),
      ...named(object.name),
      ...object.method_names.flatMap(named),
      ...object.methods.flatMap((method) => [
        ...sized(method.descriptor, VB_PROC_DSC_INFO_BYTES),
        ...(method.pcode === null ? [] : [method.pcode]),
      ]),
      ...object.controls.flatMap((control) => [
        ...sized(control.place, VB_CONTROL_INFO_BYTES),
        ...named(control.name),
      ]),
    ]),
    ...report.gui_table.flatMap((entry) => [
      ...sized(entry.place, VB_GUI_TABLE_ENTRY_BYTES),
      ...(entry.form_data === null ? [] : [entry.form_data]),
    ]),
  ];
  return ranges.every(inside);
};
