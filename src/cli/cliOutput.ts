import {
  declaredSensitiveValues,
  parseCliGlobalArguments,
  VALUED_OUTPUT_FLAGS,
  type CliGlobalArguments,
} from "../cliBuiltinArguments.js";
import { quoteYamlString } from "../domain/yamlString.js";
import { PRODUCT_IDENTITY } from "../identity.js";
import { redactExplicitText } from "../domain/explicitSensitiveValues.js";
import { formatCliOutput, terminateCliOutput } from "./cliOutputFormatter.js";
import {
  parseOutputFilter,
  type OutputFilterSelection,
  type OutputFilterError,
} from "./outputFilter.js";
import type { Result } from "../domain/result.js";

import { jsonOutputParts } from "./jsonOutput.js";
import { jsonLinesErrorRecord } from "./jsonLines.js";
import {
  versionReport,
  type VersionReportHost,
} from "../domain/versionReport.js";

const UNSUPPORTED_OUTPUT_COMBINATION_MESSAGE =
  "Token windows cannot preserve structured output. Remove --token-limit/--token-offset and use --filter-output or command pagination.";

type StructuredOutputFormat = "json" | "jsonl" | "yaml";
export const CLI_DOCUMENT_OUTPUT_FORMATS = [
  "toon",
  "json",
  "yaml",
  "md",
  "jsonl",
] as const;
export const CLI_OUTPUT_FORMATS = [
  ...CLI_DOCUMENT_OUTPUT_FORMATS,
  "csv",
  "tsv",
] as const;
export type CliOutputFormat = (typeof CLI_OUTPUT_FORMATS)[number];
export const isTableFormat = (format: string) =>
  format === "csv" || format === "tsv";
const CLI_OUTPUT_FORMAT_SET: ReadonlySet<string> = new Set(CLI_OUTPUT_FORMATS);

const isCliOutputFormat = (value: string): value is CliOutputFormat =>
  CLI_OUTPUT_FORMAT_SET.has(value);

export const renderCliDocument = (
  value: unknown,
  format: CliOutputFormat,
  stdoutIsTerminal: boolean,
): string =>
  format === "json" || format === "jsonl"
    ? [...jsonOutputParts(value, format, stdoutIsTerminal)].join("")
    : terminateCliOutput(formatCliOutput(value, format), format);

export type CliOutputArgumentValidation =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly format: StructuredOutputFormat;
      readonly code:
        | "UNSUPPORTED_OUTPUT_COMBINATION"
        | "INVALID_OUTPUT_FILTER"
        | "INVALID_OUTPUT_VALUE"
        | "MISSING_OUTPUT_VALUE";
      readonly message: string;
      readonly remediation?: { readonly action: string };
    };

interface CliOutputControls {
  readonly filterOutput: string | undefined;
  readonly filterSelections:
    | Result<readonly OutputFilterSelection[], OutputFilterError>
    | undefined;
  readonly columns: readonly string[] | undefined;
  readonly format: CliOutputFormat;
  readonly formatExplicit: boolean;
  readonly fullOutput: boolean;
  readonly missingValue: string | undefined;
  readonly invalidValue: string | undefined;
  readonly tokenCount: boolean;
  readonly tokenWindow: boolean;
  readonly tokenLimit: number | undefined;
  readonly tokenOffset: number | undefined;
}

export interface ParsedCliOutputArguments extends CliOutputControls {
  readonly validation: CliOutputArgumentValidation;
  readonly versionReportFormat: CliOutputFormat | "bare" | undefined;
}

export const CLI_SINGLE_REPORT_FORMATS = CLI_DOCUMENT_OUTPUT_FORMATS.filter(
  (format) => format !== "jsonl",
);
export const CLI_REPORT_WITH_TABLES_FORMATS = CLI_OUTPUT_FORMATS.filter(
  (format) => format !== "jsonl",
);

export const validateReportOutput = (
  output: ParsedCliOutputArguments,
  formats: readonly CliOutputFormat[] | undefined,
  recordStream = false,
): CliOutputArgumentValidation => {
  if (!output.validation.ok) return output.validation;
  if (recordStream) {
    if (
      (!output.formatExplicit || output.format === "jsonl") &&
      !output.fullOutput &&
      !output.tokenCount &&
      !output.tokenWindow &&
      output.filterOutput === undefined &&
      output.columns === undefined
    )
      return output.validation;
    return {
      ok: false,
      format: output.format === "jsonl" ? "jsonl" : "json",
      code: "UNSUPPORTED_OUTPUT_COMBINATION",
      message: "Batch writes one complete JSONL record per call.",
      remediation: {
        action: "Remove global output controls or use only --format jsonl.",
      },
    };
  }
  if (formats === undefined || formats.includes(output.format))
    return output.validation;
  const action = "Use --format json for the complete report.";
  return {
    ok: false,
    format: output.format === "jsonl" ? "jsonl" : "json",
    code: "UNSUPPORTED_OUTPUT_COMBINATION",
    message: `This report does not support --format ${output.format}. ${action}`,
    remediation: { action },
  };
};

export const parseCliOutputArguments = (
  arguments_: readonly string[],
): ParsedCliOutputArguments =>
  readCliOutputArguments(parseCliGlobalArguments(arguments_));

export const structuredOutputRequested = (
  controls: Pick<
    ParsedCliOutputArguments,
    "formatExplicit" | "fullOutput" | "tokenCount" | "filterOutput"
  >,
): boolean =>
  controls.formatExplicit ||
  controls.fullOutput ||
  controls.tokenCount ||
  controls.filterOutput !== undefined;

const nonControlIndices = (global: CliGlobalArguments): ReadonlySet<number> =>
  new Set([...global.timingIndices, ...global.optionValueIndices]);

export const readCliOutputArguments = (
  global: CliGlobalArguments,
): ParsedCliOutputArguments => {
  const { arguments: tokens, globalsEnd } = global;
  const values = new Set(global.outputValues.map(({ index }) => index));
  const skipped = nonControlIndices(global);
  const rootVersion = global.flags.has("--version");
  let format: CliOutputFormat = "toon";
  let versionEligible = globalsEnd === tokens.length;
  let formatExplicit = false;
  let filterOutput: string | undefined;
  let columns: readonly string[] | undefined;
  let fullOutput = false;
  let missingValue: string | undefined;
  let invalidValue: string | undefined;
  let tokenCount = false;
  let tokenLimit: number | undefined;
  let tokenOffset: number | undefined;
  for (let index = 0; index < globalsEnd; index += 1) {
    const argument = tokens[index]!;
    if (values.has(index) || skipped.has(index)) continue;
    if (
      argument !== "--version" &&
      argument !== "--json" &&
      argument !== "--format" &&
      argument !== "--no-retain"
    )
      versionEligible = false;
    if (argument === "--json") {
      format = "json";
      formatExplicit = true;
      continue;
    }
    if (argument === "--full-output") fullOutput = true;
    if (argument === "--token-count") tokenCount = true;
    if (!VALUED_OUTPUT_FLAGS.has(argument)) continue;
    const value = values.has(index + 1) ? tokens[index + 1]! : undefined;
    if (value === undefined || value === "") {
      missingValue ??= argument;
      continue;
    }
    if (argument === "--format") {
      if (isCliOutputFormat(value)) {
        format = value;
        formatExplicit = true;
      } else
        invalidValue ??= `Invalid format: "${value}". Expected one of: ${[...CLI_OUTPUT_FORMAT_SET].join(", ")}`;
    } else if (argument === "--filter-output") {
      filterOutput = value;
    } else if (argument === "--columns") {
      const names = value.split(",").map((column) => column.trim());
      if (names.includes("") || new Set(names).size !== names.length)
        invalidValue ??= `Invalid value for --columns: "${value}". Expected unique, nonempty comma-separated column names.`;
      else columns = names;
    } else if (argument === "--token-limit" || argument === "--token-offset") {
      const count = /^[0-9]+$/u.test(value) ? Number(value) : Number.NaN;
      if (!Number.isSafeInteger(count))
        invalidValue ??= `Invalid value for ${argument}: "${value}". Expected a nonnegative safe integer.`;
      else if (argument === "--token-limit") tokenLimit = count;
      else tokenOffset = count;
    }
  }
  const parseError = invalidValue !== undefined;
  const controls: CliOutputControls = {
    filterOutput,
    filterSelections:
      filterOutput === undefined ? undefined : parseOutputFilter(filterOutput),
    columns,
    format,
    formatExplicit,
    fullOutput,
    missingValue,
    invalidValue:
      invalidValue === undefined
        ? undefined
        : redactExplicitText(
            invalidValue,
            declaredSensitiveValues(global.command),
          ),
    tokenCount,
    tokenWindow:
      !parseError && (tokenLimit !== undefined || tokenOffset !== undefined),
    tokenLimit: parseError ? undefined : tokenLimit,
    tokenOffset: parseError ? undefined : tokenOffset,
  };
  return {
    ...controls,
    validation: validateCliOutputControls(controls, rootVersion, global),
    versionReportFormat:
      rootVersion &&
      versionEligible &&
      !parseError &&
      missingValue === undefined &&
      format !== "csv" &&
      format !== "tsv"
        ? formatExplicit
          ? format
          : "bare"
        : undefined,
  };
};

export const missingCliOutputValueMessage = (flag: string): string =>
  `${flag} requires a value, as in ${flag} <value> or ${flag}=<value>.`;

export const discoveryDocumentFlag = (
  flags: ReadonlySet<string>,
): "--llms" | "--llms-full" | "--schema" | undefined => {
  const help = flags.has("--help") || flags.has("-h");
  if ((flags.has("--update") && !help) || flags.has("--mcp")) return undefined;
  if (flags.has("--llms-full")) return "--llms-full";
  if (flags.has("--llms")) return "--llms";
  if (flags.has("--version") || help) return undefined;
  if (flags.has("--schema")) return "--schema";
  return undefined;
};

const validateCliOutputControls = (
  {
    filterOutput,
    filterSelections,
    columns,
    format,
    missingValue,
    invalidValue,
    tokenWindow,
    tokenCount,
  }: CliOutputControls,
  rootVersion: boolean,
  global: CliGlobalArguments,
): CliOutputArgumentValidation => {
  const reject = (
    code: Extract<CliOutputArgumentValidation, { readonly ok: false }>["code"],
    message: string,
  ): CliOutputArgumentValidation => ({
    ok: false,
    format: format === "yaml" || format === "jsonl" ? format : "json",
    code,
    message,
  });
  if (invalidValue !== undefined)
    return reject("INVALID_OUTPUT_VALUE", invalidValue);
  if (filterSelections?.ok === false)
    return reject(
      "INVALID_OUTPUT_FILTER",
      {
        unclosed_slice:
          "The --filter-output expression has a slice without a closing ]. Close the slice or remove --filter-output.",
        unexpected_slice_close:
          "The --filter-output expression has a closing ] without a matching [. Remove the extra ] or remove --filter-output.",
        extra_slice_bounds:
          "The --filter-output expression has a slice with more than two bounds. Use [start,end].",
        invalid_slice_bound:
          "The --filter-output expression has a nonnumeric slice bound. Use a number or leave the bound empty.",
        invalid_array_index:
          "The --filter-output expression has an invalid array index. Use a finite integer in [index].",
      }[filterSelections.error.kind],
    );
  const delimited = isTableFormat(format);
  if (missingValue !== undefined && (delimited || missingValue === "--columns"))
    return reject(
      "MISSING_OUTPUT_VALUE",
      missingCliOutputValueMessage(missingValue),
    );
  const discoveryFlag = delimited
    ? discoveryDocumentFlag(global.flags)
    : undefined;
  if (
    discoveryFlag !== undefined &&
    (discoveryFlag !== "--schema" || global.command.length > 0)
  )
    return reject(
      "UNSUPPORTED_OUTPUT_COMBINATION",
      `${discoveryFlag} returns a complete document and does not support --format ${format}. Use --format json for the complete document. CSV/TSV output is available only for selected row collections.`,
    );
  if (delimited && rootVersion)
    return reject(
      "UNSUPPORTED_OUTPUT_COMBINATION",
      "CSV/TSV output is available only for selected row collections, not --version.",
    );
  if (delimited && (filterOutput === undefined || columns === undefined))
    return reject(
      "UNSUPPORTED_OUTPUT_COMBINATION",
      "CSV/TSV output requires --filter-output <row-array-path> and --columns <column,...>; nested Evidence is not flattened.",
    );
  if (!delimited && columns !== undefined)
    return reject(
      "UNSUPPORTED_OUTPUT_COMBINATION",
      "--columns is available only with --format csv or --format tsv.",
    );
  if (delimited && (tokenWindow || tokenCount))
    return reject(
      "UNSUPPORTED_OUTPUT_COMBINATION",
      "Token counting and token windows cannot preserve CSV/TSV records or metadata. Remove --token-count/--token-limit/--token-offset.",
    );
  if (
    tokenWindow &&
    (format === "json" || format === "jsonl" || format === "yaml")
  )
    return reject(
      "UNSUPPORTED_OUTPUT_COMBINATION",
      UNSUPPORTED_OUTPUT_COMBINATION_MESSAGE,
    );
  if (missingValue !== undefined)
    return reject(
      "MISSING_OUTPUT_VALUE",
      missingCliOutputValueMessage(missingValue),
    );
  return { ok: true };
};

export const renderEmptyFilteredCliOutput = ({
  filterOutput,
  format,
  validation,
}: ParsedCliOutputArguments): string | undefined => {
  if (!validation.ok) return undefined;
  if (
    filterOutput &&
    (format === "json" || format === "jsonl" || format === "yaml")
  )
    return "{}\n";
  return undefined;
};

export interface CliPreExecutionError {
  readonly format: StructuredOutputFormat;
  readonly code:
    | Exclude<CliOutputArgumentValidation, { readonly ok: true }>["code"]
    | "AMP_PROJECT_SCOPE_UNSUPPORTED"
    | "CONFIGURATION_INVALID";
  readonly message: string;
  readonly remediation?: { readonly action: string };
}

export const renderCliOutputArgumentError = (
  error: CliPreExecutionError,
): string => {
  const value = {
    ok: false,
    error: { code: error.code, message: error.message },
    remediation: error.remediation,
  };
  if (error.format === "yaml")
    return `ok: false\nerror:\n  code: ${error.code}\n  message: ${quoteYamlString(error.message)}\n`;
  return `${JSON.stringify(error.format === "jsonl" ? jsonLinesErrorRecord(value) : value)}\n`;
};

export const renderVersionReport = (
  { versionReportFormat: format }: ParsedCliOutputArguments,
  host: VersionReportHost,
  stdoutIsTerminal: boolean,
): string | undefined => {
  if (format === undefined) return undefined;
  if (format === "bare") return `${PRODUCT_IDENTITY.packageVersion}\n`;
  return renderCliDocument(versionReport(host), format, stdoutIsTerminal);
};
