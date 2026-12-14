import { ArtifactProviderService } from "../ArtifactProviderService.js";
import type { ExecutionOptions } from "../../ports/AnalysisProvider.js";
import type { AndroidBugreportPort } from "../../ports/android/AndroidBugreportPort.js";
import type { AnalysisError } from "../../domain/analysisErrorBase.js";
import type { Evidence } from "../../domain/evidence.js";
import {
  androidBugreportSchema,
  inspectAndroidBugreportInputSchema,
  type AndroidBugreport,
  type InspectAndroidBugreportInput,
} from "../../domain/android/bugreport.js";
import type { Result } from "../../domain/result.js";
import { callerAnalysisParameters } from "../AnalysisInput.js";
import { observedFileEvidenceFor } from "../observedFileEvidence.js";
import * as inspection from "../ArtifactInspectionExecution.js";

const OPERATION = "inspect_android_bugreport";

/** Shared caller validation, output parsing and Evidence provenance for CLI/MCP. */
export class AndroidBugreportService extends ArtifactProviderService<AndroidBugreportPort> {
  inspect(
    rawInput: unknown,
    options?: ExecutionOptions,
  ): Promise<Result<Evidence, AnalysisError>> {
    const selectedParameters = callerAnalysisParameters(rawInput);
    return inspection.executeArtifactInspection(
      {
        operation: OPERATION,
        inputSchema: inspectAndroidBugreportInputSchema,
        outputSchema: androidBugreportSchema,
        provider: this.provider,
        // A finished index survives a failure while the file is closed.
        retainCompletedReport: true,
        invalidOutputMessage:
          "Android bugreport provider returned malformed output or changed artifact identity.",
        validateReport: inspection.reportAtPath(validReport),
        buildEvidence: observedFileEvidenceFor(OPERATION, selectedParameters),
      },
      rawInput,
      options,
    );
  }
}

/** A report must stay inside the caller's budgets and describe one scan. */
const validReport = (
  report: AndroidBugreport,
  input: Pick<
    InspectAndroidBugreportInput,
    "max_file_bytes" | "max_entries" | "max_report_bytes" | "max_records"
  >,
): boolean => {
  const records =
    report.sections.length +
    report.services.length +
    report.unmatched_durations.length;
  if (
    report.artifact.bytes > input.max_file_bytes ||
    report.coverage.entries > input.max_entries ||
    report.coverage.examined_report_bytes > input.max_report_bytes ||
    records > input.max_records
  )
    return false;
  // Index records exist only for a report that was scanned.
  if (report.main_report === null)
    return records === 0 && report.header === null;
  return (
    report.coverage.entries === report.contents.length &&
    report.coverage.examined_report_bytes === report.main_report.bytes &&
    report.services.every(
      ({ section }) => section === null || section < report.sections.length,
    )
  );
};
