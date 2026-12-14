import { hasUnpairedSurrogate } from "../kernel/hasUnpairedSurrogate.js";
import { constants } from "node:buffer";
import type { Writable } from "node:stream";

import { estimateTokenCount } from "tokenx";

import { analysisErrorProjectionSchema } from "../domain/analysisErrorProjectionSchema.js";
import { FAILURE_DELIVERY } from "../domain/agentResultBudget.js";
import { isRecord } from "../kernel/isRecord.js";
import type { ParsedCliOutputArguments } from "./cliOutput.js";
import {
  cliOperationFailureIdentity,
  cliOperationFailurePayload,
  isCliCompletedFailureReport,
} from "../cliLogging.js";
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
import type { OutputFilterPath } from "./outputFilter.js";
import { writeCliJsonLines } from "./jsonLinesOutput.js";
import {
  ToonOutputCleanupFailure,
  toonOutputCancellationStatus,
  writeToonOutput,
} from "./toonOutput.js";
import { analysisErrorWithCleanupDependencies } from "../domain/analysisErrorCleanup.js";
import {
  jsonOutputParts,
  isTerminalOutput,
  writeJsonOutput,
  writeOutputParts,
  writeOutputText,
} from "./jsonOutput.js";
export { toonOutputCancellationStatus as cliOutputCancellationStatus } from "./toonOutput.js";

/** Result metadata supplied by the command that actually ran. */
export interface CliResultOutputMetadata {
  readonly command: string;
  readonly duration: string;
  /** Terminal update notice; selected views and owned envelopes omit it. */
  readonly cta?: CallToAction | undefined;
  readonly renderOutput?: boolean;
  /** The producer owns a failure document whose complete facts must survive filtering. */
  readonly failure?: boolean;
  /**
   * Flags of the per-call controls the result records, by contract field,
   * collected only when a full-output envelope will show them.
   */
  readonly cliControls?: CliResultControls | undefined;
  /** Collects `cliControls` on demand. */
  readonly collectCliControls?: () => CliResultControls | undefined;
}

/** The full-output envelope's metadata: the CLI's presentation, not the result. */
const resultMeta = (metadata: CliResultOutputMetadata) => ({
  command: metadata.command,
  duration: metadata.duration,
  ...(metadata.cta === undefined ? {} : { cta: metadata.cta }),
  ...(metadata.cliControls === undefined
    ? {}
    : { cli_controls: { ...metadata.cliControls } }),
});

/** CLI-only issue tracker URL appended to human-TTY refusal hints. */
const CLI_ISSUE_REPORT_URL = "https://github.com/morluto/rea/issues";

const ISSUE_HINT_ERROR_CODES: ReadonlySet<AnalysisErrorProjection["code"]> =
  new Set(["unsupported_target", "target_unavailable", "execution_failure"]);

const shouldAppendIssueReportHint = (
  projection: AnalysisErrorProjection,
): boolean =>
  ISSUE_HINT_ERROR_CODES.has(projection.code) ||
  projection.details?.reason === "file_format_rejected" ||
  projection.details?.constraint === "file_format_rejected";

/**
 * Interactive terminal presentation gate for command-execution failures:
 * activates only when stdout is a TTY and no explicit format, full-output,
 * token, or filter control was requested.
 */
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

/**
 * Render an `AnalysisErrorProjection` as concise plain text for a human
 * reading an interactive terminal. Never used for piped output, explicit
 * machine formats, or MCP responses.
 */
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

/**
 * Concise human-TTY rendering prints only code, message, and remediation.
 * Bypass it whenever the failure carries preserved local evidence, inline
 * observations, published bundle receipts/errors, or incomplete-cleanup
 * resource records that would otherwise be dropped before exit.
 */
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
    // A bounded failure names the retained record that pages its whole.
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
  value: unknown,
  metadata: CliResultOutputMetadata,
  options: ParsedCliOutputArguments,
  destination: Writable,
): AnalysisErrorProjection | undefined => {
  if (!isHumanTerminalFailurePresentation(options, destination))
    return undefined;
  const candidate = metadata.failure
    ? value
    : cliOperationFailurePayload(value);
  if (candidate === undefined || isCliCompletedFailureReport(value))
    return undefined;
  const parsed = analysisErrorProjectionSchema.safeParse(candidate);
  if (!parsed.success || hasPreservedFailureEvidence(parsed.data))
    return undefined;
  return parsed.data;
};

/** Optional executable-owned result surface for one CLI invocation. */
export interface CliResultOutput {
  readonly isTerminal: boolean;
  readonly handled: boolean;
  readonly failed: boolean;
  readonly error: AnalysisErrorProjection | undefined;
  /** Start another completed invocation on a reusable command registry. */
  begin(options: ParsedCliOutputArguments): void;
  /** Wait for all queued destination writes before its process owner exits. */
  finish(): Promise<void>;
  write(value: unknown, metadata: CliResultOutputMetadata): Promise<boolean>;
  /** Recover only before any stdout has been written. */
  recoverFormattingFailure(cause: unknown): Promise<boolean>;
}

/** Own result presentation, streaming writes and formatting recovery. */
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
        readonly originalFailure: ReturnType<
          typeof cliOperationFailureIdentity
        >;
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
    // A rejected command never reaches write(). Destination failures retain
    // handled ownership. Only a completed, unwritten result can be replaced.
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
    // Recovery must remain actionable even when a token window/count was
    // requested. Do not apply those controls to this small typed failure.
    const recoveryFormat =
      format === "csv" || format === "tsv" ? "json" : format;
    const text = formatCliOutput(
      format === "jsonl" ? jsonLinesErrorRecord(document) : document,
      recoveryFormat,
    );
    return writeOwnedOutput(() => writeOutputText(destination, `${text}\n`));
  };
  const write = async (
    value: unknown,
    metadata: CliResultOutputMetadata,
  ): Promise<boolean> => {
    completed = undefined;
    // Only the full-output envelope shows the result's control flags, so the
    // result is read for them only then.
    const cliControls = options.fullOutput
      ? metadata.collectCliControls?.()
      : undefined;
    const selectedMetadata =
      cliControls === undefined ? metadata : { ...metadata, cliControls };
    const filterPaths = options.filterPaths?.ok
      ? options.filterPaths.value
      : undefined;
    const operationFailure = metadata.failure
      ? value
      : format === "jsonl" || options.fullOutput || filterPaths !== undefined
        ? cliOperationFailurePayload(value)
        : undefined;
    // These presentations own complete documents. A terminal notice must not
    // become part of their selected view, retained envelope or token count.
    const ownsDocument =
      operationFailure !== undefined ||
      (filterPaths !== undefined && filterPaths.length > 0) ||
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
        value,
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
    value: unknown,
    metadata: CliResultOutputMetadata,
    reportedFailure: unknown,
    onHumanFailure: () => void,
  ): Promise<boolean> {
    completed = {
      metadata,
      receipt: cliEvidencePublicationReceipt(),
      originalFailure: cliOperationFailureIdentity(value),
    };
    const humanFailure = resolveHumanFailureProjection(
      value,
      metadata,
      options,
      destination,
    );
    if (humanFailure !== undefined) {
      onHumanFailure();
      return writeOwnedOutput(() =>
        writeOutputText(destination, renderHumanAnalysisError(humanFailure)),
      );
    }
    const filterPaths = options.filterPaths?.ok
      ? options.filterPaths.value
      : undefined;
    // A completed report with a failed verdict, such as an unhealthy doctor
    // report, is still the command's result: --filter-output selects from it.
    // The selection then stands in for the report in the full-output envelope.
    // Whether the outcome failed is decided before selection, so a selection
    // that omits the health signal, or selects nothing, never turns it into a
    // success. JSONL frames every classified failure whole.
    const reportSelection =
      reportedFailure !== undefined &&
      filterPaths !== undefined &&
      format !== "csv" &&
      format !== "tsv" &&
      format !== "jsonl" &&
      isCliCompletedFailureReport(value)
        ? applyCliOutputFilter(value, filterPaths)
        : undefined;
    // An invalid selection is reported as a filter error below instead.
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
    // Suppressed human presentation must never erase
    // the typed failure that this boundary already owns.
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
        const parsedFailure =
          analysisErrorProjectionSchema.safeParse(operationFailure);
        error = parsedFailure.success
          ? parsedFailure.data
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
        `${formatCliOutput(format === "jsonl" ? jsonLinesErrorRecord(document) : document, format)}\n`,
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
      // Scalar strings can be counted or sliced directly. Structured TOON
      // documents must be representable before the encoder can produce text.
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
    // Bare output keeps null and falls back to an empty object for omitted values.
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
      // Token counting materializes JSON. Measure its UTF-16 expansion before
      // allowing that allocation, independently of UTF-8 bytes. Other formats
      // require a complete formatted string.
      const tokenParts = () =>
        jsonOutputParts(document, "json", isTerminalOutput(destination));
      let characters = 0;
      if (format === "json") {
        for (const part of tokenParts()) characters += part.length;
      }
      if (characters <= constants.MAX_STRING_LENGTH) {
        let formatted: string;
        if (format === "json") {
          // Reuse the writer's exact representation after its capacity admission.
          // tokenx requires one string; retain only this bounded formatted value.
          formatted = "";
          for (const part of tokenParts()) formatted += part;
        } else formatted = `${formatCliOutput(document, format)}\n`;
        const count = estimateTokenCount(formatted);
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
              formatted_characters: characters,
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
      // Ordinary Markdown windows share rendering/counting's document, including
      // its missing-selection fallback. Full output windows budget the data
      // separately from their envelope and retain that policy.
      const formatted = formatCliOutput(
        format === "md" && !options.fullOutput ? document : filtered,
        format,
      );
      const window = formatTokenWindow(formatted, options);
      // Keep the established empty human/agent presentation. Nonempty text
      // already belongs to this formatter, even when the whole result fits.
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
    // Once writing starts, a failed destination must not receive another document.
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
        ? writeOutputText(destination, `${formattedText}\n`)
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

/** Apply the parsed output path grammar while merging sibling array selections. */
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
          // Root keys retain implicit per-record traversal, including
          // numeric keys. Only nested array keys address array positions.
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

/** Preserve implicit traversal through every root-array layer before merging slices. */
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

/** Build a fresh object projection; a path ending at a key selects its subtree. */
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

/** Keep key-only array projections compatible; mixed projections use source indices. */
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

/** Union sliced rows and explicit array indices, then emit them in source order. */
const projectArraySlices = (
  source: readonly unknown[],
  paths: readonly OutputFilterPath[],
): FilterProjection => {
  const selected = new Map<number, OutputFilterPath[]>();
  let slice:
    | { start: number; end: number; siblings: readonly OutputFilterPath[] }
    | undefined;
  for (const path of paths) {
    const [segment, ...tail] = path;
    if (segment === undefined) continue;
    if ("key" in segment) {
      // Canonical own array indices share the same identity as slice positions.
      // Missing properties contribute nothing, as in key-only projections.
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
      appendToMapList(selected, index, tail);
      continue;
    }
    if ("index" in segment) {
      const { index } = segment;
      const position = index < 0 ? source.length + index : index;
      if (position >= 0 && position < source.length)
        appendToMapList(selected, position, tail);
      continue;
    }
    const start = normalizeSliceIndex(segment.start, source.length);
    const end = normalizeSliceIndex(segment.end, source.length);
    // A single slice is already in source order with one shared projection.
    if (paths.length === 1) {
      slice = { start, end, siblings: [tail] };
      break;
    }
    for (let index = start; index < end; index += 1)
      appendToMapList(selected, index, tail);
  }
  const result: unknown[] = [];
  const indices = [...selected.keys()].sort((left, right) => left - right);
  const end = slice?.end ?? indices.length;
  for (let at = slice?.start ?? 0; at < end; at += 1) {
    const index = slice === undefined ? indices[at]! : at;
    const siblings = slice?.siblings ?? selected.get(index)!;
    const item = source[index];
    if (siblings.some((path) => path.length === 0)) {
      result.push(item === undefined ? null : item);
      continue;
    }
    const projection = projectChildPaths(item, siblings);
    if (!projection.ok) return projection;
    // Slices have historically retained selected scalar rows as empty objects.
    result.push(projection.value ?? {});
  }
  return ok(result);
};

const normalizeSliceIndex = (index: number, length: number): number => {
  const integer = Number.isNaN(index) ? 0 : Math.trunc(index);
  return integer < 0
    ? Math.max(length + integer, 0)
    : Math.min(integer, length);
};

/**
 * The streaming JSON writer requires JSON values in arrays. Copy only array
 * branches that need normalization so a parent selection never mutates its
 * source value.
 */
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
