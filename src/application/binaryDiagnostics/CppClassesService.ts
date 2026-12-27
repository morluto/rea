import type { AnalysisError } from "../../domain/analysisErrorBase.js";
import { elfArchitecture } from "../../domain/elfFixedHeader.js";
import type { Evidence, EvidenceProvider } from "../../domain/evidence.js";
import {
  cppClassesSchema,
  inspectCppClassesInputSchema,
  type CppClasses,
  type InspectCppClassesInput,
  type ItaniumClasses,
} from "../../domain/native/cppClasses.js";
import type { Result } from "../../domain/result.js";
import type { ExecutionOptions } from "../../ports/AnalysisProvider.js";
import type { CppClassesPort } from "../../ports/binaryDiagnostics/CppClassesPort.js";
import * as inspection from "../ArtifactInspectionExecution.js";
import { BinaryDiagnosticService } from "./BinaryDiagnosticService.js";
import { observedFileEvidence } from "../observedFileEvidence.js";
import { observedPeEvidence } from "./observedPeEvidence.js";

const OPERATION = "inspect_cpp_classes";

export class CppClassesService extends BinaryDiagnosticService<CppClassesPort> {
  inspect(
    rawInput: unknown,
    options?: ExecutionOptions,
  ): Promise<Result<Evidence, AnalysisError>> {
    return inspection.executeArtifactInspection(
      {
        operation: OPERATION,
        inputSchema: inspectCppClassesInputSchema,
        outputSchema: cppClassesSchema,
        provider: this.provider,
        retainCompletedReport: true,
        invalidOutputMessage:
          "C++ class provider returned malformed output or changed artifact identity.",
        validateReport: inspection.reportAtPath(validReport),
        buildEvidence: (value, identity, parameters) =>
          value.format === "elf"
            ? observedElfEvidence(value, identity, parameters)
            : observedPeEvidence(value, identity, OPERATION, parameters),
      },
      rawInput,
      options,
    );
  }
}

const observedElfEvidence = (
  report: ItaniumClasses,
  provider: EvidenceProvider,
  parameters: unknown,
): Evidence => {
  const architecture = elfArchitecture(report.machine);
  return observedFileEvidence(report, provider, OPERATION, parameters, [], {
    format: "elf",
    ...(architecture === undefined ? {} : { architecture }),
  });
};

const validReport = (
  report: CppClasses,
  input: InspectCppClassesInput,
): boolean => {
  const { coverage, page, classes } = report;
  const end = input.offset + classes.length;
  const selectable =
    report.source === "mfc" && input.kind === "mfc-serializable"
      ? report.coverage.serializable_classes
      : coverage.total_classes;
  return (
    selectable <= coverage.total_classes &&
    page.kind === input.kind &&
    page.offset === input.offset &&
    page.limit === input.limit &&
    page.returned === classes.length &&
    (input.name === undefined && input.function_address === undefined
      ? page.total === selectable
      : page.total <= selectable) &&
    classes.length ===
      Math.min(input.limit, Math.max(0, page.total - input.offset)) &&
    page.next_offset === (end < page.total ? end : null) &&
    classes.every(({ index }) => index < coverage.total_classes) &&
    (report.source !== "mfc"
      ? report.classes.every(({ vftables }) =>
          vftables.every(
            ({ slot_count: count, slots }) =>
              slots?.length === (input.slots ? count : undefined),
          ),
        )
      : report.classes.every(
          ({ vftable_link: link, vftables }) =>
            (link === "none") === (vftables.length === 0),
        ))
  );
};
