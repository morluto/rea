import { addAbortListener } from "node:events";
import type {
  AnalysisExecution,
  AnalysisOperation,
  AnalysisOperationPort,
} from "../ports/AnalysisProvider.js";
import type { AnalysisError } from "../domain/analysisErrorBase.js";
import {
  AnalysisCancelledError,
  AnalysisCapabilityUnavailableError,
  AnalysisInputError,
  AnalysisOutputError,
  AnalysisResourceConstraintError,
  cancelledBy,
  carriedReason,
} from "../domain/analysisErrorCore.js";
import {
  omitUnretainedEvidenceFromError,
  projectAnalysisError,
  unretainedEvidenceCandidates,
  type AnalysisErrorProjection,
} from "../domain/analysisErrorProjection.js";
import { analysisErrorWithCleanupDependencies } from "../domain/analysisErrorCleanup.js";
import { analysisErrorWithCancellation } from "../domain/analysisErrorCancellation.js";
import { EvidenceIntegrityError } from "../domain/evidenceErrors.js";
import type { JsonValue } from "../domain/jsonValue.js";
import { analysisBookmarkSchema } from "../domain/native/nativeInventory.js";
import { parseContainingProcedureResolution } from "../domain/native/nativeObservation.js";
import { nativeAddressCoordinateInputSchema } from "../domain/native/nativeAddress.js";
import { dispatchQueuedInterrupts } from "../process/queuedInterrupts.js";
import { resolveAnalysisDocument } from "./AnalysisDocument.js";
import { estimateJsonStorage } from "./JsonAuthenticationHeadroom.js";
import { err, ok, type Result } from "../domain/result.js";

type Facet =
  | { readonly state: "available"; readonly value: JsonValue }
  | {
      readonly state: "unavailable";
      readonly reason: string;
      readonly remediation: string;
      readonly error?: AnalysisErrorProjection;
    };

type AddressContext = {
  readonly address: string;
  readonly document: string;
  readonly name: Facet;
  readonly procedure: Facet;
  readonly comment: Facet;
  readonly inline_comment: Facet;
  readonly bookmarks: Facet;
};

export const ADDRESS_CONTEXT_FACET_OPERATIONS = [
  "address_name",
  "resolve_containing_procedure",
  "comment",
  "inline_comment",
  "list_bookmarks",
] as const satisfies readonly AnalysisOperation[];

const parameters = (
  document: string | undefined,
  address?: string,
): Readonly<Record<string, JsonValue>> => ({
  ...(document === undefined ? {} : { document }),
  ...(address === undefined ? {} : { address }),
});

const executionOptions = (
  signal: AbortSignal | undefined,
): { readonly signal?: AbortSignal } =>
  signal === undefined ? {} : { signal };

export const getNavigationContext = async (
  analysis: AnalysisOperationPort,
  input: { readonly document?: string | undefined },
  signal?: AbortSignal,
): Promise<Result<JsonValue, AnalysisError>> => {
  if (signal?.aborted)
    return err(cancelledBy("get_navigation_context", signal));
  const document =
    input.document ??
    (await analysis.execute("current_document", {}, executionOptions(signal)));
  if (typeof document !== "string" && !document.ok) return document;
  const documentName =
    typeof document === "string" ? document : document.value.result;
  if (typeof documentName !== "string")
    return err(
      new AnalysisOutputError(
        "current_document",
        "expected a document identity string",
      ),
    );
  if (signal?.aborted)
    return err(cancelledBy("get_navigation_context", signal));
  const documentArgs = parameters(documentName);
  const address = await analysis.execute(
    "current_address",
    documentArgs,
    executionOptions(signal),
  );
  if (!address.ok) return address;
  if (typeof address.value.result !== "string")
    return err(
      new AnalysisOutputError("current_address", "expected an address string"),
    );
  if (signal?.aborted)
    return err(cancelledBy("get_navigation_context", signal));
  const procedure = await analysis.execute(
    "resolve_containing_procedure",
    parameters(documentName, address.value.result),
    executionOptions(signal),
  );
  if (!procedure.ok) return procedure;
  const resolution = parseContainingProcedureResolution(procedure.value.result);
  if (!resolution.ok) return resolution;
  if (signal?.aborted)
    return err(cancelledBy("get_navigation_context", signal));
  return ok({
    document: documentName,
    address: address.value.result,
    procedure: resolution.value.found ? resolution.value.procedure.name : null,
  });
};

export function* omitContextEvidenceForDelivery(
  context: AddressContext,
  limit: {
    readonly constraint: "receive-buffer" | "string-length";
    readonly bytesAtLeast: number;
  },
  budgetBytes: number,
): Generator<AddressContext> {
  const names = [
    "name",
    "procedure",
    "comment",
    "inline_comment",
    "bookmarks",
  ] as const;
  const candidates = names.flatMap((name) => {
    const facet = context[name];
    if (facet.state !== "unavailable" || facet.error === undefined) return [];
    return [...unretainedEvidenceCandidates(facet.error)].map((candidate) => {
      const size = estimateJsonStorage(candidate.value, {
        maximumValueBytes: budgetBytes,
        includeSerialized: false,
      }).valueBytes;
      return { name, candidate, size };
    });
  });
  candidates.sort((left, right) => right.size - left.size);
  let current = context;
  for (const { name, candidate } of candidates) {
    const facet = current[name];
    if (facet.state !== "unavailable" || facet.error === undefined) continue;
    const compact = omitUnretainedEvidenceFromError(
      facet.error,
      limit,
      candidate,
    );
    if (compact === undefined) continue;
    current = {
      ...current,
      [name]: {
        ...facet,
        remediation: compact.remediation.action,
        error: compact,
      },
    };
    yield current;
  }
}

export const inspectAddressContext = async (
  analysis: AnalysisOperationPort,
  input: { readonly address: string; readonly document?: string | undefined },
  signal?: AbortSignal,
): Promise<Result<AddressContext, AnalysisError>> => {
  const document = await resolveAnalysisDocument(
    analysis,
    input.document,
    signal,
  );
  if (!document.ok) return document;
  const args = parameters(document.value, input.address);
  const operations = ADDRESS_CONTEXT_FACET_OPERATIONS;
  const completed: Result<AnalysisExecution, AnalysisError>[] = [];
  if (signal?.aborted === true)
    return err(cancelledBy("inspect_address_context", signal));
  let signalCancellation: AnalysisCancelledError | undefined;
  const cancelled = () => {
    signalCancellation = cancelledBy(
      "inspect_address_context",
      carriedReason(signal?.reason),
    );
    completed.push(err(signalCancellation));
  };
  const subscription =
    signal === undefined ? undefined : addAbortListener(signal, cancelled);
  let results: Result<AnalysisExecution, AnalysisError>[];
  try {
    results = await Promise.all(
      operations.map(async (operation) => {
        const result = await analysis.execute(
          operation,
          operation === "list_bookmarks" ? parameters(document.value) : args,
          executionOptions(signal),
        );
        completed.push(result);
        return result;
      }),
    );
  } finally {
    subscription?.[Symbol.dispose]();
  }
  const fatal = contextFailure(completed, signalCancellation);
  if (fatal !== undefined) return err(fatal);
  const name = facet(results[0], operations[0]);
  const procedureResult = results[1];
  const resolution = procedureResult?.ok
    ? parseContainingProcedureResolution(procedureResult.value.result)
    : procedureResult;
  const procedure: Facet = resolution?.ok
    ? { state: "available", value: resolution.value }
    : unavailableFacet(resolution?.error, operations[1]);
  const entry =
    resolution?.ok && resolution.value.found
      ? resolution.value.procedure.address
      : undefined;
  const comment = commentFacet(results[2], operations[2], entry);
  const inlineComment = commentFacet(results[3], operations[3], entry);
  const bookmarks = facet(results[4], operations[4]);
  const matchedBookmarks =
    bookmarks.state === "available"
      ? await matchingBookmarks(
          bookmarks.value,
          resolution?.ok ? resolution.value.query_address : input.address,
          signal,
        )
      : ok(bookmarks);
  if (!matchedBookmarks.ok) return matchedBookmarks;
  return ok({
    address: input.address,
    document: document.value,
    name,
    procedure,
    comment,
    inline_comment: inlineComment,
    bookmarks: matchedBookmarks.value,
  });
};

const commentFacet = (
  result: Result<AnalysisExecution, AnalysisError> | undefined,
  operation: "comment" | "inline_comment",
  entry: string | undefined,
): Facet => {
  if (
    result?.ok === false &&
    result.error instanceof AnalysisCapabilityUnavailableError &&
    !result.error.retryable &&
    result.error.remediationAction === undefined &&
    result.error.continuingCallerGuidance?.remediationAction === undefined &&
    entry !== undefined
  ) {
    return {
      state: "unavailable",
      reason: result.error.message,
      remediation: `If analyze_function is available for this same document, call it with ${JSON.stringify({ procedure: entry })}; use its summary's parent_evidence_id with inspect_analysis_view's native comments facet. Check facet availability, pagination, and the exact requested address; an omitted comment does not establish absence.`,
    };
  }
  return facet(result, operation);
};

const facet = (
  result: Result<AnalysisExecution, AnalysisError> | undefined,
  operation: AnalysisOperation,
): Facet =>
  result?.ok === true
    ? { state: "available", value: result.value.result }
    : unavailableFacet(result?.error, operation);

const unavailableFacet = (
  error: AnalysisError | undefined,
  operation: AnalysisOperation,
): Facet => {
  if (error instanceof AnalysisCapabilityUnavailableError) {
    const projected = projectAnalysisError(error);
    return {
      state: "unavailable",
      reason: error.userMessage ?? error.message,
      remediation:
        error.retryable ||
        error.remediationAction !== undefined ||
        error.fallbackRemediationAction !== undefined ||
        error.continuingCallerGuidance?.remediationAction !== undefined
          ? projected.remediation.action
          : "Review provider availability in binary_session with detail complete and select another supported provider if appropriate. After switching, if a name is known and search_procedures is available, use it to find candidates and verify their identity and coordinates.",
    };
  }
  if (
    error instanceof AnalysisInputError ||
    error instanceof AnalysisResourceConstraintError ||
    (error instanceof EvidenceIntegrityError &&
      error.sourcePublicationRecovery !== undefined)
  ) {
    const projected = projectAnalysisError(error);
    if (
      projected.code === "invalid_request" ||
      projected.code === "resource_constraint" ||
      projected.code === "evidence_integrity_mismatch"
    )
      return {
        state: "unavailable",
        reason: projected.message,
        remediation: projected.remediation.action,
        error: projected,
      };
  }
  return {
    state: "unavailable",
    reason: error?.message ?? `${operation} returned no result`,
    remediation: `Call ${operation} directly to inspect provider availability and diagnostics.`,
  };
};

const isRequestLevelFailure = (error: AnalysisError): boolean =>
  error._tag === "AnalysisCancelledError" ||
  error._tag === "AnalysisTimeoutError" ||
  error._tag === "NoBinaryOpenError" ||
  (error.sourcePublicationRecovery !== undefined &&
    !(error instanceof AnalysisInputError) &&
    !(error instanceof AnalysisResourceConstraintError) &&
    !(error instanceof EvidenceIntegrityError));

const contextFailure = (
  results: readonly Result<AnalysisExecution, AnalysisError>[],
  signalCancellation?: AnalysisCancelledError,
): AnalysisError | undefined => {
  const failures = [
    ...new Set(results.flatMap((result) => (result.ok ? [] : [result.error]))),
  ];
  const marker =
    signalCancellation === undefined
      ? -1
      : failures.indexOf(signalCancellation);
  if (marker >= 0) {
    const reported = failures.findIndex(
      (failure, index) =>
        index > marker &&
        failure instanceof AnalysisCancelledError &&
        failure.cause === signalCancellation?.cause,
    );
    if (reported >= 0) {
      failures[marker] = failures[reported]!;
      failures.splice(reported, 1);
    }
  }
  const first = failures.find(
    (failure) => isRequestLevelFailure(failure) || failure.cleanupIncomplete,
  );
  if (first === undefined) return undefined;
  let combined = first;
  for (const failure of failures) {
    if (failure === first) continue;
    if (failure instanceof AnalysisCancelledError)
      combined = analysisErrorWithCancellation(combined, failure);
    if (failure.cleanupIncomplete) {
      const previous = combined;
      combined = analysisErrorWithCleanupDependencies(
        previous,
        failure,
        "inspect_address_context",
      );
    } else if (
      !(failure instanceof AnalysisCancelledError) &&
      (isRequestLevelFailure(failure) ||
        failure.sourcePublicationRecovery !== undefined)
    ) {
      combined.retainSecondaryFailure(failure);
    }
  }
  return combined;
};

const BOOKMARK_COMPARISONS_PER_STEP = 128;

const matchingBookmarks = async (
  value: JsonValue,
  address: string,
  signal: AbortSignal | undefined,
): Promise<Result<Facet, AnalysisError>> => {
  if (!Array.isArray(value))
    return ok({
      state: "unavailable",
      reason: "list_bookmarks returned malformed output; expected an array.",
      remediation:
        "Retry list_bookmarks directly and report the provider output shape if it remains malformed.",
    });
  const parsed = analysisBookmarkSchema.array().safeParse(value);
  if (!parsed.success)
    return ok({
      state: "unavailable",
      reason:
        "list_bookmarks returned malformed entries; expected an address string and a string or null name.",
      remediation:
        "Retry list_bookmarks directly and report the provider output shape if it remains malformed.",
    });
  const target = nativeAddressCoordinateInputSchema.safeParse(address);
  const matching = [];
  let compared = 0;
  for (const bookmark of parsed.data) {
    if (
      signal !== undefined &&
      ++compared % BOOKMARK_COMPARISONS_PER_STEP === 0
    ) {
      await dispatchQueuedInterrupts();
      if (signal.aborted)
        return err(cancelledBy("inspect_address_context", signal));
    }
    if (bookmark.address === address) {
      matching.push(bookmark);
      continue;
    }
    const candidate = nativeAddressCoordinateInputSchema.safeParse(
      bookmark.address,
    );
    if (
      !target.success ||
      !candidate.success ||
      (target.data.offset === candidate.data.offset &&
        target.data.space !== candidate.data.space)
    )
      return ok({
        state: "unavailable",
        reason:
          "Bookmark address identity could not be compared with the selected address.",
        remediation:
          "Call list_bookmarks directly to inspect the provider addresses.",
      });
    if (
      target.data.offset === candidate.data.offset &&
      target.data.space === candidate.data.space
    )
      matching.push(bookmark);
  }
  return ok({ state: "available", value: matching });
};
