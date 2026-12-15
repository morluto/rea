import type {
  CallToolResult,
  ResourceLink,
} from "@modelcontextprotocol/server";
import { STDIO_DEFAULT_MAX_BUFFER_SIZE } from "@modelcontextprotocol/server";

import type { ToolContract } from "../contracts/toolContractTypes.js";
import type { EvidenceWriter } from "../application/investigation/InvestigationRecordPort.js";
import type { Evidence } from "../domain/evidence.js";
import { safeParseEvidence } from "../domain/evidenceValidation.js";
import {
  omitUnretainedEvidenceFromError,
  projectAnalysisError,
  projectAnalysisErrorWithoutPartialObservation,
  unretainedEvidenceCandidates,
  type AnalysisErrorProjection,
} from "../domain/analysisErrorProjection.js";
import type {
  AnalysisError,
  AnalysisErrorOptions,
} from "../domain/analysisErrorBase.js";
import { NoBinaryOpenError } from "../domain/configurationErrors.js";
import type { JsonValue } from "../domain/jsonValue.js";
import type { Result } from "../domain/result.js";
import {
  AnalysisResourceConstraintError,
  type ResourceConstraintRecovery,
} from "../domain/analysisErrorCore.js";
import {
  mcpResponseBudgetLimit,
  nodeStringCeilingRecovery,
  stdioResponseBudgetRecovery,
} from "../config/mcpResponseBudget.js";
import { analysisSettingLimit } from "../domain/analysisSettingDefinitions.js";
import {
  encodeToolResult,
  errorTextWireBytes,
  measureMcpResultWithinBudget,
  mcpResultStringAllowance,
  MCP_RESULT_STRING_LIMIT,
  NODE_MAX_STRING_LENGTH,
  TARGET_CONTENT_RESULT_META,
  type ToolResultEncoding,
} from "./toolResultEncoding.js";
import { summarizeOverBudgetEvidence } from "../application/analysisView/AnalysisViewService.js";
import { INSPECT_ANALYSIS_VIEW_OPERATION } from "../domain/analysisView/analysisViewErrors.js";
import {
  AGENT_RESULT_BUDGET_SETTING,
  agentBudgetDelivery,
  selectedSummaryOverflow,
  budgetedSummaryBytes,
  currentAgentResultBudget,
  failureEnvelopeBytes,
  PARTIAL_OBSERVATION_DELIVERY,
  type AgentBudgetDelivery,
} from "../domain/agentResultBudget.js";
import { currentMcpToolRequest } from "./McpToolRequest.js";
import { isAgentBudgetOperation } from "../domain/analysisView/retainedViewOperations.js";
import { retainedEvidenceLink } from "./retainedEvidenceResource.js";
import {
  boundedFailureSummary,
  failureEvidence,
} from "../domain/agentBudgetFailure.js";
import { jsonValueByteLength } from "../domain/jsonValueByteLength.js";
import { isRecord } from "../kernel/isRecord.js";

/** Project a response-budget refusal without labeling REA's reserved string limit as Node's ceiling. */
export const mcpResponseOverflowProjection = (input: {
  readonly completed: boolean;
  readonly constraint: "receive-buffer" | "string-length";
  readonly effectiveResponseBytes: number;
  readonly nextStep: string;
}): { readonly reason: string; readonly remediationAction: string } => {
  const facts =
    input.constraint === "string-length"
      ? nodeStringCeilingRecovery(
          MCP_RESULT_STRING_LIMIT,
          NODE_MAX_STRING_LENGTH,
        )
      : stdioResponseBudgetRecovery(
          input.effectiveResponseBytes,
          MCP_RESULT_STRING_LIMIT,
          NODE_MAX_STRING_LENGTH,
        );
  const summary =
    input.constraint === "string-length"
      ? input.completed
        ? "The operation completed, but its complete MCP response exceeds REA's reserved single-string limit."
        : "The tool failed, but its complete error response exceeds REA's reserved single-string limit."
      : input.completed
        ? "The operation completed, but its complete MCP response exceeds the stdio response budget. The analysis result was not truncated."
        : "The tool failed, but its complete error response exceeds the MCP response budget.";
  return {
    reason: `${summary} ${facts} ${input.nextStep}`,
    remediationAction: `${input.nextStep} ${facts}`,
  };
};

/** The producer's next call when a completed result does not fit one response. */
export interface OverflowNextCall {
  readonly operation: string;
  /** One or two sentences on how to use that call. */
  readonly guidance: string;
}

/**
 * What a caller can do when a completed result does not fit one MCP
 * response. The producer declares it; delivery renders it and never infers
 * it from a tool name.
 *
 * - `stateless`: nothing was retained or changed, so repeating the call is
 *   safe. A CLI contract that reads no session can be run there instead.
 * - `retained`: the complete result is kept in this session; `next` reads it.
 * - `committed`: the call changed state, so it must not be repeated; `next`,
 *   when present, reads what it committed.
 *
 * `facts` are the identities the next call needs, such as an Evidence
 * reference, a continuation or a committed receipt.
 */
export type OverflowRecovery =
  | {
      readonly kind: "stateless";
      readonly next?: OverflowNextCall;
      readonly facts?: Readonly<Record<string, JsonValue>>;
    }
  | {
      readonly kind: "retained";
      readonly next: OverflowNextCall;
      readonly facts?: Readonly<Record<string, JsonValue>>;
    }
  | {
      readonly kind: "committed";
      readonly next?: OverflowNextCall;
      readonly facts?: Readonly<Record<string, JsonValue>>;
    };

/**
 * A contract's recovery when its producer declared none: a non-idempotent
 * call may have changed state, so only an idempotent one is safe to repeat.
 */
const contractOverflow = (
  contract: ToolContract,
  facts?: Readonly<Record<string, JsonValue>>,
): OverflowRecovery => ({
  kind: contract.effects.idempotent ? "stateless" : "committed",
  ...(facts === undefined ? {} : { facts }),
});

/** The prose an overflow refusal states for its declared recovery. */
const overflowNextStep = (
  overflow: OverflowRecovery,
  contract: ToolContract,
): string => {
  switch (overflow.kind) {
    case "stateless":
      // Only a one-shot command that reads no session state reproduces a
      // result nothing retained; a session's target, annotations or records
      // do not exist in a new CLI process.
      return (
        overflow.next?.guidance ??
        (contract.cli === true &&
        contract.kind !== "session" &&
        contract.availability !== "active-target"
          ? `Run the same request as the CLI command \`rea ${contract.name.replaceAll("_", "-")}\` for complete JSON output.`
          : "Repeat the call with a narrower selection; nothing was retained or changed.")
      );
    case "retained":
      // The retained record is the complete result, so the next call reads
      // it; repeating the call is unnecessary and, with effects, unsafe.
      return contract.effects.idempotent
        ? overflow.next.guidance
        : `${overflow.next.guidance} Do not repeat the completed call; its actions already ran.`;
    case "committed":
      return [
        overflow.next?.guidance,
        "Do not repeat the completed call; its change was committed.",
      ]
        .filter(Boolean)
        .join(" ");
  }
};

const CONTINUATION_NEXT_CALL: OverflowNextCall = {
  operation: "inspect_analysis_view",
  guidance:
    "Call inspect_analysis_view with the supplied continuation arguments to read retained analysis. Follow coverage.next_offset for subsequent pages; reduce the page limit if needed, or export the complete retained Evidence.",
};

/** The recovery for Evidence a session retained, read in pages or exported. */
const retainedEvidenceOverflow = (
  facts: Readonly<Record<string, JsonValue>>,
): OverflowRecovery => ({
  kind: "retained",
  next:
    facts.continuation === undefined
      ? {
          operation: "export_evidence_bundle",
          guidance:
            "Export the retained Evidence with export_evidence_bundle to consume the complete analysis.",
        }
      : CONTINUATION_NEXT_CALL,
  facts,
});

/** Immutable encoding and recovery policy shared by one MCP server. */
/** The encoding already computed by `ToolResultDelivery` for a structured error result. */
export type ProjectedErrorEncoding =
  | {
      readonly ok: true;
      readonly budgetBytes: number;
      readonly targetContent: boolean;
      readonly text: string;
    }
  | {
      readonly ok: false;
      readonly budgetBytes: number;
      readonly targetContent: boolean;
      readonly encoding: Extract<ToolResultEncoding, { readonly ok: false }>;
      readonly structuredContent: Readonly<Record<string, JsonValue>>;
    };

const projectedErrorEncodings = new WeakMap<object, ProjectedErrorEncoding>();

/** Return the `ToolResultDelivery` encoding stamped on this exact error result, if any. */
export const projectedErrorEncoding = (
  result: object,
): ProjectedErrorEncoding | undefined => projectedErrorEncodings.get(result);

export class ToolResultDelivery {
  readonly maximumResponseBytes: number;
  readonly resultBudgetBytes: number;
  constructor(
    maximumResponseBytes: number,
    private readonly nativeContinuation: (
      evidence: Evidence,
      selected?: JsonValue,
      viewSource?: JsonValue,
    ) => Readonly<Record<string, JsonValue>> = () => ({}),
    private readonly noTargetRecovery?: string,
    /** REA_AGENT_RESULT_BUDGET_BYTES from the environment this server captured. */
    readonly agentBudgetSeed?: string,
  ) {
    this.maximumResponseBytes = maximumResponseBytes;
    this.resultBudgetBytes = maximumResponseBytes - 1024;
    Object.freeze(this);
  }

  /** Bind scope-specific recovery without mutating a shared delivery policy. */
  withNoTargetRecovery(recovery: string): ToolResultDelivery {
    return new ToolResultDelivery(
      this.maximumResponseBytes,
      this.nativeContinuation,
      recovery,
      this.agentBudgetSeed,
    );
  }

  /**
   * Serialize a plain application result or its actionable error. A
   * producer that knows what an overflowing caller can do declares it;
   * otherwise the contract's own effects decide.
   */
  toCallToolResult(
    result: Result<JsonValue, AnalysisError>,
    contract: ToolContract,
    declared: {
      readonly overflow?: OverflowRecovery;
      readonly alternatives?: (
        failure: Extract<ToolResultEncoding, { readonly ok: false }>,
        budgetBytes: number,
      ) => Iterable<JsonValue>;
    } = {},
  ): CallToolResult {
    const { alternatives } = declared;
    // A session tool's result is delivered inside `result`, alternatives too.
    const shaped = (value: JsonValue): JsonValue =>
      contract.kind === "session" ? { result: value } : value;
    return result.ok
      ? this.successResult(
          shaped(result.value),
          contract,
          declared.overflow ?? contractOverflow(contract),
          alternatives === undefined
            ? undefined
            : function* (failure, budgetBytes) {
                for (const alternative of alternatives(failure, budgetBytes))
                  yield shaped(alternative);
              },
        )
      : this.toErrorToolResult(result.error, contract.returnsTargetContent);
  }

  /**
   * A plain result followed by the content blocks a forwarded tool returned,
   * such as a computer's screenshot, unchanged. When the whole response does
   * not fit the budget, the error keeps the tool's own result, whose ids name
   * what it started, and says how to ask for a smaller image.
   */
  toForwardedToolResult(
    result: Result<JsonValue, AnalysisError>,
    contract: ToolContract,
    forwarded: readonly Readonly<Record<string, JsonValue>>[],
  ): CallToolResult {
    const delivered = this.toCallToolResult(result, contract);
    if (delivered.isError === true || forwarded.length === 0) return delivered;
    // The blocks are the upstream MCP result's own, validated by its client.
    const content = [
      ...delivered.content,
      ...(forwarded as CallToolResult["content"]),
    ];
    const combined = { ...delivered, content };
    const measured = measureMcpResultWithinBudget(
      combined,
      this.resultBudgetBytes,
    );
    if (measured.ok) return combined;
    const projected = mcpResponseOverflowProjection({
      completed: true,
      constraint: "receive-buffer",
      effectiveResponseBytes: this.maximumResponseBytes,
      nextStep:
        "The tool's own result, without the forwarded content, is details.result; use its ids, and ask for a smaller image: a screenshot region, or format jpeg with a lower quality.",
    });
    return this.toErrorToolResult(
      responseRefusal(
        contract.name,
        projected.reason,
        {
          boundary: "mcp-response",
          result_budget_bytes: this.resultBudgetBytes,
          response_bytes_at_least: measured.bytesAtLeast,
          constraint: measured.constraint,
        },
        {
          remediationAction: projected.remediationAction,
          limit: mcpResponseBudgetLimit(this.maximumResponseBytes),
        },
      ),
      contract.returnsTargetContent,
      { result: result.ok ? result.value : null },
    );
  }

  /** A default view has its own response size; its complete parent is already retained. */
  toDefaultSummaryToolResult(
    complete: Evidence,
    summary: Evidence,
    contract: ToolContract,
    recordSummary: EvidenceWriter["recordEvidence"] | undefined,
  ): CallToolResult {
    const overflow = selectedSummaryOverflow(
      summary as unknown as JsonValue,
      this.agentBudgetSeed,
    );
    if (overflow !== undefined) {
      const delivery = agentBudgetDelivery({
        operation: complete.operation,
        evidenceId: complete.evidence_id,
        completeBytes: jsonValueByteLength(complete),
        budget: overflow.budget,
        recovery: { kind: "session" },
        withheld: true,
        withheldSummaryBytes: overflow.bytesAtLeast,
      });
      return this.toErrorToolResult(
        withheldSummaryRefusal(contract, delivery, "selected-summary-budget"),
        contract.returnsTargetContent,
      );
    }
    return this.toEvidenceToolResult(
      summary,
      contract,
      recordSummary?.(summary),
    );
  }

  /** Deliver Evidence using the producer's explicit recording acknowledgment. */
  toEvidenceToolResult(
    evidence: Evidence,
    contract: ToolContract,
    recorded: Result<unknown, AnalysisError> | undefined,
    viewSource?: JsonValue | (() => JsonValue | undefined),
    /** Retains a budgeted summary as `detail: "summary"` would; none, no budget. */
    recordSummary?: EvidenceWriter["recordEvidence"],
  ): CallToolResult {
    if (recorded !== undefined && !recorded.ok)
      return this.toErrorToolResult(
        recorded.error,
        contract.returnsTargetContent,
      );
    // Only a retained record can be replaced by its summary.
    const budgeted =
      recorded === undefined
        ? undefined
        : overBudgetSummary(evidence, contract, recordSummary, {
            agentBudgetSeed: this.agentBudgetSeed,
            resultBudgetBytes: this.resultBudgetBytes,
          });
    if (budgeted?.kind === "summary-withheld")
      return this.toErrorToolResult(
        withheldSummaryRefusal(contract, budgeted.delivery, budgeted.reason),
        contract.returnsTargetContent,
      );
    if (budgeted !== undefined) {
      // The delivery facts travel inside the structured result, so clients
      // that forward only `structuredContent` and clients that forward only
      // its text both receive them. The frame check covers the link after it.
      const delivered = this.successResult(
        {
          summary: budgeted.summary,
          delivery: budgeted.delivery,
        } as unknown as JsonValue,
        contract,
        retainedEvidenceOverflow({
          evidence_id: budgeted.summary.evidence_id,
          evidence_reference: {
            kind: "retained-evidence",
            evidence_id: evidence.evidence_id,
          },
          agent_budget: budgeted.delivery as unknown as JsonValue,
        }),
        undefined,
        budgeted.link === undefined ? 0 : contentBlockBytes(budgeted.link),
      );
      return delivered.isError === true || budgeted.link === undefined
        ? delivered
        : { ...delivered, content: [...delivered.content, budgeted.link] };
    }
    return this.successResult(evidence, contract, () => {
      const resolvedViewSource =
        typeof viewSource === "function" ? viewSource() : viewSource;
      // A view names its caller's source, which needs no session to read again.
      const facts: Readonly<Record<string, JsonValue>> = {
        evidence_id: evidence.evidence_id,
        ...(recorded === undefined && resolvedViewSource === undefined
          ? {}
          : this.nativeContinuation(evidence, undefined, resolvedViewSource)),
      };
      if (recorded !== undefined)
        return retainedEvidenceOverflow({
          ...facts,
          evidence_reference: {
            kind: "retained-evidence",
            evidence_id: evidence.evidence_id,
          },
        });
      return facts.continuation === undefined
        ? contractOverflow(contract, facts)
        : { kind: "stateless", next: CONTINUATION_NEXT_CALL, facts };
    });
  }

  /**
   * Deliver a caller-selected view of an already retained parent. Overflow
   * recovery names that parent and a smaller page of the same selection,
   * since the view record itself is not an analysis-view parent.
   */
  toSelectedViewToolResult(
    view: Evidence,
    selection: { readonly parent: Evidence; readonly request: JsonValue },
    contract: ToolContract,
    recorded: Result<unknown, AnalysisError> | undefined,
  ): CallToolResult {
    return recorded !== undefined && !recorded.ok
      ? this.toErrorToolResult(recorded.error, contract.returnsTargetContent)
      : this.successResult(
          view,
          contract,
          retainedEvidenceOverflow({
            evidence_id: view.evidence_id,
            evidence_reference: {
              kind: "retained-evidence",
              evidence_id: selection.parent.evidence_id,
            },
            ...this.nativeContinuation(selection.parent, selection.request),
          }),
        );
  }

  /**
   * Project an error without allocating oversized repeated MCP text.
   * `targetContent` is the failing tool's `returnsTargetContent`: a failure
   * can carry target-derived text (a message, captured output, or a partial
   * observation), so it is marked exactly like that tool's successful results.
   */
  toErrorToolResult(
    error: AnalysisError,
    targetContent: boolean,
    details?: Readonly<Record<string, JsonValue>>,
  ): CallToolResult {
    const base = projectAnalysisError(error);
    const projected =
      details === undefined
        ? base
        : { ...base, details: { ...base.details, ...details } };
    if (
      error instanceof NoBinaryOpenError &&
      this.noTargetRecovery !== undefined
    )
      return this.projectedErrorResult(
        {
          ...projected,
          message: this.noTargetRecovery,
          remediation: { action: this.noTargetRecovery },
        },
        targetContent,
      );
    return this.projectedErrorResult(projected, targetContent);
  }

  /**
   * Deliver an error with facts its operation observed alongside it (an
   * open's selection at failure, say) added to the error's own details.
   */
  toDetailedErrorToolResult(
    error: AnalysisError,
    details: Readonly<Record<string, JsonValue>>,
    targetContent: boolean,
  ): CallToolResult {
    const projected = projectAnalysisError(error);
    return this.projectedErrorResult(
      { ...projected, details: { ...projected.details, ...details } },
      targetContent,
    );
  }

  /** Retain valid partial Evidence and reference it only after recording succeeds. */
  toPartialErrorToolResult(
    error: AnalysisError,
    targetContent: boolean,
    recordEvidence?: EvidenceWriter["recordEvidence"],
  ): CallToolResult {
    if (recordEvidence === undefined)
      return this.toErrorToolResult(error, targetContent);
    const partial = safeParseEvidence(error.partialObservation);
    if (!partial.ok) return this.toErrorToolResult(error, targetContent);
    const recorded = recordEvidence(partial.value);
    const projected = projectAnalysisError(error);
    if (!recorded.ok)
      return this.projectedErrorResult(
        {
          ...projected,
          details: {
            ...projected.details,
            // The ledger states whether the record is already retained; only
            // without that fact is retention unknown.
            partial_observation: ledgerRetentionFact(
              recorded.error.partialObservation,
              partial.value,
            ) ?? {
              kind: "inline-evidence",
              retention: "unknown",
              evidence: partial.value,
            },
            retention_error: projectAnalysisErrorWithoutPartialObservation(
              recorded.error,
            ),
          },
        },
        targetContent,
      );
    // A retained partial that fits is referenced by ID, as before; one over
    // the budget is replaced by its summary and the cursor that pages it.
    const budgeted = budgetedPartialObservation(projected, {
      partial: partial.value,
      record: recordEvidence,
      agentBudgetSeed: this.agentBudgetSeed,
      retained: true,
    });
    return this.projectedErrorResult(
      budgeted?.projected ?? {
        ...projected,
        details: {
          ...projected.details,
          partial_observation: {
            kind: "retained-evidence",
            evidence_id: partial.value.evidence_id,
          },
        },
      },
      targetContent,
      budgeted,
    );
  }

  private projectedErrorResult(
    input: AnalysisErrorProjection,
    targetContent: boolean,
    /** A partial observation the caller already budgeted. */
    budgetedPartial?: BudgetedPartialObservation,
  ): CallToolResult {
    // Inline partial Evidence over the agent result budget is retained and
    // replaced by its summary. A failure still over the budget after that is
    // retained whole and replaced by its bounded summary.
    const budgeted =
      budgetedPartial ?? inlinePartialWithinBudget(input, this.agentBudgetSeed);
    const failure = budgetedFailure(
      budgeted?.projected ?? input,
      this.agentBudgetSeed,
    );
    const projected = failure?.projected ?? budgeted?.projected ?? input;
    // The retained record is linked like a successful result's complete
    // record, when one read can deliver it: the failure, else its partial.
    const link =
      (failure === undefined
        ? undefined
        : retainedEvidenceLink(
            failure.evidence,
            jsonValueByteLength(failure.evidence, this.resultBudgetBytes + 1),
            this.resultBudgetBytes,
          )) ??
      (budgeted === undefined
        ? undefined
        : retainedEvidenceLink(
            budgeted.partial,
            budgeted.completeBytes,
            this.resultBudgetBytes,
          ));
    const linkBytes = link === undefined ? 0 : contentBlockBytes(link);
    let structuredContent = { error: projected };
    // Errors reach the wire as text only; the structured copy is a private
    // carrier the transport removes after its own budget check.
    const encode = (content: typeof structuredContent) =>
      encodeToolResult(
        content,
        this.resultBudgetBytes - linkBytes,
        "error-text",
        targetContent,
      );
    let encoded = encode(structuredContent);
    if (!encoded.ok) {
      let candidateProjection = projected;
      const rawCandidates = [
        ...unretainedEvidenceCandidates(candidateProjection),
      ];
      const remaining =
        rawCandidates.length <= 1
          ? rawCandidates
          : rawCandidates
              .map((candidate) => ({
                candidate,
                size: errorTextWireBytes(
                  candidate.value,
                  this.resultBudgetBytes,
                ),
              }))
              .sort((left, right) => right.size - left.size)
              .map(({ candidate }) => candidate);
      for (const candidate of remaining) {
        const compact = omitUnretainedEvidenceFromError(
          candidateProjection,
          encoded,
          candidate,
        );
        if (compact === undefined) continue;
        candidateProjection = compact;
        const content = { error: compact };
        const compactEncoded = encode(content);
        if (compactEncoded.ok) {
          structuredContent = content;
          encoded = compactEncoded;
          break;
        }
      }
    }
    // The transport retains an oversized projected error before replacing it
    // with a recoverable delivery constraint, using this same budget.
    const result: CallToolResult = {
      content: encoded.ok
        ? [
            { type: "text", text: encoded.text },
            ...(link === undefined ? [] : [link]),
          ]
        : [],
      structuredContent,
      isError: true,
      ...(targetContent ? { _meta: TARGET_CONTENT_RESULT_META } : {}),
    };
    projectedErrorEncodings.set(
      result,
      encoded.ok
        ? {
            ok: true,
            budgetBytes: this.resultBudgetBytes,
            targetContent,
            text: encoded.text,
          }
        : {
            ok: false,
            budgetBytes: this.resultBudgetBytes,
            targetContent,
            encoding: encoded,
            structuredContent,
          },
    );
    return result;
  }

  private successResult(
    value: JsonValue,
    contract: ToolContract,
    recovery: OverflowRecovery | (() => OverflowRecovery),
    alternatives?: (
      failure: Extract<ToolResultEncoding, { readonly ok: false }>,
      budgetBytes: number,
    ) => Iterable<JsonValue>,
    /** Bytes the caller adds to a successful result after this encoding. */
    reservedBytes = 0,
  ): CallToolResult {
    const budgetBytes = this.resultBudgetBytes - reservedBytes;
    let encoded = encodeToolResult(
      value,
      budgetBytes,
      "structured-and-text",
      contract.returnsTargetContent,
    );
    if (!encoded.ok && alternatives !== undefined)
      for (const candidate of alternatives(encoded, budgetBytes)) {
        const candidateEncoding = encodeToolResult(
          candidate,
          budgetBytes,
          "structured-and-text",
          contract.returnsTargetContent,
        );
        if (candidateEncoding.ok) {
          value = candidate;
          encoded = candidateEncoding;
          break;
        }
      }
    if (encoded.ok)
      return {
        content: [{ type: "text", text: encoded.text }],
        structuredContent: value,
        ...(contract.returnsTargetContent
          ? { _meta: TARGET_CONTENT_RESULT_META }
          : {}),
      };
    const overflow = typeof recovery === "function" ? recovery() : recovery;
    const nextStep = overflowNextStep(overflow, contract);
    const projected = mcpResponseOverflowProjection({
      completed: true,
      constraint: encoded.constraint,
      effectiveResponseBytes: this.maximumResponseBytes,
      nextStep,
    });
    return this.toErrorToolResult(
      responseRefusal(
        contract.name,
        projected.reason,
        {
          boundary: "mcp-response",
          default_receive_buffer_bytes: STDIO_DEFAULT_MAX_BUFFER_SIZE,
          result_budget_bytes: this.resultBudgetBytes,
          max_string_code_units: MCP_RESULT_STRING_LIMIT,
          response_bytes_at_least: encoded.bytesAtLeast,
          response_code_units_at_least: encoded.codeUnitsAtLeast,
          constraint: encoded.constraint,
          ...overflow.facts,
          ...(overflow.next === undefined
            ? {}
            : { next_operation: overflow.next.operation }),
        },
        encoded.constraint === "string-length"
          ? mcpResultStringAllowance(nextStep)
          : {
              remediationAction: projected.remediationAction,
              limit: mcpResponseBudgetLimit(this.maximumResponseBytes),
            },
      ),
      contract.returnsTargetContent,
    );
  }
}

/**
 * The retained summary that replaces complete Evidence over the agent result
 * budget, for a request whose caller left `detail` to that budget. A
 * selected view, an explicit `detail`, an operation without a summary view,
 * or a summary its contract does not advertise keeps complete delivery.
 */
const overBudgetSummary = (
  evidence: Evidence,
  contract: ToolContract,
  recordSummary: EvidenceWriter["recordEvidence"] | undefined,
  limits: {
    /** REA_AGENT_RESULT_BUDGET_BYTES from the environment the server captured. */
    readonly agentBudgetSeed: string | undefined;
    /** This connection's response budget, which bounds one resource read. */
    readonly resultBudgetBytes: number;
  },
):
  | {
      readonly kind: "summary";
      readonly summary: Evidence;
      readonly delivery: AgentBudgetDelivery;
      readonly link: ResourceLink | undefined;
    }
  | {
      readonly kind: "summary-withheld";
      readonly reason: "byte-budget" | "retention";
      readonly delivery: AgentBudgetDelivery;
    }
  | undefined => {
  if (evidence.operation === INSPECT_ANALYSIS_VIEW_OPERATION) return undefined;
  // Only a tool with a detail selector is budgeted: its caller can always
  // request complete delivery with detail complete.
  if (!isAgentBudgetOperation(contract.name)) return undefined;
  const selection = currentMcpToolRequest()?.deliverySelection;
  if (selection === undefined || recordSummary === undefined) return undefined;
  const budget = currentAgentResultBudget(limits.agentBudgetSeed);
  const completeBytes = budgetedSummaryBytes({
    detail: selection.detail,
    evidence,
    budget,
    retained: true,
    pageable: selection.pageable,
  });
  if (completeBytes === undefined || budget === undefined) return undefined;
  const summary = summarizeOverBudgetEvidence(evidence);
  if (!summary.ok || !contract.outputSchema.safeParse(summary.value).success)
    return undefined;
  const facts = {
    operation: evidence.operation,
    evidenceId: evidence.evidence_id,
    completeBytes,
    budget,
    recovery: { kind: "session" },
  } as const;
  const delivery = agentBudgetDelivery(facts);
  // MCP sends the summary beside its delivery facts. When that answer is
  // itself over the budget, refuse with the same facts instead: the complete
  // Evidence is retained, and delivery.next pages it.
  const answerBytes = jsonValueByteLength(
    { summary: summary.value, delivery } as unknown as JsonValue,
    budget.bytes + 1,
  );
  const reason =
    answerBytes > budget.bytes
      ? "byte-budget"
      : recordSummary(summary.value).ok
        ? undefined
        : "retention";
  if (reason !== undefined)
    return {
      kind: "summary-withheld",
      reason,
      delivery: agentBudgetDelivery({
        ...facts,
        withheld: reason === "retention" ? reason : true,
      }),
    };
  return {
    kind: "summary",
    summary: summary.value,
    link: retainedEvidenceLink(
      evidence,
      completeBytes,
      limits.resultBudgetBytes,
    ),
    delivery,
  };
};

/** The typed recovery a delivery refusal binds, with the limit it enforced. */
type DeliveryRefusalOptions = AnalysisErrorOptions & ResourceConstraintRecovery;

/** A delivery refusal: a response over a boundary this delivery enforces. */
const responseRefusal = (
  operation: string,
  reason: string,
  facts: Readonly<Record<string, JsonValue>>,
  options: DeliveryRefusalOptions,
): AnalysisResourceConstraintError =>
  new AnalysisResourceConstraintError(
    operation,
    "transport",
    reason,
    facts,
    options,
  );

/** Keep paging available when an over-budget result cannot use its summary. */
const withheldSummaryRefusal = (
  contract: ToolContract,
  delivery: AgentBudgetDelivery,
  reason: "byte-budget" | "retention" | "selected-summary-budget",
): AnalysisResourceConstraintError =>
  responseRefusal(
    contract.name,
    reason === "selected-summary-budget"
      ? `The selected summary response is over the agent result budget of ${String(delivery.budget_bytes)} bytes; complete Evidence ${delivery.evidence_id} is retained.`
      : reason === "byte-budget"
        ? `The complete result and its summary are both over the agent result budget of ${String(delivery.budget_bytes)} bytes; complete Evidence ${delivery.evidence_id} is retained.`
        : `The complete result is over the agent result budget of ${String(delivery.budget_bytes)} bytes and its summary could not be retained; complete Evidence ${delivery.evidence_id} is retained.`,
    { agent_budget: delivery as unknown as JsonValue },
    {
      // Only an idempotent call is safe to repeat; one with effects already
      // ran, so the retained record is its result.
      remediationAction: contract.effects.idempotent
        ? "Page the retained complete Evidence with inspect_analysis_view, using details.reported_limits.agent_budget.next.arguments, or repeat the call with detail complete."
        : "Page the retained complete Evidence with inspect_analysis_view, using details.reported_limits.agent_budget.next.arguments. Do not repeat the completed call; its actions already ran.",
      limit: analysisSettingLimit(
        AGENT_RESULT_BUDGET_SETTING,
        delivery.budget_bytes,
        delivery.budget_source,
      ),
    },
  );

/** Wire bytes one more content block adds, with its array separator. */
const contentBlockBytes = (block: ResourceLink): number =>
  Buffer.byteLength(JSON.stringify(block)) + 1;

/** A failure whose over-budget partial observation its summary replaced. */
interface BudgetedPartialObservation {
  readonly projected: AnalysisErrorProjection;
  /** The complete partial Evidence, retained in the session. */
  readonly partial: Evidence;
  readonly completeBytes: number;
}

/**
 * The failure with its partial observation replaced by the retained summary
 * when the complete partial Evidence does not fit the agent result budget
 * left beside the failure's own facts; undefined keeps the failure as it
 * is. The same decision as a successful result's: an explicit `detail`, a
 * session that cannot page a summary, an operation without a summary view,
 * or a record that cannot be retained keeps it unchanged. `retained` says
 * whether the caller already recorded the complete partial Evidence.
 */
const budgetedPartialObservation = (
  projected: AnalysisErrorProjection,
  {
    partial,
    record,
    agentBudgetSeed,
    retained,
  }: {
    readonly partial: Evidence;
    readonly record: EvidenceWriter["recordEvidence"] | undefined;
    readonly agentBudgetSeed: string | undefined;
    readonly retained: boolean;
  },
): BudgetedPartialObservation | undefined => {
  const selection = currentMcpToolRequest()?.deliverySelection;
  if (selection === undefined || record === undefined) return undefined;
  const budget = currentAgentResultBudget(agentBudgetSeed);
  const completeBytes = budgetedSummaryBytes({
    detail: selection.detail,
    evidence: partial,
    budget,
    retained: true,
    pageable: selection.pageable,
    // The wire text is {"error": <failure>}: the failure's own bytes plus
    // its wrapper.
    envelopeBytes: failureEnvelopeBytes(projected) + ERROR_WRAPPER_BYTES,
  });
  if (completeBytes === undefined || budget === undefined) return undefined;
  const summary = summarizeOverBudgetEvidence(partial);
  if (!summary.ok) return undefined;
  if (!retained && !record(partial).ok) return undefined;
  // The summary is retained like an explicit one, so its own ID resolves.
  if (!record(summary.value).ok) return undefined;
  return {
    partial,
    completeBytes,
    projected: {
      ...projected,
      details: {
        ...projected.details,
        partial_observation: summary.value,
        [PARTIAL_OBSERVATION_DELIVERY]: agentBudgetDelivery({
          operation: partial.operation,
          evidenceId: partial.evidence_id,
          completeBytes,
          budget,
          recovery: { kind: "session" },
        }) as unknown as JsonValue,
      },
    },
  };
};

/** Bytes `{"error":}` adds around a projected failure on the wire. */
const ERROR_WRAPPER_BYTES = Buffer.byteLength('{"error":}');

/** A projected ledger refusal for want of retained representation allowance. */
const isRecordCapacityRefusal = (failure: unknown): boolean =>
  isRecord(failure) &&
  failure.code === "resource_constraint" &&
  isRecord(failure.details) &&
  failure.details.operation === "record_evidence" &&
  failure.details.resource === "capacity";

/**
 * A failure that carries completed Evidence the ledger refused for want of
 * retained representation allowance and reports as unretained: the failure
 * itself is that refusal, or the refusal is its `retention_error`. The failure
 * embeds that Evidence, so the failure Evidence is larger than the record just
 * refused and the same allowance refuses it.
 */
const isRefusedEvidenceCapacityFailure = (
  projected: AnalysisErrorProjection,
): boolean => {
  const partial = projected.details?.partial_observation;
  return (
    isRecord(partial) &&
    partial.kind === "unretained-evidence" &&
    (isRecordCapacityRefusal(projected) ||
      isRecordCapacityRefusal(projected.details?.retention_error))
  );
};

/**
 * A failure whose wire text exceeds the agent result budget, retained whole
 * as `mcp_tool_error` Evidence and replaced by its bounded summary, which
 * names that Evidence and the call that pages it. Undefined delivers the
 * failure as it is: it fits, the caller chose `detail: "complete"`, there
 * is no budget, or the session cannot retain or page it.
 */
const budgetedFailure = (
  projected: AnalysisErrorProjection,
  agentBudgetSeed: string | undefined,
):
  | {
      readonly projected: AnalysisErrorProjection;
      readonly evidence: Evidence;
    }
  | undefined => {
  const request = currentMcpToolRequest();
  const selection = request?.deliverySelection;
  if (
    request === undefined ||
    selection?.record === undefined ||
    !selection.pageable ||
    selection.detail === "complete"
  )
    return undefined;
  const budget = currentAgentResultBudget(agentBudgetSeed);
  if (budget === undefined) return undefined;
  const wire = { error: projected } as unknown as JsonValue;
  if (jsonValueByteLength(wire, budget.bytes + 1) <= budget.bytes)
    return undefined;
  if (isRefusedEvidenceCapacityFailure(projected)) return undefined;
  const evidence = failureEvidence("mcp", request.tool, wire);
  if (!selection.record(evidence).ok) return undefined;
  return {
    evidence,
    projected: boundedFailureSummary(
      projected,
      budget.bytes - ERROR_WRAPPER_BYTES,
      agentBudgetDelivery({
        operation: evidence.operation,
        evidenceId: evidence.evidence_id,
        completeBytes: jsonValueByteLength(wire),
        budget,
        recovery: { kind: "session" },
        failure: { tool: request.tool },
      }),
    ),
  };
};

/** Budget a failure's inline partial Evidence with the session's writer. */
const inlinePartialWithinBudget = (
  projected: AnalysisErrorProjection,
  agentBudgetSeed: string | undefined,
): BudgetedPartialObservation | undefined => {
  const inline = projected.details?.partial_observation;
  if (inline === undefined) return undefined;
  const partial = safeParseEvidence(inline);
  if (!partial.ok) return undefined;
  return budgetedPartialObservation(projected, {
    partial: partial.value,
    record: currentMcpToolRequest()?.deliverySelection?.record,
    agentBudgetSeed,
    retained: false,
  });
};

/** The ledger's own retained/unretained fact for this exact record, if it gave one. */
const ledgerRetentionFact = (
  fact: unknown,
  evidence: Evidence,
):
  | { readonly kind: "retained-evidence"; readonly evidence_id: string }
  | { readonly kind: "unretained-evidence"; readonly evidence: Evidence }
  | undefined => {
  if (typeof fact !== "object" || fact === null) return undefined;
  const value = fact as {
    readonly kind?: unknown;
    readonly evidence_id?: unknown;
  };
  if (
    value.kind === "retained-evidence" &&
    value.evidence_id === evidence.evidence_id
  )
    return { kind: "retained-evidence", evidence_id: evidence.evidence_id };
  if (value.kind === "unretained-evidence")
    return { kind: "unretained-evidence", evidence };
  return undefined;
};
