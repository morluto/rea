import {
  jsonDiagnosticSpans,
  type DiagnosticMatches,
} from "../providers/TransportDiagnostic.js";
import {
  IDA_REDACTION_MARKER,
  IdaDiagnosticResourceError,
  writeIdaDiagnostic,
} from "./IdaDiagnosticWriter.js";

const redactDiagnostic =
  (format: "json" | "unclassified") =>
  (
    text: string,
    matches: DiagnosticMatches,
    replacement: string = IDA_REDACTION_MARKER,
  ): string =>
    writeIdaDiagnostic(
      text,
      jsonDiagnosticSpans(
        text,
        matches,
        format,
        (input, required) =>
          new IdaDiagnosticResourceError(input, required, "json-character-run"),
      ),
      replacement,
    );

export const redactIdaJsonDiagnostic = redactDiagnostic("json");
export const redactIdaUnclassifiedDiagnostic = redactDiagnostic("unclassified");
