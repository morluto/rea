import { hasUnpairedSurrogate } from "../kernel/hasUnpairedSurrogate.js";
import { constants } from "node:buffer";
import type { Writable } from "node:stream";

import { estimateTokenCount } from "tokenx";

import { analysisErrorProjectionSchema } from "../domain/analysisErrorProjectionSchema.js";
import { FAILURE_DELIVERY } from "../domain/agentResultBudget.js";
import { isRecord } from "../kernel/isRecord.js";
import type { ParsedCliOutputArguments } from "./cliOutput.js";
import { CliOutcome, type CliFailureIdentity } from "../cliLogging.js";
import {
  AnalysisInputError,
  AnalysisResourceConstraintError,
} from "../domain/analysisErrorCore.js";
import { isJsonOmittedValue } from "../domain/jsonSerialization.js";
import { hostCapacityFacts } from "../domain/parseFailure.js";
import { fixedAllowanceOptions } from "../domain/fixedAllowanceRemediation.js";
import { err, ok, type Result } from "../domain/result.js";
import { formatTokenWindow } from "./tokenWindow.js";
import {
  projectAnalysisError,
  type AnalysisErrorProjection,
} from "../domain/analysisErrorProjection.js";
import {
  formatDelimitedOutputParts,
  formatCliOutput,
  terminateCliOutput,
  prepareDelimitedOutput,
  delimitedOutputInputError,
  containsUnpairedSurrogate,
  containsUnrepresentableMarkdown,
} from "./cliOutputFormatter.js";
import {
  cliEvidencePublicationReceipt,
  retainCliPublicationOnError,
} from "./cliEvidencePublication.js";
import type { CliResultControls } from "./cliResultControls.js";
import { formatCliCallToAction, type CallToAction } from "./outputEnvelope.js";
import { jsonLinesErrorRecord } from "./jsonLines.js";
import {
  applyCliOutputFilter,
  resolveOutputFilter,
  type OutputFilterPath,
} from "./outputFilter.js";
import { writeCliJsonLines } from "./jsonLinesOutput.js";
import {
  ToonOutputCleanupFailure,
  toonOutputCancellationStatus,
  writeToonOutput,
} from "./toonOutput.js";
import { analysisErrorWithCleanupDependencies } from "../domain/analysisErrorCleanup.js";
import {
  jsonOutputParts,
  jsonTextForTokenCount,
  isTerminalOutput,
  writeJsonOutput,
  writeOutputParts,
  writeOutputText,
} from "./jsonOutput.js";
export { toonOutputCancellationStatus as cliOutputCancellationStatus } from "./toonOutput.js";

export interface CliResultOutputMetadata {
  readonly command: string;
  readonly duration: string;
  readonly cta?: CallToAction | undefined;
  readonly renderOutput?: boolean;
  readonly terminalText?: string | undefined;
  readonly failure?: boolean;
  readonly cliControls?: CliResultControls | undefined;
  readonly collectCliControls?: () => CliResultControls | undefined;
}

const resultMeta = (metadata: CliResultOutputMetadata) => ({
  command: metadata.command,
  duration: metadata.duration,
  ...(metadata.cta === undefined ? {} : { cta: metadata.cta }),
  ...(metadata.cliControls === undefined
    ? {}
    : { cli_controls: { ...metadata.cliControls } }),
});

const CLI_ISSUE_REPORT_URL = "https://github.com/morluto/rea/issues";

const ISSUE_HINT_ERROR_CODES: ReadonlySet<AnalysisErrorProjection["code"]> =
  new Set(["unsupported_target", "target_unavailable", "execution_failure"]);

const shouldAppendIssueReportHint = (
  projection: AnalysisErrorProjection,
): boolean =>
  ISSUE_HINT_ERROR_CODES.has(projection.code) ||
  projection.details?.reason === "file_format_rejected" ||
  projection.details?.constraint === "file_format_rejected";

const isHumanTerminalFailurePresentation = (
  options: ParsedCliOutputArguments,
  destination: Writable,
): boolean =>
  isTerminalOutput(destination) &&
  !options.formatExplicit &&
  !options.fullOutput &&
  !options.tokenCount &&
  !options.tokenWindow &&
  options.filterOutput === undefined;

const renderHumanAnalysisError = (
  projection: AnalysisErrorProjection,
): string => {
  const lines: string[] = [`Error (${projection.code}): ${projection.message}`];
  const action = projection.remediation.action.trim();
  if (action.length > 0 && action !== projection.message.trim())
    lines.push(`Next step: ${action}`);
  if (shouldAppendIssueReportHint(projection))
    lines.push(
      `If this refusal is unexpected, please report it at ${CLI_ISSUE_REPORT_URL}`,
    );
  return `${lines.join("\n")}\n`;
};

const hasPreservedFailureEvidence = (
  projection: AnalysisErrorProjection,
): boolean => {
  if (projection.code === "cleanup_incomplete") return true;
  const details = projection.details;
  if (details === undefined) return false;
  if (
    details.partial_observation !== undefined ||
    details.completed_observation !== undefined ||
    details.argument_observations !== undefined ||
    details.captured_output !== undefined ||
    details[FAILURE_DELIVERY] !== undefined ||
    details.cleanup === "incomplete"
  )
    return true;
  const diagnostics = details.diagnostics;
  if (
    isRecord(diagnostics) &&
    (diagnostics.evidence_bundle !== undefined ||
      diagnostics.evidence_bundle_error !== undefined)
  )
    return true;
  const secondary = details.secondary_failures;
  if (Array.isArray(secondary)) {
    for (const item of secondary) {
      const parsed = analysisErrorProjectionSchema.safeParse(item);
      if (parsed.success && hasPreservedFailureEvidence(parsed.data))
        return true;
    }
  }
  return false;
};

const resolveHumanFailureProjection = (
  outcome: CliOutcome,
  options: ParsedCliOutputArguments,
  destination: Writable,
): AnalysisErrorProjection | undefined => {
  if (
    !isHumanTerminalFailurePresentation(options, destination) ||
    outcome.failure?.kind !== "analysis"
  )
    return undefined;
  const { projection } = outcome.failure;
  return hasPreservedFailureEvidence(projection) ? undefined : projection;
};

export interface CliRecordOutput {
  readonly interrupted: boolean;
  write(record: unknown, signal?: AbortSignal): Promise<void>;
}

export interface CliResultOutput {
  beginRecords(): CliRecordOutput;
  readonly isTerminal: boolean;
  readonly handled: boolean;
  readonly failed: boolean;
  readonly error: AnalysisErrorProjection | undefined;
  begin(options: ParsedCliOutputArguments): void;
  finish(): Promise<void>;
  write(value: unknown, metadata: CliResultOutputMetadata): Promise<boolean>;
  recoverFormattingFailure(cause: unknown): Promise<boolean>;
}

export const createCliResultOutput = (
  initialOptions: ParsedCliOutputArguments,
  destination: Writable,
  finishRawOutput = () => writeOutputText(destination, ""),
): CliResultOutput | undefined => {
  let options = initialOptions;
  if (!options.validation.ok) return undefined;
  let format = options.format as
    | "json"
    | "jsonl"
    | "yaml"
    | "toon"
    | "md"
    | "csv"
    | "tsv";
  const pendingPresentations = new Set<Promise<boolean>>();
  const track = (presentation: Promise<boolean>): Promise<boolean> => {
    pendingPresentations.add(presentation);
    return presentation.finally(() => {
      pendingPresentations.delete(presentation);
    });
  };
  let handled = false;
  let failed = false;
  let interrupted = false;
  let error: AnalysisErrorProjection | undefined;
  let completed:
    | {
        readonly metadata: CliResultOutputMetadata;
        readonly receipt: ReturnType<typeof cliEvidencePublicationReceipt>;
        readonly originalFailure: CliFailureIdentity | undefined;
      }
    | undefined;
  const writeOwnedOutput = async (send: () => Promise<void>): Promise<true> => {
    handled = true;
    try {
      await send();
    } catch (cause: unknown) {
      failed = true;
      throw cause;
    }
    return true;
  };
  const presentationFailureDocument = (
    failure: AnalysisErrorProjection,
    metadata: CliResultOutputMetadata,
  ) =>
    options.fullOutput
      ? {
          ok: false,
          error: failure,
          meta: resultMeta({ ...metadata, cta: undefined }),
        }
      : failure;
  const recoverFormattingFailure = async (cause: unknown): Promise<boolean> => {
    const formattingCause =
      cause instanceof ToonOutputCleanupFailure
        ? cause.outputFailure?.cause
        : cause;
    if (
      completed === undefined ||
      handled ||
      !(formattingCause instanceof Error)
    )
      return false;
    const { code: systemCode, stringLimit } =
      hostCapacityFacts(formattingCause);
    const stagingCapacity =
      format === "toon" &&
      (systemCode === "ENOSPC" ||
        systemCode === "EDQUOT" ||
        systemCode === "EFBIG")
        ? systemCode
        : undefined;
    if (!stringLimit && stagingCapacity === undefined) return false;
    const { originalFailure } = completed;
    const refusal = retainCliPublicationOnError(
      new AnalysisResourceConstraintError(
        completed.metadata.command,
        stagingCapacity === undefined ? "memory" : "capacity",
        stagingCapacity === undefined
          ? `The ${format} result could not fit in a runtime string. The original result was not written.`
          : "The temporary storage could not stage the TOON result. The original result was not written.",
        {
          format,
          ...(stagingCapacity === undefined
            ? {
                formatted_characters: null,
                max_string_characters: constants.MAX_STRING_LENGTH,
              }
            : { system_code: stagingCapacity }),
          ...(originalFailure === undefined
            ? {}
            : { original_failure: originalFailure }),
        },
        {
          cause: formattingCause,
          ...(stagingCapacity === undefined
            ? fixedAllowanceOptions(
                "The JavaScript runtime single-string length limit",
                "output",
                {
                  limit: constants.MAX_STRING_LENGTH,
                  unit: "code_units",
                  narrowing:
                    "Use --format json to stream the complete result, or narrow it with --filter-output; token limits are applied after formatting and cannot avoid this constraint.",
                },
              )
            : {
                measuredExhaustion: true as const,
                ...(stagingCapacity === "EFBIG"
                  ? { retryable: false as const }
                  : {}),
                remediationAction:
                  "Free space in the system temporary directory, use --format json, or narrow the result with --filter-output.",
              }),
        },
      ),
      completed.receipt,
    );
    error = projectAnalysisError(
      cause instanceof ToonOutputCleanupFailure
        ? analysisErrorWithCleanupDependencies(
            refusal,
            cause,
            completed.metadata.command,
          )
        : refusal,
    );
    const document = presentationFailureDocument(error, completed.metadata);
    const recoveryFormat =
      format === "csv" || format === "tsv" ? "json" : format;
    const text = formatCliOutput(
      format === "jsonl" ? jsonLinesErrorRecord(document) : document,
      recoveryFormat,
    );
    return writeOwnedOutput(() =>
      writeOutputText(destination, terminateCliOutput(text, recoveryFormat)),
    );
  };
  const write = async (
    input: unknown,
    metadata: CliResultOutputMetadata,
  ): Promise<boolean> => {
    completed = undefined;
    const outcome = input instanceof CliOutcome ? input : new CliOutcome(input);
    const cliControls = options.fullOutput
      ? metadata.collectCliControls?.()
      : undefined;
    const selectedMetadata =
      cliControls === undefined ? metadata : { ...metadata, cliControls };
    const filterSelections = options.filterSelections?.ok
      ? options.filterSelections.value
      : undefined;
    const operationFailure = metadata.failure
      ? outcome.value
      : format === "jsonl" ||
          options.fullOutput ||
          filterSelections !== undefined
        ? outcome.failurePayload
        : undefined;
    const ownsDocument =
      operationFailure !== undefined ||
      (filterSelections !== undefined && filterSelections.length > 0) ||
      (options.tokenWindow && !options.tokenCount) ||
      (options.fullOutput &&
        (options.tokenCount || selectedMetadata.cliControls !== undefined));
    const presentedMetadata =
      ownsDocument && selectedMetadata.cta !== undefined
        ? { ...selectedMetadata, cta: undefined }
        : selectedMetadata;
    let renderedHumanFailure = false;
    try {
      const written = await writeResult(
        outcome,
        presentedMetadata,
        operationFailure,
        () => {
          renderedHumanFailure = true;
        },
      );
      if (
        metadata.cta !== undefined &&
        (!written || (!ownsDocument && !renderedHumanFailure)) &&
        error === undefined &&
        !options.fullOutput &&
        !options.tokenCount
      ) {
        handled = true;
        await writeOutputText(
          destination,
          `${formatCliCallToAction(metadata.cta)}\n`,
        );
        return true;
      }
      return written;
    } catch (cause: unknown) {
      if (toonOutputCancellationStatus(cause) !== undefined) {
        interrupted = true;
        handled = true;
        failed = true;
        throw cause;
      }
      if (await recoverFormattingFailure(cause)) return true;
      if (handled) failed = true;
      throw cause;
    }
  };
  return {
    get isTerminal() {
      return isTerminalOutput(destination);
    },
    get handled() {
      return handled;
    },
    get failed() {
      return failed;
    },
    get error() {
      return error;
    },
    begin(nextOptions) {
      options = nextOptions;
      format = options.format as typeof format;
      handled = false;
      failed = false;
      interrupted = false;
      error = undefined;
      completed = undefined;
    },
    beginRecords() {
      handled = true;
      return {
        get interrupted() {
          return interrupted;
        },
        async write(record, signal) {
          try {
            await writeOwnedOutput(() =>
              writeJsonOutput(record, destination, "jsonl", signal),
            );
          } catch (cause: unknown) {
            interrupted = true;
            throw cause;
          }
        },
      };
    },
    async finish() {
      if (!interrupted && pendingPresentations.size > 0)
        await Promise.allSettled(pendingPresentations);
      if (!interrupted) await finishRawOutput();
    },
    write: (value, metadata) => track(write(value, metadata)),
    recoverFormattingFailure: (cause) => track(recoverFormattingFailure(cause)),
  };

  async function writeResult(
    outcome: CliOutcome,
    metadata: CliResultOutputMetadata,
    reportedFailure: unknown,
    onHumanFailure: () => void,
  ): Promise<boolean> {
    const { failure } = outcome;
    completed = {
      metadata,
      receipt: cliEvidencePublicationReceipt(),
      originalFailure:
        failure?.kind === "analysis" ? failure.identity : undefined,
    };
    const humanFailure = resolveHumanFailureProjection(
      outcome,
      options,
      destination,
    );
    if (humanFailure !== undefined) {
      onHumanFailure();
      return writeOwnedOutput(() =>
        writeOutputText(destination, renderHumanAnalysisError(humanFailure)),
      );
    }
    const value =
      reportedFailure === undefined ? outcome.value : reportedFailure;
    const filterPaths = options.filterSelections?.ok
      ? resolveOutputFilter(value, options.filterSelections.value)
      : undefined;
    const reportSelection =
      reportedFailure !== undefined &&
      filterPaths !== undefined &&
      format !== "csv" &&
      format !== "tsv" &&
      format !== "jsonl" &&
      failure?.kind === "completedReport"
        ? applyCliOutputFilter(value, filterPaths)
        : undefined;
    const failureReported =
      reportedFailure !== undefined && reportSelection?.ok !== false;
    const operationFailure =
      reportSelection?.ok === true ? reportSelection.value : reportedFailure;
    const envelopeFailed = options.fullOutput && failureReported;
    const ownsFilteredOutput =
      !failureReported && filterPaths !== undefined && filterPaths.length > 0;
    if (
      (format === "toon" || format === "yaml") &&
      value == null &&
      !options.fullOutput &&
      !options.tokenCount &&
      !options.tokenWindow &&
      !ownsFilteredOutput
    )
      return false;
    if (
      !failureReported &&
      metadata.renderOutput === false &&
      format !== "jsonl" &&
      !options.fullOutput &&
      !options.tokenCount
    ) {
      const { terminalText } = metadata;
      if (terminalText !== undefined)
        await writeOwnedOutput(() =>
          writeOutputText(destination, terminalText),
        );
      return false;
    }
    if (format === "csv" || format === "tsv") {
      const meta = resultMeta(metadata);
      if (failureReported) {
        error =
          failure?.kind === "analysis"
            ? failure.projection
            : projectAnalysisError(
                delimitedOutputInputError(
                  ["--format"],
                  "CSV/TSV output was not produced because the command did not return a successful row collection.",
                  metadata.command,
                ),
              );
        return writeOwnedOutput(() =>
          writeJsonOutput(
            options.fullOutput
              ? { ok: false, error: operationFailure, meta }
              : operationFailure,
            destination,
          ),
        );
      }
      const selection = resolveDelimitedRows(
        value,
        filterPaths,
        metadata.command,
      );
      const prepared = selection.ok
        ? prepareDelimitedOutput(selection.value.rows, format, {
            fields: options.columns ?? [],
            metadata: delimitedMetadata(selection.value, format, metadata),
          })
        : selection;
      if (!prepared.ok) {
        error = projectAnalysisError(
          retainCliPublicationOnError(prepared.error),
        );
        await writeOwnedOutput(() =>
          writeJsonOutput(
            options.fullOutput ? { ok: false, error, meta } : error,
            destination,
          ),
        );
      } else {
        await writeOwnedOutput(() =>
          writeOutputParts(
            destination,
            formatDelimitedOutputParts(prepared.value),
          ),
        );
      }
      return true;
    }
    const selection = failureReported
      ? ok(operationFailure)
      : filterPaths === undefined
        ? ok(value)
        : applyCliOutputFilter(value, filterPaths);
    if (!selection.ok) {
      error = projectAnalysisError(
        retainCliPublicationOnError(
          new AnalysisInputError(
            metadata.command,
            {
              userMessage: selection.error,
              remediationAction:
                "Select array indices with slices, or request array properties in a separate --filter-output invocation.",
            },
            [
              {
                path: ["filter-output"],
                reason: "invalid_value",
                message: selection.error,
              },
            ],
          ),
        ),
      );
      const document = presentationFailureDocument(error, metadata);
      handled = true;
      await writeOutputText(
        destination,
        terminateCliOutput(
          formatCliOutput(
            format === "jsonl" ? jsonLinesErrorRecord(document) : document,
            format,
          ),
          format,
        ),
      );
      return true;
    }
    const selected = selection.value;
    const refuseUnrepresentableText = async (): Promise<true> => {
      error = projectAnalysisError(
        retainCliPublicationOnError(
          new AnalysisInputError(
            metadata.command,
            {
              userMessage:
                format === "md"
                  ? "Markdown cannot preserve NUL or unpaired UTF-16 surrogates in rendered output."
                  : "TOON cannot preserve unpaired UTF-16 surrogates in UTF-8 output.",
              remediationAction:
                "Use --format json or --format yaml to retain the exact code units.",
              ...(completed?.originalFailure === undefined
                ? {}
                : {
                    diagnostics: {
                      original_failure: completed.originalFailure,
                    },
                  }),
            },
            [
              {
                path: ["--format"],
                reason: "invalid_value",
                message: "The selected format cannot preserve this value.",
              },
            ],
          ),
        ),
      );
      const document = presentationFailureDocument(error, metadata);
      return writeOwnedOutput(() =>
        writeOutputText(destination, `${formatCliOutput(document, format)}\n`),
      );
    };
    if (format === "md" && containsUnrepresentableMarkdown(selected))
      return refuseUnrepresentableText();
    const ownsSuccessfulTokenWindow =
      !failureReported &&
      options.tokenWindow &&
      !options.tokenCount &&
      format !== "json" &&
      format !== "jsonl";
    if (format === "toon") {
      const usesRawString =
        typeof selected === "string" && ownsSuccessfulTokenWindow;
      if (!usesRawString && containsUnpairedSurrogate(selected))
        return refuseUnrepresentableText();
    }
    const filtered =
      (format === "json" || format === "jsonl") &&
      ownsFilteredOutput &&
      Array.isArray(selected)
        ? normalizeJsonArrayValues(selected)
        : selected;
    if (format === "jsonl")
      return writeOwnedOutput(async () => {
        error = await writeCliJsonLines(
          {
            ...options,
            source: value,
            selected: filtered,
            filterPaths,
            operationFailure: failureReported ? operationFailure : undefined,
            command: metadata.command,
            duration: metadata.duration,
            ...(metadata.cliControls === undefined
              ? {}
              : { cliControls: metadata.cliControls }),
          },
          destination,
        );
      });
    const meta = resultMeta(metadata);
    const errorDocument = envelopeFailed
      ? fullFailureEnvelope(
          operationFailure,
          meta,
          format,
          options.tokenLimit,
          options.tokenOffset,
        )
      : undefined;
    const document = options.fullOutput
      ? envelopeFailed
        ? errorDocument
        : filtered === undefined
          ? { ok: true, meta }
          : { ok: true, data: filtered, meta }
      : isJsonOmittedValue(filtered)
        ? {}
        : filtered;
    if (options.tokenCount) {
      const formatted =
        format === "json"
          ? jsonTextForTokenCount(() =>
              jsonOutputParts(document, "json", isTerminalOutput(destination)),
            )
          : ok(terminateCliOutput(formatCliOutput(document, format), format));
      if (formatted.ok) {
        const count = estimateTokenCount(formatted.value);
        return writeOwnedOutput(() =>
          writeOutputText(destination, `${count}\n`),
        );
      }
      error = projectAnalysisError(
        retainCliPublicationOnError(
          new AnalysisResourceConstraintError(
            metadata.command,
            "memory",
            "Token counting requires a formatted string larger than the runtime permits.",
            {
              formatted_characters: formatted.error,
              max_string_characters: constants.MAX_STRING_LENGTH,
            },
            fixedAllowanceOptions(
              "The JavaScript runtime single-string length limit",
              "output",
              {
                limit: constants.MAX_STRING_LENGTH,
                unit: "code_units",
                narrowing:
                  "Remove --token-count to stream the complete JSON result, or narrow it with --filter-output.",
              },
            ),
          ),
        ),
      );
    }
    if (ownsSuccessfulTokenWindow) {
      const windowValue =
        format === "md" && !options.fullOutput ? document : filtered;
      const formatted =
        format === "toon" && typeof windowValue === "string"
          ? windowValue
          : formatCliOutput(windowValue, format);
      const window = formatTokenWindow(formatted, options);
      if (!window.truncated && !options.fullOutput && formatted === "")
        return false;

      if (format === "toon" && hasUnpairedSurrogate(window.text))
        return refuseUnrepresentableText();
      const data = window.truncated ? window.text : filtered;
      const outputDocument = options.fullOutput
        ? formatCliOutput(
            {
              ok: true,
              ...(data === undefined && ownsFilteredOutput ? {} : { data }),
              meta: window.truncated
                ? tokenWindowMeta(resultMeta(metadata), window.nextOffset)
                : meta,
            },
            format,
          )
        : window.text;
      return writeOwnedOutput(() =>
        writeOutputText(
          destination,
          outputDocument.endsWith("\n")
            ? outputDocument
            : `${outputDocument}\n`,
        ),
      );
    }
    if (format === "toon") {
      await writeToonOutput(
        document,
        destination,
        () => {
          handled = true;
        },
        metadata.command,
      );
      return true;
    }
    const formattedText =
      format === "json" ? undefined : formatCliOutput(document, format);
    if (
      format === "md" &&
      formattedText === "" &&
      !options.fullOutput &&
      !ownsFilteredOutput &&
      operationFailure === undefined
    )
      return false;
    return writeOwnedOutput(() =>
      formattedText !== undefined
        ? writeOutputText(
            destination,
            terminateCliOutput(formattedText, format),
          )
        : writeJsonOutput(
            error === undefined
              ? document
              : options.fullOutput
                ? { ok: false, error, meta }
                : error,
            destination,
            format as "json" | "jsonl",
          ),
    );
  }
};

const tokenWindowMeta = (
  meta: Readonly<Record<string, unknown>>,
  nextOffset: number | undefined,
) => ({ ...meta, ...(nextOffset === undefined ? {} : { nextOffset }) });

const fullFailureEnvelope = (
  failure: unknown,
  meta: Readonly<Record<string, unknown>>,
  format: "json" | "jsonl" | "yaml" | "toon" | "md",
  tokenLimit: number | undefined,
  tokenOffset: number | undefined,
): Readonly<Record<string, unknown>> => {
  if (tokenLimit === undefined && tokenOffset === undefined)
    return { ok: false, error: failure, meta };
  const formatted = formatCliOutput(failure, format);
  const window = formatTokenWindow(formatted, { tokenOffset, tokenLimit });
  if (!window.truncated) return { ok: false, error: failure, meta };
  return {
    ok: false,
    error: window.text,
    meta: tokenWindowMeta(meta, window.nextOffset),
  };
};

interface DelimitedRowsSelection {
  readonly rows: readonly unknown[];
  readonly path: readonly string[];
  readonly ancestors: readonly Readonly<Record<string, unknown>>[];
}

const resolveDelimitedRows = (
  source: unknown,
  paths: readonly OutputFilterPath[] | undefined,
  operation: string,
): Result<DelimitedRowsSelection, AnalysisInputError> => {
  const invalidSelection = (): Result<never, AnalysisInputError> =>
    err(
      delimitedOutputInputError(
        ["--filter-output"],
        "--filter-output must select exactly one row-array path using object-field segments only.",
        operation,
      ),
    );
  if (paths === undefined || paths.length !== 1) return invalidSelection();
  const path: string[] = [];
  for (const segment of paths[0] ?? []) {
    if (!("key" in segment)) return invalidSelection();
    path.push(segment.key);
  }
  if (path.length === 0) return invalidSelection();
  let current: unknown = source;
  const ancestors: Readonly<Record<string, unknown>>[] = [];
  for (const key of path) {
    if (
      typeof current !== "object" ||
      current === null ||
      Array.isArray(current) ||
      !Object.hasOwn(current, key)
    )
      return invalidSelection();
    const owner = current as Readonly<Record<string, unknown>>;
    ancestors.push(owner);
    current = owner[key];
  }
  return Array.isArray(current)
    ? ok({ rows: current, path, ancestors })
    : invalidSelection();
};

const countedPageRows = new Map([
  ["inspect_evtx_archive", "events"],
  ["inspect_nettrace", "events"],
  ["inspect_elf_unwind_ranges", "ranges"],
  ["inspect_pe_unwind_ranges", "entries"],
  ["inspect_cpp_classes", "classes"],
  ["inspect_dwarf_units", "units"],
]);

const ntfsJournalPage = ({ ancestors, path }: DelimitedRowsSelection) => {
  if (path[0] !== "normalized_result") return undefined;
  const owner = ancestors.at(-1);
  const parameters = ancestors[0]?.parameters;
  const input = isRecord(parameters) ? parameters : undefined;
  if (path.length === 2 && path[1] === "rows")
    return {
      offset: input?.start_file_offset,
      limit: input?.max_rows,
      next_offset: owner?.nextFileOffset,
    };
  if (
    path.length === 3 &&
    path[1] === "mftMetadata" &&
    path[2] === "record_headers"
  )
    return {
      offset: owner?.record_header_start_index,
      limit: input?.mft_record_limit,
      next_offset: owner?.next_record_header_index,
    };
  return undefined;
};

const delimitedPage = (
  selection: DelimitedRowsSelection,
  operation: unknown,
) => {
  const { ancestors, path, rows: selected } = selection;
  if (operation === "inspect_ntfs_journal") return ntfsJournalPage(selection);
  const owner = ancestors.at(-1);
  if (!owner || !isRecord(owner.page)) return undefined;
  const { page } = owner;
  const rows = path.at(-1);
  const bounds = { offset: page.offset, limit: page.limit };
  const cursor = { ...bounds, next_offset: page.next_offset };
  if (
    rows === "records" &&
    (owner.kind === "evidence-bundle-summary" ||
      owner.kind === "evidence-bundle-summary-compact")
  )
    return { ...cursor, matching_records: owner.matching_records };
  if (path.length !== 2 || path[0] !== "normalized_result") return undefined;
  if (operation === "inspect_delphi_map" && rows === "rows")
    return {
      ...cursor,
      status: page.status,
      table_present: page.table_present,
      observed_matches: page.observed_matches,
    };
  if (
    typeof operation === "string" &&
    countedPageRows.get(operation) === rows
  ) {
    const units = operation === "inspect_dwarf_units";
    return {
      ...bounds,
      ...(operation === "inspect_pe_unwind_ranges" ||
      operation === "inspect_cpp_classes"
        ? { kind: page.kind }
        : {}),
      returned: units ? selected.length : page.returned,
      total: units ? owner.total_units : page.total,
      next_offset: page.next_offset,
    };
  }
  if (operation !== "inspect_macho_function_starts") return undefined;
  if (rows === "starts")
    return {
      ...bounds,
      kind: page.kind,
      returned: page.returned_starts,
      total: page.total_starts,
      next_offset: page.next_starts_offset,
    };
  if (rows === "data_in_code_entries")
    return {
      ...bounds,
      kind: page.kind,
      returned: page.returned_data,
      total: page.total_data,
      next_offset: page.next_data_offset,
    };
  return undefined;
};

const isScopeWideSearchTable = (
  operation: unknown,
  path: readonly string[],
) => {
  if (path.length !== 3 || path[1] !== "searched") return false;
  const key = path[2];
  return (
    (operation === "search_bytes" &&
      (key === "skipped_uninitialized" ||
        key === "skipped_not_loaded" ||
        key === "skipped_overlays")) ||
    (operation === "search_instructions" &&
      (key === "ranges" || key === "skipped"))
  );
};

const unpagedTableMetadata = (
  { ancestors, path }: DelimitedRowsSelection,
  operation: unknown,
) => {
  if (path[0] !== "normalized_result") return undefined;
  const table = path[1];
  if (path.length !== 2)
    return isScopeWideSearchTable(operation, path) ? {} : undefined;
  if (
    operation === "inspect_asset_catalog" &&
    (table === "catalogs" || table === "resource_key_matches")
  )
    return {};
  if (
    operation !== "trace_native_values" ||
    (table !== "procedures" && table !== "unknowns")
  )
    return undefined;
  const trace = ancestors[1];
  const traversal = trace?.traversal;
  if (isRecord(traversal) && traversal.status === "complete") return {};
  return trace?.truncated === true ? { truncated: true } : {};
};

const apktoolPrimaryStringPage = (
  { ancestors, path }: DelimitedRowsSelection,
  operation: unknown,
) => {
  if (
    operation !== "decode_android_resources" ||
    path.length !== 2 ||
    path[0] !== "normalized_result" ||
    path[1] !== "strings"
  )
    return undefined;
  const parameters = ancestors[0]?.parameters;
  if (isRecord(parameters) && parameters.string_tables_only === true)
    return undefined;
  const result = ancestors.at(-1);
  const table =
    isRecord(result) && Array.isArray(result.string_tables)
      ? result.string_tables[0]
      : undefined;
  const page = isRecord(table) ? table.page : undefined;
  if (!isRecord(table) || !isRecord(page)) return undefined;
  return {
    offset: page.offset,
    limit: page.limit,
    returned: page.returned_count,
    total: table.total_count,
    next_offset: page.next_offset,
  };
};

const delimitedMetadata = (
  selection: DelimitedRowsSelection,
  format: "csv" | "tsv",
  metadata: CliResultOutputMetadata,
): Readonly<Record<string, unknown>> => {
  const { ancestors, path } = selection;
  const field = (key: string): unknown => {
    const depth = ancestors.findLastIndex((owner) => Object.hasOwn(owner, key));
    if (depth < 0) return undefined;
    if (path[depth] !== key) return ancestors[depth]![key];

    let context: unknown = null;
    for (let i = path.length - 1; i > depth; i--)
      context = { ...ancestors[i], [path[i]!]: context };
    return context;
  };
  const projectOwnFields = (
    keys: readonly string[],
  ): Readonly<Record<string, unknown>> =>
    Object.fromEntries(
      keys.flatMap((key) => {
        const value = field(key);
        return value === undefined ? [] : [[key, value]];
      }),
    );
  const operation = ancestors[0]?.operation;
  const pagination = unpagedTableMetadata(selection, operation) ?? {
    ...projectOwnFields([
      "offset",
      "limit",
      "total",
      "total_matches",
      "has_more",
      "next_cursor",
      "next_offset",
      "truncated",
      "pagination",
    ]),
    ...delimitedPage(selection, operation),
    ...(apktoolPrimaryStringPage(selection, operation) ?? {}),
  };
  const metadataValue = (key: string): unknown => field(key) ?? null;
  return {
    version: 1,
    format,
    command: metadata.command,
    duration: metadata.duration,
    selected_path: selection.path,
    coverage: metadataValue("coverage"),
    source_coverage: metadataValue("source_coverage"),
    source_complete: metadataValue("source_complete"),
    view: metadataValue("view"),
    limitations: metadataValue("limitations"),
    unknowns: metadataValue("unknowns"),
    provenance: projectOwnFields([
      "parent_evidence_id",
      "parent_operation",
      "parent_digest",
      "inventory_evidence_ids",
    ]),
    pagination,
  };
};

const normalizeJsonArrayValues = (source: unknown[]): unknown[] => {
  let result: unknown[] | undefined;
  for (let index = 0; index < source.length; index += 1) {
    const value: unknown = source[index];
    const normalized = isJsonOmittedValue(value)
      ? null
      : Array.isArray(value)
        ? normalizeJsonArrayValues(value)
        : value;
    if (normalized !== value) {
      result ??= source.slice();
      result[index] = normalized;
    }
  }
  return result ?? source;
};
