import type {
  CallToolResult,
  ResourceLink,
} from "@modelcontextprotocol/server";
import { STDIO_DEFAULT_MAX_BUFFER_SIZE } from "@modelcontextprotocol/server";

import type { ToolContract } from "../contracts/toolContractTypes.js";
import { summaryParentReference } from "../application/EvidenceInputResolver.js";
import type { EvidenceWriter } from "../application/investigation/InvestigationRecordPort.js";
import type { Evidence } from "../domain/evidence.js";
import { digestCanonicalValue } from "../domain/canonicalDigest.js";
import {
  freezeJsonSnapshot,
  isImmutableJsonSnapshot,
} from "../domain/immutableJson.js";
import { safeParseEvidence } from "../domain/evidenceValidation.js";
import {
  omitUnretainedEvidenceFromError,
  projectAnalysisError,
  projectAnalysisErrorWithoutPartialObservation,
  unretainedEvidenceCandidates,
  type AnalysisErrorProjection,
  type UnretainedEvidenceCandidate,
} from "../domain/analysisErrorProjection.js";
import type {
  AnalysisError,
  ExclusiveLimitOrRemediation,
} from "../domain/analysisErrorBase.js";
import { NoBinaryOpenError } from "../domain/configurationErrors.js";
import type { JsonValue } from "../domain/jsonValue.js";
import type { Result } from "../domain/result.js";
import {
  AnalysisResourceConstraintError,
  cancelledBy,
  isAborted,
  type ResourceConstraintRecovery,
} from "../domain/analysisErrorCore.js";
import {
  mcpResponseBudgetLimit,
  nodeStringCeilingRecovery,
  stdioResponseBudgetRecovery,
} from "../config/mcpResponseBudget.js";
import { analysisSettingLimit } from "../domain/analysisSettingDefinitions.js";
import {
  carriesTargetContentMarker,
  encodeSuccessToolResult,
  encodeToolResultCooperatively,
  errorTextWireBytes,
  measureMcpResultWithinBudgetCooperatively,
  mcpResultStringAllowance,
  MCP_RESULT_STRING_LIMIT,
  NODE_MAX_STRING_LENGTH,
  TARGET_CONTENT_RESULT_META,
  type ToolResultEncoding,
} from "./toolResultEncoding.js";
import { INSPECT_ANALYSIS_VIEW_OPERATION } from "../domain/analysisView/analysisViewErrors.js";
import {
  AGENT_RESULT_BUDGET_SETTING,
  agentBudgetDelivery,
  budgetedSummaryBytesSteps,
  currentAgentResultBudget,
  failureEnvelope,
  PARTIAL_OBSERVATION_DELIVERY,
  type AgentBudgetDelivery,
} from "../domain/agentResultBudget.js";
import {
  currentMcpToolRequest,
  type McpToolRequest,
} from "./McpToolRequest.js";
import { isAgentBudgetOperation } from "../domain/analysisView/retainedViewOperations.js";
import {
  canPageRetainedEvidence,
  DEFAULT_RETAINED_RECOVERY_TOOLS,
  retainedEvidenceLinkCooperatively,
  retainedEvidenceRecovery,
  type RetainedRecoveryTools,
} from "./retainedEvidenceResource.js";
import {
  boundedFailureSummarySteps,
  failureEvidence,
} from "../domain/agentBudgetFailure.js";
import { jsonValueByteLength } from "../domain/jsonValueByteLength.js";
import { isRecord } from "../kernel/isRecord.js";
import { fitsMcpInputLimit } from "./mcpRecoveryAdmission.js";
import { dispatchQueuedInterrupts } from "../process/queuedInterrupts.js";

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

export interface OverflowNextCall {
  readonly operation?: string;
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

const contractOverflow = (
  contract: ToolContract,
  facts?: Readonly<Record<string, JsonValue>>,
): OverflowRecovery => ({
  kind: contract.effects.idempotent ? "stateless" : "committed",
  ...(facts === undefined ? {} : { facts }),
});

const overflowLimits = (overflow: OverflowRecovery) => ({
  ...overflow.facts,
  ...(overflow.next?.operation === undefined
    ? {}
    : { next_operation: overflow.next.operation }),
});

const overflowNextStep = (
  overflow: OverflowRecovery,
  contract: ToolContract,
): string => {
  switch (overflow.kind) {
    case "stateless":
      return (
        overflow.next?.guidance ??
        (contract.cli === true &&
        contract.kind !== "session" &&
        contract.availability !== "active-target"
          ? `Run the same request as the CLI command \`rea ${contract.name.replaceAll("_", "-")}\` for complete JSON output.`
          : "Repeat the call with a narrower selection; nothing was retained or changed.")
      );
    case "retained":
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
    "Call inspect_analysis_view with the supplied continuation arguments to read retained analysis. Follow coverage.next_offset for subsequent pages; reduce the page limit if needed.",
};

const retainedEvidenceOverflow = (
  retainedEvidenceId: string,
  facts: Readonly<Record<string, JsonValue>>,
  tools: RetainedRecoveryTools,
): Extract<OverflowRecovery, { readonly kind: "retained" }> => {
  const located = {
    ...facts,
    evidence_reference: {
      kind: "retained-evidence",
      evidence_id: retainedEvidenceId,
    },
  };
  if (facts.continuation !== undefined)
    return {
      kind: "retained",
      next:
        facts.fallback_continuation === undefined
          ? CONTINUATION_NEXT_CALL
          : {
              ...CONTINUATION_NEXT_CALL,
              guidance: `${CONTINUATION_NEXT_CALL.guidance} If investigation storage is full, use fallback_continuation to page exact Evidence JSON without storing pages.`,
            },
      facts: located,
    };
  const { next, guidance } = retainedEvidenceRecovery(
    retainedEvidenceId,
    tools,
  );
  if (next?.operation !== INSPECT_ANALYSIS_VIEW_OPERATION)
    return {
      kind: "retained",
      next: { ...next, guidance },
      facts: located,
    };
  return {
    kind: "retained",
    next: { operation: next.operation, guidance },
    facts: {
      ...located,
      continuation: { name: next.operation, arguments: next.arguments },
    },
  };
};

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
      readonly inputDiagnostic?: string;
      readonly structuredContent: Readonly<Record<string, JsonValue>>;
    };

const projectedErrorEncodings = new WeakMap<object, ProjectedErrorEncoding>();

export const projectedErrorEncoding = (
  result: object,
): ProjectedErrorEncoding | undefined => projectedErrorEncodings.get(result);

type EvidenceSummarizer = (
  evidence: Evidence,
  signal?: AbortSignal,
) => Result<Evidence, AnalysisError> | Promise<Result<Evidence, AnalysisError>>;

interface DeliveryOptions {
  readonly nativeContinuation?:
    | ((
        evidence: Evidence,
        selected?: JsonValue,
        viewSource?: JsonValue,
      ) => Readonly<Record<string, JsonValue>>)
    | undefined;
  readonly channel?: "mcp" | "local";
  readonly noTargetRecovery?: string;
  readonly retainedRecoveryTools?: RetainedRecoveryTools;
  readonly agentBudgetSeed?: string | undefined;
  readonly summarizeEvidence?: EvidenceSummarizer | undefined;
}

const structuredResult = (
  value: JsonValue,
  content: CallToolResult["content"],
  targetContent: boolean,
): CallToolResult => ({
  content,
  structuredContent: value,
  ...(targetContent ? { _meta: TARGET_CONTENT_RESULT_META } : {}),
});

const referenceKnownMetadata = (
  payload: CallToolResult["structuredContent"],
  tool: string,
  { digest, retainedId }: NonNullable<McpToolRequest["knownMetadata"]>,
): JsonValue | undefined => {
  if (!isRecord(payload)) return undefined;
  if (tool === "binary_session") {
    if (!isRecord(payload.result)) return undefined;
    const { capabilities, tool_availability, ...status } = payload.result;
    if (
      !Array.isArray(capabilities) ||
      !isRecord(tool_availability) ||
      digestCanonicalValue({ capabilities, tool_availability }) !== digest
    )
      return undefined;
    return { ...payload, result: { ...status, session_metadata_ref: digest } };
  }
  if (retainedId === undefined || payload.evidence_id !== retainedId)
    return undefined;
  const { analysis_profile, provider_selection, limitations, ...observed } =
    payload;
  if (
    digestCanonicalValue({
      analysis_profile,
      provider_selection,
      limitations,
    }) !== digest
  )
    return undefined;
  return { ...observed, session_metadata_ref: digest };
};

export class ToolResultDelivery {
  readonly maximumResponseBytes: number;
  readonly resultBudgetBytes: number;
  readonly canPageRetainedEvidence: boolean;
  private readonly retainedRecoveryTools: RetainedRecoveryTools;
  private readonly options: DeliveryOptions;
  private readonly resolveEvidenceSummary: (
    fallback?: EvidenceSummarizer,
  ) => EvidenceSummarizer | undefined;

  constructor(maximumResponseBytes: number, options: DeliveryOptions = {}) {
    const { summarizeEvidence, ...policy } = options;
    this.options = Object.freeze(policy);
    let selectedSummary = summarizeEvidence;
    this.resolveEvidenceSummary = (fallback) => {
      selectedSummary ??= fallback;
      return selectedSummary;
    };
    this.maximumResponseBytes = maximumResponseBytes;
    this.resultBudgetBytes = maximumResponseBytes - 1024;
    this.retainedRecoveryTools =
      options.retainedRecoveryTools ?? DEFAULT_RETAINED_RECOVERY_TOOLS;
    this.canPageRetainedEvidence = canPageRetainedEvidence(
      this.retainedRecoveryTools,
    );
    Object.freeze(this);
  }

  get agentBudgetSeed(): string | undefined {
    return this.options.agentBudgetSeed;
  }

  withNoTargetRecovery(recovery: string): ToolResultDelivery {
    return new ToolResultDelivery(this.maximumResponseBytes, {
      ...this.options,
      noTargetRecovery: recovery,
      summarizeEvidence: this.resolveEvidenceSummary(),
    });
  }

  withRetainedRecoveryTools(tools: RetainedRecoveryTools): ToolResultDelivery {
    return new ToolResultDelivery(this.maximumResponseBytes, {
      ...this.options,
      nativeContinuation: tools.page
        ? this.options.nativeContinuation
        : undefined,
      retainedRecoveryTools: tools,
      summarizeEvidence: this.resolveEvidenceSummary(),
    });
  }

  withMaximumInputElements(maximumInputElements: number): ToolResultDelivery {
    return this.withRetainedRecoveryTools({
      ...this.retainedRecoveryTools,
      maximumInputElements,
    });
  }

  private admittedNativeContinuation(
    evidence: Evidence,
    selected?: JsonValue,
    viewSource?: JsonValue,
  ): Readonly<Record<string, JsonValue>> {
    const { continuation, fallback_continuation, ...facts } =
      this.options.nativeContinuation?.(evidence, selected, viewSource) ?? {};
    const fits = (candidate: JsonValue | undefined) =>
      isRecord(candidate) &&
      isRecord(candidate.arguments) &&
      fitsMcpInputLimit(
        candidate.arguments,
        this.retainedRecoveryTools.maximumInputElements,
      );
    if (continuation === undefined || !fits(continuation)) return facts;
    return {
      ...facts,
      continuation,
      ...(fallback_continuation !== undefined && fits(fallback_continuation)
        ? { fallback_continuation }
        : {}),
    };
  }

  retainedEvidenceRecovery(evidenceId: string) {
    return retainedEvidenceRecovery(evidenceId, this.retainedRecoveryTools);
  }

  withDefaultEvidenceSummary(summarizeEvidence: EvidenceSummarizer): this {
    this.resolveEvidenceSummary(summarizeEvidence);
    return this;
  }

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
  ): Promise<CallToolResult> {
    const { alternatives } = declared;
    const shaped = (value: JsonValue): JsonValue => {
      if (contract.kind !== "session") return value;
      const envelope = { result: value };
      return value !== null &&
        typeof value === "object" &&
        isImmutableJsonSnapshot(value)
        ? freezeJsonSnapshot(envelope)
        : envelope;
    };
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

  async toForwardedToolResult(
    result: Result<JsonValue, AnalysisError>,
    contract: ToolContract,
    forwarded: readonly Readonly<Record<string, JsonValue>>[],
    next?: OverflowNextCall,
  ): Promise<CallToolResult> {
    const overflow = {
      ...contractOverflow(contract),
      ...(next === undefined ? {} : { next }),
    };
    const delivered = await this.toCallToolResult(result, contract, {
      overflow,
    });
    if (!result.ok || delivered.isError === true || forwarded.length === 0)
      return delivered;
    const content = [
      ...delivered.content,
      ...(forwarded as CallToolResult["content"]),
    ];
    const combined = { ...delivered, content };
    if (this.options.channel === "local") return combined;
    const signal = currentMcpToolRequest()?.cancellation.signal;
    let measured;
    try {
      measured = await measureMcpResultWithinBudgetCooperatively(
        combined,
        this.resultBudgetBytes,
        signal,
      );
      signal?.throwIfAborted();
    } catch (cause: unknown) {
      if (!isAborted(signal) || cause !== signal.reason) throw cause;
      return this.toErrorToolResult(
        cancelledBy(contract.name, signal),
        contract.returnsTargetContent,
      );
    }
    if (measured.ok) return combined;
    const projected = mcpResponseOverflowProjection({
      completed: true,
      constraint: "receive-buffer",
      effectiveResponseBytes: this.maximumResponseBytes,
      nextStep: `Use details.result for the tool's completed result. ${overflowNextStep(overflow, contract)}`,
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
          ...(next?.operation === undefined
            ? {}
            : { next_operation: next.operation }),
        },
        {
          remediationAction: projected.remediationAction,
          limit: mcpResponseBudgetLimit(this.maximumResponseBytes),
        },
      ),
      contract.returnsTargetContent,
      { result: result.value },
    );
  }

  async toSummarizableEvidenceToolResult(
    evidence: Evidence,
    contract: ToolContract,
    recorded: Result<unknown, AnalysisError> | undefined,
    viewSource?: JsonValue | (() => JsonValue | undefined),
    recordSummary?: EvidenceWriter["recordEvidence"],
  ): Promise<CallToolResult> {
    const signal = currentMcpToolRequest()?.cancellation.signal;
    if (
      recorded?.ok !== true ||
      recordSummary === undefined ||
      isAborted(signal)
    )
      return this.toEvidenceToolResult(
        evidence,
        contract,
        recorded,
        viewSource,
      );
    let budgeted: Awaited<ReturnType<typeof overBudgetSummary>>;
    try {
      budgeted = await overBudgetSummary(evidence, contract, recordSummary, {
        agentBudgetSeed: this.agentBudgetSeed,
        resultBudgetBytes: this.resultBudgetBytes,
        summarizeEvidence: this.resolveEvidenceSummary(),
        signal,
      });
    } catch (cause: unknown) {
      if (!isAborted(signal) || cause !== signal.reason) throw cause;
      return this.toErrorToolResult(
        cancelledBy(contract.name, signal, {
          partialObservation: {
            kind: "retained-evidence",
            evidence_id: evidence.evidence_id,
          },
        }),
        contract.returnsTargetContent,
      );
    }
    if (budgeted?.kind === "summary-withheld")
      return this.toErrorToolResult(
        withheldSummaryRefusal(contract, budgeted.delivery, budgeted.reason),
        contract.returnsTargetContent,
      );
    if (budgeted !== undefined) {
      return this.successResult(
        {
          summary: budgeted.summary,
          delivery: budgeted.delivery,
        } as unknown as JsonValue,
        contract,
        retainedEvidenceOverflow(
          evidence.evidence_id,
          {
            evidence_id: budgeted.summary.evidence_id,
            agent_budget: budgeted.delivery as unknown as JsonValue,
          },
          this.retainedRecoveryTools,
        ),
        undefined,
        budgeted.link,
      );
    }
    return this.toEvidenceToolResult(evidence, contract, recorded, viewSource);
  }

  toEvidenceToolResult(
    evidence: Evidence,
    contract: ToolContract,
    recorded: Result<unknown, AnalysisError> | undefined,
    viewSource?: JsonValue | (() => JsonValue | undefined),
  ): Promise<CallToolResult> {
    const refusal = this.deliveryRefusal(contract, recorded);
    if (refusal !== undefined) return refusal;
    const recovery = (): OverflowRecovery => {
      const resolvedViewSource =
        typeof viewSource === "function" ? viewSource() : viewSource;
      const facts: Readonly<Record<string, JsonValue>> = {
        evidence_id: evidence.evidence_id,
        ...(recorded === undefined && resolvedViewSource === undefined
          ? {}
          : this.admittedNativeContinuation(
              evidence,
              undefined,
              resolvedViewSource,
            )),
      };
      if (recorded !== undefined)
        return retainedEvidenceOverflow(
          evidence.evidence_id,
          facts,
          this.retainedRecoveryTools,
        );
      return facts.continuation === undefined
        ? contractOverflow(contract, facts)
        : { kind: "stateless", next: CONTINUATION_NEXT_CALL, facts };
    };
    const request = currentMcpToolRequest();
    if (
      recorded?.ok === true &&
      evidence.analysis_profile !== null &&
      request?.knownMetadata !== undefined &&
      request.deliverySelection?.detail === undefined
    )
      request.knownMetadata.retainedId = evidence.evidence_id;
    return this.successResult(
      evidence,
      contract,
      recovery,
      undefined,
      recorded !== undefined && this.retainedRecoveryTools.page
        ? retainedSummaryExample(
            evidence,
            contract,
            this.retainedRecoveryTools.maximumInputElements,
          )
        : undefined,
    );
  }

  async presentKnownMetadata(
    result: CallToolResult,
    tool: string,
    known: NonNullable<McpToolRequest["knownMetadata"]>,
    signal: AbortSignal | undefined,
  ): Promise<CallToolResult | undefined> {
    const [first, ...rest] = result.content;
    if (first?.type !== "text") return result;
    const structuredContent = referenceKnownMetadata(
      result.structuredContent,
      tool,
      known,
    );
    if (structuredContent === undefined) return result;
    const encoded = await encodeToolResultCooperatively(
      structuredContent,
      rest.reduce(
        (remaining, block) => remaining - contentBlockBytes(block),
        this.resultBudgetBytes,
      ),
      {
        representations: "structured-and-text",
        targetContent: carriesTargetContentMarker(result),
        signal,
      },
    );
    if (encoded === undefined) return undefined;
    if (!encoded.ok) return result;
    return {
      ...result,
      structuredContent,
      content: [{ ...first, text: encoded.text }, ...rest],
    };
  }

  toSelectedViewToolResult(
    view: Evidence,
    selection: {
      readonly parent: Evidence;
      readonly parentRetained: boolean;
      readonly request: JsonValue;
    },
    contract: ToolContract,
    recorded: Result<unknown, AnalysisError> | undefined,
  ): Promise<CallToolResult> {
    if (
      selection.parentRetained &&
      recorded?.ok === false &&
      recorded.error instanceof AnalysisResourceConstraintError &&
      recorded.error.resource === "capacity"
    ) {
      const projected = projectAnalysisError(recorded.error);
      const recovery = retainedEvidenceOverflow(
        selection.parent.evidence_id,
        {},
        this.retainedRecoveryTools,
      );
      return this.projectedErrorResult(
        {
          ...projected,
          remediation: {
            action: `The complete Evidence remains retained. ${recovery.next.guidance}`,
          },
          details: { ...projected.details, ...recovery.facts },
        },
        contract.returnsTargetContent,
      );
    }
    const refusal = this.deliveryRefusal(contract, recorded);
    if (refusal !== undefined) return refusal;
    return this.successResult(
      view,
      contract,
      retainedEvidenceOverflow(
        selection.parent.evidence_id,
        {
          evidence_id: view.evidence_id,
          ...this.admittedNativeContinuation(
            selection.parent,
            selection.request,
          ),
        },
        this.retainedRecoveryTools,
      ),
    );
  }

  private deliveryRefusal(
    contract: ToolContract,
    recorded?: Result<unknown, AnalysisError> | undefined,
  ): Promise<CallToolResult> | undefined {
    if (recorded !== undefined && !recorded.ok)
      return this.toErrorToolResult(
        recorded.error,
        contract.returnsTargetContent,
      );
    const signal = currentMcpToolRequest()?.cancellation.signal;
    if (isAborted(signal))
      return this.toErrorToolResult(
        cancelledBy(contract.name, signal),
        contract.returnsTargetContent,
      );
    return undefined;
  }

  recoverErrorOverflow(
    evidence: Evidence,
    recordEvidence: EvidenceWriter["recordEvidence"] | undefined,
    constraint: Extract<
      ToolResultEncoding,
      { readonly ok: false }
    >["constraint"],
  ): {
    readonly nextStep: string;
    readonly limits: Readonly<Record<string, JsonValue>>;
  } {
    const recorded = recordEvidence?.(evidence);
    if (recorded?.ok) {
      const recovery = retainedEvidenceOverflow(
        evidence.evidence_id,
        {},
        this.retainedRecoveryTools,
      );
      const guidance =
        recovery.next.operation === INSPECT_ANALYSIS_VIEW_OPERATION
          ? "Use the continuation to page this error with inspect_analysis_view."
          : recovery.next.guidance;
      return {
        nextStep: `${guidance} The connection remains usable.`,
        limits: overflowLimits(recovery),
      };
    }
    return {
      nextStep:
        constraint === "string-length"
          ? "The original error could not be retained by this server, and repeating the unchanged call fails the same way. Narrow the request so its failure reports less."
          : "The original error could not be retained by this server. Restart REA with a larger REA_MCP_MAX_RESPONSE_BYTES and a matching client receive buffer, then retry.",
      limits:
        recorded === undefined
          ? { retention: "unavailable" }
          : {
              retention: "failed",
              retention_error: projectAnalysisErrorWithoutPartialObservation(
                recorded.error,
              ),
            },
    };
  }

  toErrorToolResult(
    error: AnalysisError,
    targetContent: boolean,
    details?: Readonly<Record<string, JsonValue>>,
  ): Promise<CallToolResult> {
    const base = projectAnalysisError(error);
    const projected =
      details === undefined
        ? base
        : { ...base, details: { ...base.details, ...details } };
    if (
      error instanceof NoBinaryOpenError &&
      this.options.noTargetRecovery !== undefined
    )
      return this.projectedErrorResult(
        {
          ...projected,
          message: this.options.noTargetRecovery,
          remediation: { action: this.options.noTargetRecovery },
        },
        targetContent,
      );
    return this.projectedErrorResult(projected, targetContent);
  }

  toDetailedErrorToolResult(
    error: AnalysisError,
    details: Readonly<Record<string, JsonValue>>,
    targetContent: boolean,
  ): Promise<CallToolResult> {
    const projected = projectAnalysisError(error);
    return this.projectedErrorResult(
      { ...projected, details: { ...projected.details, ...details } },
      targetContent,
    );
  }

  toPartialErrorToolResult(
    error: AnalysisError,
    targetContent: boolean,
    recordEvidence?: EvidenceWriter["recordEvidence"],
    projectRetainedEvidence?: (
      projected: AnalysisErrorProjection,
      evidenceId: string,
    ) => AnalysisErrorProjection,
  ): Promise<CallToolResult> {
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
    const retainedProjection =
      projectRetainedEvidence?.(projected, partial.value.evidence_id) ??
      projected;
    return this.projectedErrorResult(retainedProjection, targetContent, {
      partial: partial.value,
      record: recordEvidence,
    });
  }

  private async projectedErrorResult(
    input: AnalysisErrorProjection,
    targetContent: boolean,
    retained?: {
      readonly partial: Evidence;
      readonly record: EvidenceWriter["recordEvidence"];
    },
  ): Promise<CallToolResult> {
    const signal = currentMcpToolRequest()?.cancellation.signal;
    const observation = retained ?? inlinePartialObservation(input);
    let budgeted: BudgetedPartialObservation | undefined;
    if (observation !== undefined) {
      try {
        budgeted = await budgetedPartialObservation(input, {
          ...observation,
          agentBudgetSeed: this.agentBudgetSeed,
          retained: retained !== undefined,
          summarizeEvidence: this.resolveEvidenceSummary(),
          signal,
        });
      } catch (cause: unknown) {
        if (!isAborted(signal) || cause !== signal.reason) throw cause;
        const { partial, record } = observation;
        const recorded = retained !== undefined || record?.(partial).ok;
        const error = recorded ? withRetainedPartial(input, partial) : input;
        return unencodedError({ error }, targetContent);
      }
    }
    const selected =
      budgeted?.projected ??
      (retained === undefined
        ? input
        : withRetainedPartial(input, retained.partial));
    const failure = await budgetedFailure(
      selected,
      this.agentBudgetSeed,
      signal,
    );
    const projected = failure?.projected ?? selected;
    const link =
      failure === undefined && budgeted === undefined
        ? undefined
        : await this.retainedErrorLink(failure?.evidence, budgeted, signal);
    return this.encodeErrorResult(projected, targetContent, link, signal);
  }

  private async retainedErrorLink(
    failure: Evidence | undefined,
    budgeted: BudgetedPartialObservation | undefined,
    signal: AbortSignal | undefined,
  ): Promise<ResourceLink | undefined> {
    try {
      signal?.throwIfAborted();
      return (
        (failure === undefined
          ? undefined
          : await retainedEvidenceLinkCooperatively(
              failure,
              undefined,
              this.resultBudgetBytes,
              signal,
            )) ??
        (budgeted === undefined
          ? undefined
          : await retainedEvidenceLinkCooperatively(
              budgeted.partial,
              budgeted.completeBytes,
              this.resultBudgetBytes,
              signal,
            ))
      );
    } catch (cause: unknown) {
      if (!isAborted(signal) || cause !== signal.reason) throw cause;
      return undefined;
    }
  }

  private async encodeErrorResult(
    projected: AnalysisErrorProjection,
    targetContent: boolean,
    link: ResourceLink | undefined,
    signal: AbortSignal | undefined,
  ): Promise<CallToolResult> {
    const linkBytes = link === undefined ? 0 : contentBlockBytes(link);
    let structuredContent = { error: projected };
    const failureResult = unencodedError(structuredContent, targetContent);
    const encode = (content: typeof structuredContent) =>
      encodeToolResultCooperatively(
        content,
        this.resultBudgetBytes - linkBytes,
        { representations: "error-text", targetContent, signal },
      );
    let encoded = await encode(structuredContent);
    if (encoded === undefined) return failureResult;
    if (!encoded.ok) {
      let candidateProjection = projected;
      const remaining = await rankErrorOmissions(
        projected,
        this.resultBudgetBytes,
        signal,
      );
      if (remaining === undefined) return failureResult;
      for (const candidate of remaining) {
        const compact = omitUnretainedEvidenceFromError(
          candidateProjection,
          encoded,
          candidate,
        );
        if (compact === undefined) continue;
        candidateProjection = compact;
        const content = { error: compact };
        const compactEncoded = await encode(content);
        if (compactEncoded === undefined) return failureResult;
        if (compactEncoded.ok) {
          structuredContent = content;
          encoded = compactEncoded;
          break;
        }
      }
    }
    const result: CallToolResult = {
      ...failureResult,
      content: encoded.ok
        ? [
            { type: "text", text: encoded.text },
            ...(link === undefined ? [] : [link]),
          ]
        : [],
      structuredContent,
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

  private async successResult(
    value: JsonValue,
    contract: ToolContract,
    recovery: OverflowRecovery | (() => OverflowRecovery),
    alternatives?: (
      failure: Extract<ToolResultEncoding, { readonly ok: false }>,
      budgetBytes: number,
    ) => Iterable<JsonValue>,
    supplement?: ResourceLink | ExampleText,
  ): Promise<CallToolResult> {
    if (this.options.channel === "local")
      return (
        this.deliveryRefusal(contract) ??
        structuredResult(
          value,
          supplement === undefined ? [] : [supplement],
          contract.returnsTargetContent,
        )
      );
    const signal = currentMcpToolRequest()?.cancellation.signal;
    const reservedBytes =
      supplement?.type === "resource_link" ? contentBlockBytes(supplement) : 0;
    const budgetBytes = this.resultBudgetBytes - reservedBytes;
    const encode = (candidate: JsonValue) =>
      encodeSuccessToolResult(
        candidate,
        budgetBytes,
        contract.returnsTargetContent,
        signal,
      );
    let encoded: ToolResultEncoding;
    try {
      encoded = await encode(value);
      signal?.throwIfAborted();
      if (!encoded.ok && alternatives !== undefined) {
        for (const candidate of alternatives(encoded, budgetBytes)) {
          const candidateEncoding = await encode(candidate);
          signal?.throwIfAborted();
          if (candidateEncoding.ok) {
            value = candidate;
            encoded = candidateEncoding;
            break;
          }
        }
      }
    } catch (cause: unknown) {
      if (!isAborted(signal) || cause !== signal.reason) throw cause;
      return this.toErrorToolResult(
        cancelledBy(contract.name, signal),
        contract.returnsTargetContent,
      );
    }
    if (encoded.ok) {
      const content: CallToolResult["content"] = [
        { type: "text", text: encoded.text },
      ];
      if (
        supplement !== undefined &&
        (supplement.type === "resource_link" ||
          encoded.bytes + contentBlockBytes(supplement) <=
            Math.min(budgetBytes, MCP_RESULT_STRING_LIMIT))
      )
        content.push(supplement);
      return structuredResult(value, content, contract.returnsTargetContent);
    }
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
          ...overflowLimits(overflow),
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

const completeBudgetedSteps = async <Value>(
  steps: Generator<void, Value>,
  signal: AbortSignal | undefined,
): Promise<Value> => {
  try {
    signal?.throwIfAborted();
    for (;;) {
      const step = steps.next();
      if (step.done && step.value === undefined) return step.value;
      if (signal !== undefined) {
        await dispatchQueuedInterrupts();
        signal.throwIfAborted();
      }
      if (step.done) return step.value;
    }
  } finally {
    steps.return(undefined as never);
  }
};

const measureBudgetedSummary = (
  input: Parameters<typeof budgetedSummaryBytesSteps>[0],
  signal: AbortSignal | undefined,
): Promise<number | undefined> =>
  completeBudgetedSteps(
    budgetedSummaryBytesSteps(input, signal !== undefined),
    signal,
  );

const overBudgetSummary = async (
  evidence: Evidence,
  contract: ToolContract,
  recordSummary: EvidenceWriter["recordEvidence"],
  limits: {
    readonly agentBudgetSeed: string | undefined;
    readonly resultBudgetBytes: number;
    readonly summarizeEvidence: EvidenceSummarizer | undefined;
    readonly signal: AbortSignal | undefined;
  },
): Promise<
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
  | undefined
> => {
  if (evidence.operation === INSPECT_ANALYSIS_VIEW_OPERATION) return undefined;
  if (!isAgentBudgetOperation(contract.name)) return undefined;
  const selection = currentMcpToolRequest()?.deliverySelection;
  if (selection === undefined) return undefined;
  const budget = currentAgentResultBudget(limits.agentBudgetSeed);
  const completeBytes = await measureBudgetedSummary(
    {
      detail: selection.detail,
      evidence,
      budget,
      retained: true,
      pageable: selection.pageable,
    },
    limits.signal,
  );
  if (completeBytes === undefined || budget === undefined) return undefined;
  const summary = await limits.summarizeEvidence?.(evidence, limits.signal);
  limits.signal?.throwIfAborted();
  if (
    summary?.ok !== true ||
    !contract.outputSchema.safeParse(summary.value).success
  )
    return undefined;
  const facts = {
    operation: evidence.operation,
    evidenceId: evidence.evidence_id,
    completeBytes,
    budget,
    recovery: { kind: "session" },
  } as const;
  const delivery = agentBudgetDelivery(facts);
  const answerBytes = jsonValueByteLength(
    { summary: summary.value, delivery } as unknown as JsonValue,
    budget.bytes + 1,
  );
  if (answerBytes > budget.bytes)
    return {
      kind: "summary-withheld",
      reason: "byte-budget",
      delivery: agentBudgetDelivery({ ...facts, withheld: true }),
    };
  const link = await retainedEvidenceLinkCooperatively(
    evidence,
    completeBytes,
    limits.resultBudgetBytes,
    limits.signal,
  );
  limits.signal?.throwIfAborted();
  if (!recordSummary(summary.value).ok)
    return {
      kind: "summary-withheld",
      reason: "retention",
      delivery: agentBudgetDelivery({
        ...facts,
        withheld: "retention",
      }),
    };
  return {
    kind: "summary",
    summary: summary.value,
    link,
    delivery,
  };
};

type DeliveryRefusalOptions = ExclusiveLimitOrRemediation &
  ResourceConstraintRecovery;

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

const withheldSummaryRefusal = (
  contract: ToolContract,
  delivery: AgentBudgetDelivery,
  reason: "byte-budget" | "retention",
): AnalysisResourceConstraintError =>
  responseRefusal(
    contract.name,
    reason === "byte-budget"
      ? `The complete result and its summary are both over the agent result budget of ${String(delivery.budget_bytes)} bytes; complete Evidence ${delivery.evidence_id} is retained.`
      : `The complete result is over the agent result budget of ${String(delivery.budget_bytes)} bytes and its summary could not be retained; complete Evidence ${delivery.evidence_id} is retained.`,
    { agent_budget: delivery as unknown as JsonValue },
    {
      continuingCallerGuidance: {
        remediationAction: contract.effects.idempotent
          ? "Page the retained complete Evidence with inspect_analysis_view, using details.reported_limits.agent_budget.next.arguments, or repeat the call with detail complete."
          : "Page the retained complete Evidence with inspect_analysis_view, using details.reported_limits.agent_budget.next.arguments. Do not repeat the completed call; its actions already ran.",
      },
      limit: analysisSettingLimit(
        AGENT_RESULT_BUDGET_SETTING,
        delivery.budget_bytes,
        delivery.budget_source,
      ),
    },
  );

type ExampleText = { readonly type: "text"; readonly text: string };

const retainedSummaryExample = (
  evidence: Evidence,
  contract: ToolContract,
  maximumInputElements: number | undefined,
): ExampleText | undefined => {
  if (
    contract.retainedViewExample === undefined ||
    currentMcpToolRequest()?.deliverySelection?.isViewReaderEnabled?.() ===
      false
  )
    return undefined;
  const parent = summaryParentReference(evidence);
  if (parent?.operation !== contract.name) return undefined;
  const arguments_ = {
    source: parent.source,
    view: contract.retainedViewExample,
  };
  if (!fitsMcpInputLimit(arguments_, maximumInputElements)) return undefined;
  return {
    type: "text",
    text: JSON.stringify({
      example: {
        name: INSPECT_ANALYSIS_VIEW_OPERATION,
        arguments: arguments_,
      },
    }),
  };
};

const contentBlockBytes = (block: CallToolResult["content"][number]): number =>
  Buffer.byteLength(JSON.stringify(block)) + 1;

const rankErrorOmissions = async (
  error: AnalysisErrorProjection,
  budgetBytes: number,
  signal: AbortSignal | undefined,
): Promise<UnretainedEvidenceCandidate[] | undefined> => {
  const candidates = [...unretainedEvidenceCandidates(error)];
  if (candidates.length <= 1) return candidates;
  const measured = [];
  for (const candidate of candidates) {
    const size = await errorTextWireBytes(candidate.value, budgetBytes, signal);
    if (size === undefined) return undefined;
    measured.push({ candidate, size });
  }
  if (signal !== undefined) {
    await dispatchQueuedInterrupts();
    if (signal.aborted) return undefined;
  }
  return measured
    .sort((left, right) => right.size - left.size)
    .map(({ candidate }) => candidate);
};

const unencodedError = (
  structuredContent: { readonly error: AnalysisErrorProjection },
  targetContent: boolean,
): CallToolResult => ({
  content: [],
  structuredContent,
  isError: true,
  ...(targetContent ? { _meta: TARGET_CONTENT_RESULT_META } : {}),
});

interface PartialObservation {
  readonly partial: Evidence;
  readonly record: EvidenceWriter["recordEvidence"] | undefined;
}

interface BudgetedPartialObservation {
  readonly projected: AnalysisErrorProjection;
  readonly partial: Evidence;
  readonly completeBytes: number;
}

const budgetedPartialObservation = async (
  projected: AnalysisErrorProjection,
  {
    partial,
    record,
    agentBudgetSeed,
    retained,
    summarizeEvidence,
    signal,
  }: PartialObservation & {
    readonly agentBudgetSeed: string | undefined;
    readonly retained: boolean;
    readonly summarizeEvidence: EvidenceSummarizer | undefined;
    readonly signal: AbortSignal | undefined;
  },
): Promise<BudgetedPartialObservation | undefined> => {
  signal?.throwIfAborted();
  const selection = currentMcpToolRequest()?.deliverySelection;
  if (selection === undefined || record === undefined) return undefined;
  const budget = currentAgentResultBudget(agentBudgetSeed);
  const completeBytes = await measureBudgetedSummary(
    {
      detail: selection.detail,
      evidence: partial,
      budget,
      retained: true,
      pageable: selection.pageable,
      envelope: {
        value: failureEnvelope(projected),
        framingBytes: ERROR_WRAPPER_BYTES,
      },
    },
    signal,
  );
  if (completeBytes === undefined || budget === undefined) return undefined;
  const summary = await summarizeEvidence?.(partial, signal);
  signal?.throwIfAborted();
  if (summary?.ok !== true) return undefined;
  if (!retained && !record(partial).ok) return undefined;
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

const ERROR_WRAPPER_BYTES = Buffer.byteLength('{"error":}');

const isRecordCapacityRefusal = (failure: unknown): boolean =>
  isRecord(failure) &&
  failure.code === "resource_constraint" &&
  isRecord(failure.details) &&
  failure.details.operation === "record_evidence" &&
  failure.details.resource === "capacity";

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

const budgetedFailure = async (
  projected: AnalysisErrorProjection,
  agentBudgetSeed: string | undefined,
  signal: AbortSignal | undefined,
): Promise<
  | {
      readonly projected: AnalysisErrorProjection;
      readonly evidence: Evidence;
    }
  | undefined
> => {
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
  if (isRefusedEvidenceCapacityFailure(projected)) return undefined;
  const wire = { error: projected } as unknown as JsonValue;
  try {
    const completeBytes = await measureBudgetedSummary(
      {
        detail: undefined,
        evidence: wire,
        budget,
        retained: true,
        pageable: true,
      },
      signal,
    );
    if (completeBytes === undefined || isAborted(signal)) return undefined;
    const evidence = failureEvidence("mcp", request.tool, wire);
    const summary = await completeBudgetedSteps(
      boundedFailureSummarySteps(
        projected,
        budget.bytes - ERROR_WRAPPER_BYTES,
        agentBudgetDelivery({
          operation: evidence.operation,
          evidenceId: evidence.evidence_id,
          completeBytes,
          budget,
          recovery: { kind: "session" },
          failure: { tool: request.tool },
        }),
        signal !== undefined,
      ),
      signal,
    );
    if (isAborted(signal) || !selection.record(evidence).ok) return undefined;
    return { evidence, projected: summary };
  } catch (cause: unknown) {
    if (isAborted(signal) && cause === signal.reason) return undefined;
    throw cause;
  }
};

const inlinePartialObservation = (
  projected: AnalysisErrorProjection,
): PartialObservation | undefined => {
  const inline = projected.details?.partial_observation;
  if (inline === undefined) return undefined;
  const partial = safeParseEvidence(inline);
  return partial.ok
    ? {
        partial: partial.value,
        record: currentMcpToolRequest()?.deliverySelection?.record,
      }
    : undefined;
};

const withRetainedPartial = (
  projected: AnalysisErrorProjection,
  partial: Evidence,
): AnalysisErrorProjection => ({
  ...projected,
  details: {
    ...projected.details,
    partial_observation: {
      kind: "retained-evidence",
      evidence_id: partial.evidence_id,
    },
  },
});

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
