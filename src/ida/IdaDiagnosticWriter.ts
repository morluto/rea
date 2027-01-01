import { constants } from "node:buffer";
import { AnalysisResourceConstraintError } from "../domain/analysisErrorCore.js";
import type { ExplicitValueSpan } from "../domain/explicitSensitiveValues.js";
import { redactedDiagnosticParts } from "../providers/TransportDiagnostic.js";
import { bufferedJsonParts } from "../domain/jsonSerialization.js";

export const IDA_REDACTION_MARKER = "[redacted transport credential]";

type DiagnosticRepresentation = "redacted-output" | "json-character-run";

export class IdaDiagnosticResourceError extends AnalysisResourceConstraintError {
  constructor(
    inputCodeUnits: number,
    representedCodeUnits: number,
    representation: DiagnosticRepresentation = "redacted-output",
  ) {
    super(
      "ida_diagnostic_redaction",
      "memory",
      representation === "redacted-output"
        ? "Redacted IDA diagnostics exceed the runtime's maximum string length."
        : "Temporary IDA diagnostic JSON character decoding exceeds the runtime's maximum string length.",
      {
        boundary: "ida-diagnostic-redaction",
        representation,
        input_code_units: inputCodeUnits,
        ...(representation === "redacted-output"
          ? { output_code_units_at_least: representedCodeUnits }
          : { json_decoding_code_units_at_least: representedCodeUnits }),
        max_string_code_units: constants.MAX_STRING_LENGTH,
      },
    );
  }
}

export const joinIdaDiagnosticParts = (
  parts: Iterable<string>,
  inputCodeUnits: number,
): string => {
  function* checkedParts(): Generator<string> {
    let outputCodeUnits = 0;
    for (const part of parts) {
      outputCodeUnits += part.length;
      if (outputCodeUnits > constants.MAX_STRING_LENGTH)
        throw new IdaDiagnosticResourceError(inputCodeUnits, outputCodeUnits);
      yield part;
    }
  }
  return [...bufferedJsonParts(checkedParts())].join("");
};

export const writeIdaDiagnostic = (
  text: string,
  matches: Iterable<ExplicitValueSpan>,
  replacement: string = IDA_REDACTION_MARKER,
): string =>
  joinIdaDiagnosticParts(
    redactedDiagnosticParts(text, matches, replacement),
    text.length,
  );
