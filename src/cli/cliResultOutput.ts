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
import { hostRangeErrorKind } from "../domain/parseFailure.js";
import { fixedAllowanceOptions } from "../domain/fixedAllowanceRemediation.js";
import { err, ok, type Result } from "../domain/result.js";
import { appendToMapList } from "../domain/appendToMapList.js";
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
import { resolveOutputFilter, type OutputFilterPath } from "./outputFilter.js";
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

export interface CliResultOutput {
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
          meta: { command: metadata.command, duration: metadata.duration },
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
    const stringCapacity =
      hostRangeErrorKind(formattingCause) === "host-capacity" &&
      formattingCause.message === "Invalid string length";
    const systemCode =
      "code" in formattingCause ? formattingCause.code : undefined;
    const stagingCapacity =
      format === "toon" &&
      (systemCode === "ENOSPC" ||
        systemCode === "EDQUOT" ||
        systemCode === "EFBIG")
        ? systemCode
        : undefined;
    if (!stringCapacity && stagingCapacity === undefined) return false;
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
    const { value } = outcome;
    const cliControls = options.fullOutput
      ? metadata.collectCliControls?.()
      : undefined;
    const selectedMetadata =
      cliControls === undefined ? metadata : { ...metadata, cliControls };
    const filterSelections = options.filterSelections?.ok
      ? options.filterSelections.value
      : undefined;
    const operationFailure = metadata.failure
      ? value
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
    const { value, failure } = outcome;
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
    )
      return false;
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
    if (
      format === "md" &&
      !options.tokenCount &&
      containsUnrepresentableMarkdown(selected)
    )
      return refuseUnrepresentableText();
    if (format === "toon") {
      const usesRawString =
        typeof selected === "string" &&
        !failureReported &&
        (options.tokenCount ? !options.fullOutput : options.tokenWindow);
      if (!usesRawString && containsUnpairedSurrogate(selected))
        return refuseUnrepresentableText();
    }
    const filtered =
      (format === "json" || format === "jsonl") &&
      ownsFilteredOutput &&
      Array.isArray(selected)
        ? normalizeJsonArrayValues(selected)
        : selected;
    const ownsSuccessfulTokenWindow =
      !failureReported &&
      options.tokenWindow &&
      !options.tokenCount &&
      format !== "json" &&
      format !== "jsonl";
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
      const outputDocument = options.fullOutput
        ? formatCliOutput(
            {
              ok: true,
              data: window.truncated ? window.text : filtered,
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

const delimitedMetadata = (
  selection: DelimitedRowsSelection,
  format: "csv" | "tsv",
  metadata: CliResultOutputMetadata,
): Readonly<Record<string, unknown>> => {
  const ownerOf = (key: string) =>
    selection.ancestors.findLast((owner) => Object.hasOwn(owner, key));
  const projectOwnFields = (
    keys: readonly string[],
  ): Readonly<Record<string, unknown>> =>
    Object.fromEntries(
      keys.flatMap((key) => {
        const owner = ownerOf(key);
        return owner === undefined ? [] : [[key, owner[key]]];
      }),
    );
  const metadataValue = (key: string): unknown => ownerOf(key)?.[key] ?? null;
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
    pagination: projectOwnFields([
      "offset",
      "limit",
      "total",
      "next_offset",
      "truncated",
      "pagination",
    ]),
  };
};

type FilterProjection = Result<unknown, string>;

const applyCliOutputFilter = (
  value: unknown,
  paths: readonly OutputFilterPath[],
): FilterProjection => {
  if (paths.length === 0) return ok(value);
  if (Array.isArray(value)) {
    if (paths.some((path) => path[0] !== undefined && !("key" in path[0])))
      return projectArraySlices(
        value,
        paths.flatMap((path) => {
          const first = path[0];
          if (first === undefined || !("key" in first)) return [path];
          return expandImplicitArrayPath(value, path);
        }),
      );
    const selected: unknown[] = [];
    for (const item of value) {
      const projection = applyCliOutputFilter(item, paths);
      if (!projection.ok) return projection;
      selected.push(projection.value);
    }
    return ok(selected);
  }
  if (
    paths.length === 1 &&
    paths[0]?.length === 1 &&
    paths[0][0] !== undefined &&
    "key" in paths[0][0]
  ) {
    const key = paths[0][0].key;
    if (
      typeof value !== "object" ||
      value === null ||
      !Object.hasOwn(value, key)
    )
      return ok(undefined);
    const selected = (value as Record<string, unknown>)[key];
    return ok(
      typeof selected !== "object" || selected === null
        ? selected
        : { [key]: selected },
    );
  }
  return projectObjectPaths(value, paths);
};

const expandImplicitArrayPath = (
  value: unknown,
  path: OutputFilterPath,
): readonly OutputFilterPath[] => {
  if (Array.isArray(value))
    return value.flatMap((item, index) =>
      expandImplicitArrayPath(item, path).map((tail) => [
        { start: index, end: index + 1 },
        ...tail,
      ]),
    );
  const first = path[0];
  return typeof value === "object" &&
    value !== null &&
    first !== undefined &&
    "key" in first &&
    Object.hasOwn(value, first.key)
    ? [path]
    : [];
};

const projectObjectPaths = (
  value: unknown,
  paths: readonly OutputFilterPath[],
): FilterProjection => {
  if (typeof value !== "object" || value === null) return ok({});
  const byKey = new Map<string, OutputFilterPath[]>();
  for (const path of paths) {
    const [segment, ...tail] = path;
    if (segment === undefined || !("key" in segment)) continue;
    appendToMapList(byKey, segment.key, tail);
  }
  const result = new Map<string, unknown>();
  for (const key of [...byKey.keys()].sort()) {
    const siblings = byKey.get(key)!;
    if (!Object.hasOwn(value, key)) continue;
    const child = (value as Record<string, unknown>)[key];
    if (child === undefined) continue;
    if (siblings.some((path) => path.length === 0)) {
      result.set(key, child);
      continue;
    }
    const projection = projectChildPaths(child, siblings);
    if (!projection.ok) return projection;
    if (projection.value !== undefined) result.set(key, projection.value);
  }
  return ok(Object.fromEntries(result));
};

const projectChildPaths = (
  value: unknown,
  paths: readonly OutputFilterPath[],
): FilterProjection => {
  if (typeof value !== "object" || value === null) return ok(undefined);
  return Array.isArray(value) &&
    paths.some((path) => path[0] !== undefined && !("key" in path[0]))
    ? projectArraySlices(value, paths)
    : projectObjectPaths(value, paths);
};

interface FilterInterval {
  readonly start: number;
  readonly end: number;
  readonly tail: OutputFilterPath;
  readonly order: number;
}

const projectArraySlices = (
  source: readonly unknown[],
  paths: readonly OutputFilterPath[],
): FilterProjection => {
  const intervals: FilterInterval[] = [];
  const select = (start: number, end: number, tail: OutputFilterPath): void => {
    if (start < end)
      intervals.push({ start, end, tail, order: intervals.length });
  };
  for (const path of paths) {
    const [segment, ...tail] = path;
    if (segment === undefined) continue;
    if ("key" in segment) {
      if (!Object.hasOwn(source, segment.key)) continue;
      const index = Number(segment.key);
      if (
        !Number.isInteger(index) ||
        index < 0 ||
        index >= 0xffff_ffff ||
        String(index) !== segment.key
      )
        return err(
          `The --filter-output selection mixes array slices with the non-index property ${JSON.stringify(segment.key)}. These selections cannot share an array result.`,
        );
      select(index, index + 1, tail);
      continue;
    }
    if ("index" in segment) {
      const { index } = segment;
      const position = index < 0 ? source.length + index : index;
      if (position >= 0 && position < source.length)
        select(position, position + 1, tail);
      continue;
    }
    select(
      normalizeSliceIndex(segment.start, source.length),
      normalizeSliceIndex(segment.end, source.length),
      tail,
    );
  }
  intervals.sort((left, right) => left.start - right.start);
  return projectIntervals(source, intervals);
};

const projectIntervals = (
  source: readonly unknown[],
  intervals: readonly FilterInterval[],
): FilterProjection => {
  const result: unknown[] = [];
  let active: FilterInterval[] = [];
  let next = 0;
  let start = 0;
  while (next < intervals.length || active.length > 0) {
    if (active.length === 0) start = intervals[next]!.start;
    if (intervals[next]?.start === start) {
      while (intervals[next]?.start === start) active.push(intervals[next++]!);
      if (active.length > 1)
        active.sort((left, right) => left.order - right.order);
    }
    let end = intervals[next]?.start ?? source.length;
    const siblings: OutputFilterPath[] = [];
    for (const interval of active) {
      end = Math.min(end, interval.end);
      siblings.push(interval.tail);
    }
    const wholeRow = siblings.some((path) => path.length === 0);
    for (let index = start; index < end; index += 1) {
      const item = source[index];
      if (wholeRow) {
        result.push(item === undefined ? null : item);
        continue;
      }
      const projection = projectChildPaths(item, siblings);
      if (!projection.ok) return projection;
      result.push(projection.value ?? {});
    }
    active = active.filter((interval) => interval.end > end);
    start = end;
  }
  return ok(result);
};

const normalizeSliceIndex = (index: number, length: number): number => {
  const integer = Number.isNaN(index) ? 0 : Math.trunc(index);
  return integer < 0
    ? Math.max(length + integer, 0)
    : Math.min(integer, length);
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
