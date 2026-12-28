import { BinaryDiagnosticService } from "./BinaryDiagnosticService.js";
import type { ExecutionOptions } from "../../ports/AnalysisProvider.js";
import type { PeRichHeaderPort } from "../../ports/binaryDiagnostics/PeRichHeaderPort.js";
import type { AnalysisError } from "../../domain/analysisErrorBase.js";
import type { Evidence } from "../../domain/evidence.js";
import {
  inspectPeRichHeaderInputSchema,
  PE_RICH_HEADER_ENTRY_BYTES,
  PE_RICH_HEADER_FOOTER_BYTES,
  PE_RICH_HEADER_START_BYTES,
  peRichHeaderSchema,
  type PeRichHeader,
} from "../../domain/native/peRichHeader.js";
import { artifactRangeLocation } from "./artifactRange.js";
import { observedPeEvidence } from "./observedPeEvidence.js";
import type { Result } from "../../domain/result.js";
import { callerAnalysisParameters } from "../AnalysisInput.js";
import * as inspection from "../ArtifactInspectionExecution.js";

const OPERATION = "inspect_pe_rich_header";
const DOS_HEADER_BYTES = 64;

export class PeRichHeaderService extends BinaryDiagnosticService<PeRichHeaderPort> {
  inspect(
    rawInput: unknown,
    options?: ExecutionOptions,
  ): Promise<Result<Evidence, AnalysisError>> {
    return inspection.executeArtifactInspection(
      {
        operation: OPERATION,
        inputSchema: inspectPeRichHeaderInputSchema,
        outputSchema: peRichHeaderSchema,
        provider: this.provider,
        retainCompletedReport: true,
        invalidOutputMessage:
          "PE Rich header provider returned malformed output or changed artifact identity.",
        validateReport: inspection.reportAtPath(validReport),
        buildEvidence: (value, identity, parameters) => {
          const record = recordRange(value);
          return observedPeEvidence(
            value,
            identity,
            OPERATION,
            callerAnalysisParameters(rawInput)(parameters),
            record === null ? [] : [artifactRangeLocation(record)],
          );
        },
      },
      rawInput,
      options,
    );
  }
}

const recordRange = (
  report: PeRichHeader,
): { offset: number; bytes: number } | null => {
  const record = report.rich_header;
  if (record.state === "absent") return null;
  return record.state === "present" ? record.location : record.footer_location;
};

const validReport = (
  report: PeRichHeader,
  input: { max_entries: number },
): boolean => {
  const pe = report.pe_header_offset;
  if (pe < DOS_HEADER_BYTES || pe > report.artifact.bytes - 24) return false;
  const record = report.rich_header;
  if (record.state === "absent") return true;
  const footer = record.footer_location;
  if (
    footer.bytes !== PE_RICH_HEADER_FOOTER_BYTES ||
    footer.offset % 4 !== 0 ||
    footer.offset < DOS_HEADER_BYTES ||
    footer.offset > pe - footer.bytes
  )
    return false;
  if (record.state === "malformed") return true;
  const { location, entries } = record;
  return (
    entries.length <= input.max_entries &&
    location.offset >= DOS_HEADER_BYTES &&
    location.bytes ===
      PE_RICH_HEADER_START_BYTES +
        entries.length * PE_RICH_HEADER_ENTRY_BYTES +
        PE_RICH_HEADER_FOOTER_BYTES &&
    location.offset + location.bytes === footer.offset + footer.bytes &&
    record.checksum.matches === (record.checksum.computed === record.key)
  );
};
