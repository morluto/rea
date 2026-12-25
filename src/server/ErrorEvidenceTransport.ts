import { AsyncLocalStorage } from "node:async_hooks";
import {
  specTypeSchemas,
  isCallToolResult,
  isJSONRPCErrorResponse,
  isJSONRPCRequest,
  isJSONRPCNotification,
  isJSONRPCResultResponse,
  type CallToolResult,
  type JSONRPCMessage,
  type JSONRPCNotification,
  type JSONRPCRequest,
  type MessageExtraInfo,
  type RequestId,
  type Transport,
  type TransportSendOptions,
} from "@modelcontextprotocol/server";
import { analysisErrorProjectionSchema } from "../domain/analysisErrorProjectionSchema.js";
import { transportClosedByOwner } from "./transportOwnerClose.js";
import { ForwardingTransport } from "./ForwardingTransport.js";
import {
  mcpToolLookupRefusal,
  type McpToolLookup,
} from "./mcpToolLookupRefusal.js";
import {
  advertiseToolOutput,
  type AdvertisedToolPresentation,
} from "../contracts/advertisedTool.js";
import type { EvidenceWriter } from "../application/investigation/InvestigationRecordPort.js";
import {
  AnalysisResourceConstraintError,
  CallerAbort,
  isAborted,
  OwnerCancellation,
  type ResourceConstraintRecovery,
} from "../domain/analysisErrorCore.js";
import type { ExclusiveLimitOrRemediation } from "../domain/analysisErrorBase.js";
import { failureEvidence } from "../domain/agentBudgetFailure.js";
import { ownedJsonObjectSchema, type JsonValue } from "../domain/jsonValue.js";
import {
  mcpResponseOverflowProjection,
  type ToolResultDelivery,
} from "./ToolResultDelivery.js";
import { toolReturnsTargetContent } from "../contracts/toolEffects.js";
import {
  carriesTargetContentMarker,
  encodeToolResult,
  measureMcpResultWithinBudget,
  mcpResultStringAllowance,
  TARGET_CONTENT_RESULT_META,
} from "./toolResultEncoding.js";
import { mcpResponseBudgetLimit } from "../config/mcpResponseBudget.js";
import { mcpInputElementLimit } from "../config/mcpInputBudget.js";
import type { WithAdmittedAnalysis } from "./analysisAdmission.js";
import type { McpToolsListPageBudget } from "../config/mcpToolsListPageBudget.js";
import { paginateToolsList } from "./toolListPagination.js";
import {
  currentMcpToolRequest,
  McpToolRequest,
  runMcpToolRequest,
} from "./McpToolRequest.js";
import { isRecord } from "../kernel/isRecord.js";

const currentRequestSignal = new AsyncLocalStorage<AbortSignal>();

export const currentMcpRequestSignal = (): AbortSignal | undefined =>
  currentRequestSignal.getStore();

interface InFlightMcpRequest {
  readonly id: RequestId;
  toolRequest?: McpToolRequest;
  toolList?: {
    readonly cursor: string | undefined;
    readonly cancellation: AbortController;
  };
  completion?: AbortController;
  replySettling: boolean;
}

const currentInFlight = new AsyncLocalStorage<InFlightMcpRequest>();

const replaceToolResultPayload = (
  original: CallToolResult,
  replacement: CallToolResult,
): CallToolResult => {
  const {
    content: _content,
    structuredContent: _structuredContent,
    isError: _isError,
    _meta,
    ...envelope
  } = original;
  return {
    ...envelope,
    ...replacement,
    ...(_meta === undefined && replacement._meta === undefined
      ? {}
      : { _meta: { ..._meta, ...replacement._meta } }),
  };
};

const presentOutputSchemasForToolsList = (
  message: JSONRPCMessage,
  requestId: RequestId,
  presentation: AdvertisedToolPresentation["output"],
): JSONRPCMessage => {
  if (
    !isJSONRPCResultResponse(message) ||
    message.id !== requestId ||
    !isRecord(message.result) ||
    !Array.isArray(message.result.tools)
  )
    return message;
  return {
    ...message,
    result: {
      ...message.result,
      tools: message.result.tools.map((tool: unknown) => {
        if (!isRecord(tool) || !isRecord(tool.outputSchema)) return tool;
        const { outputSchema: canonical, ...advertisedTool } = tool;
        const outputSchema = advertiseToolOutput(
          canonical,
          presentation,
          typeof tool.name === "string" ? tool.name : undefined,
        );
        return outputSchema === undefined
          ? advertisedTool
          : { ...advertisedTool, outputSchema };
      }),
    },
  } as JSONRPCMessage;
};

export class ErrorEvidenceTransport extends ForwardingTransport {
  private readonly inFlight = new Map<RequestId, InFlightMcpRequest>();
  private closing = false;

  private get delivery(): ToolResultDelivery {
    return this.currentDelivery();
  }

  constructor(
    transport: Transport,
    private readonly currentEvidenceWriter: () =>
      | EvidenceWriter["recordEvidence"]
      | undefined,
    private readonly currentDelivery: () => ToolResultDelivery,
    private readonly currentAdmission: () => WithAdmittedAnalysis | undefined,
    private readonly outputPresentation: AdvertisedToolPresentation["output"],
    private readonly maximumInputElements: number,
    private readonly evidenceReferenceAlternatives: ReadonlySet<string>,
    private readonly toolsListPageBudget: McpToolsListPageBudget,
    private readonly toolLookup: McpToolLookup,
  ) {
    super(transport);
  }

  protected override receive(
    message: JSONRPCMessage,
    extra?: MessageExtraInfo,
  ): void {
    if (isJSONRPCRequest(message)) {
      this.receiveRequest(message, extra);
      return;
    }
    if (
      isJSONRPCNotification(message) &&
      message.method === "notifications/cancelled"
    )
      this.cancelOwnedRequest(message);
    this.onmessage?.(message, extra);
  }

  private receiveRequest(
    message: JSONRPCRequest,
    extra: MessageExtraInfo | undefined,
  ): void {
    const current = this.inFlight.get(message.id);
    if (current !== undefined) {
      this.rejectDuplicate(message.id);
      return;
    }
    const owner: InFlightMcpRequest = {
      id: message.id,
      replySettling: false,
    };
    this.inFlight.set(message.id, owner);
    const schema = discoveryRequestSchema(message.method);
    const result = schema?.["~standard"].validate(message);
    if (result?.issues !== undefined) {
      void this.send({
        jsonrpc: "2.0",
        id: message.id,
        error: {
          code: -32602,
          message: `Invalid ${message.method} request: ${JSON.stringify(result.issues)}`,
        },
      }).catch((cause: unknown) =>
        this.onerror?.(
          cause instanceof Error ? cause : new Error(String(cause)),
        ),
      );
      return;
    }
    this.observeMethod(owner, message);
    currentInFlight.run(owner, () => this.dispatch(owner, message, extra));
  }

  private rejectDuplicate(id: RequestId): void {
    void this.transport
      .send({
        jsonrpc: "2.0",
        id,
        error: {
          code: -32600,
          message: `Invalid Request: Duplicate in-flight request ID ${String(id)}`,
        },
      })
      .catch((cause: unknown) =>
        this.onerror?.(
          cause instanceof Error ? cause : new Error(String(cause)),
        ),
      );
  }

  private observeMethod(
    owner: InFlightMcpRequest,
    message: JSONRPCRequest,
  ): void {
    if (
      message.method === "tools/call" &&
      typeof message.params?.["name"] === "string"
    ) {
      const name = message.params["name"];
      owner.toolRequest = new McpToolRequest(
        message.id,
        name,
        this.outputPresentation === undefined
          ? message.params._meta?.["rea.tools/known-metadata"]
          : undefined,
      );
      return;
    }
    if (message.method === "tools/list") {
      const params = message.params;
      owner.toolList = {
        cursor:
          isRecord(params) && typeof params.cursor === "string"
            ? params.cursor
            : undefined,
        cancellation: new AbortController(),
      };
      return;
    }
    if (message.method === "completion/complete")
      owner.completion = new AbortController();
  }

  private dispatch(
    owner: InFlightMcpRequest,
    message: JSONRPCMessage,
    extra: MessageExtraInfo | undefined,
  ): void {
    const deliver = (): void => this.onmessage?.(message, extra);
    if (owner.toolRequest !== undefined)
      runMcpToolRequest(owner.toolRequest, deliver);
    else if (owner.completion === undefined) deliver();
    else currentRequestSignal.run(owner.completion.signal, deliver);
  }

  private cancelOwnedRequest(message: JSONRPCNotification): void {
    const id = message.params?.["requestId"];
    if (typeof id !== "string" && typeof id !== "number") return;
    const owner = this.inFlight.get(id);
    if (owner === undefined) return;
    const cancellation = new CallerAbort(
      "request-cancelled",
      message.params?.["reason"],
    );
    this.cancelRequest(owner, cancellation);
    if (!owner.replySettling) this.inFlight.delete(id);
  }

  private cancelRequest(
    owner: InFlightMcpRequest,
    reason: CallerAbort | OwnerCancellation,
  ): void {
    owner.toolRequest?.cancel(reason);
    owner.toolList?.cancellation.abort(reason);
    owner.completion?.abort(reason);
  }

  private cancelAll(reason: CallerAbort | OwnerCancellation): void {
    for (const owner of this.inFlight.values())
      this.cancelRequest(owner, reason);
    this.inFlight.clear();
  }

  protected override closed(): void {
    const disconnected =
      this.closing || transportClosedByOwner(this.transport)
        ? OwnerCancellation.ownerClosed
        : new CallerAbort("client-disconnected");
    this.cancelAll(disconnected);
    this.onclose?.();
  }

  override async close(): Promise<void> {
    this.closing = true;
    try {
      await this.transport.close();
    } finally {
      this.cancelAll(OwnerCancellation.ownerClosed);
    }
  }

  override async send(
    message: JSONRPCMessage,
    options?: TransportSendOptions,
  ): Promise<void> {
    const id =
      "id" in message &&
      (typeof message.id === "string" || typeof message.id === "number")
        ? message.id
        : undefined;
    const settlesRequest =
      id !== undefined &&
      (isJSONRPCResultResponse(message) || isJSONRPCErrorResponse(message));
    const scopedOwner = currentInFlight.getStore();
    const owner = !settlesRequest
      ? undefined
      : scopedOwner?.id === id
        ? scopedOwner
        : scopedOwner === undefined
          ? this.inFlight.get(id)
          : undefined;
    if (owner !== undefined && this.inFlight.get(owner.id) === owner)
      owner.replySettling = true;
    const failedToolCall =
      isJSONRPCResultResponse(message) &&
      isCallToolResult(message.result) &&
      message.result.isError === true
        ? message.result
        : undefined;
    const tool = owner?.toolRequest?.tool;
    const request = this.toolRequestForReply(id, owner);
    const toolList = owner?.toolList;
    request?.beginPublication();
    try {
      const publish = async (): Promise<void> => {
        const reply =
          failedToolCall !== undefined &&
          request?.deliverInputRefusal !== undefined
            ? {
                ...message,
                result: replaceToolResultPayload(
                  failedToolCall,
                  await request.deliverInputRefusal(),
                ),
              }
            : message;
        if (isAborted(request?.cancellation.signal)) return;
        const recovered = await this.recoverProtocolError(reply, tool, request);
        if (
          (toolList?.cancellation ?? owner?.completion)?.signal.aborted === true
        )
          return;
        const advertised =
          toolList !== undefined && id !== undefined
            ? presentOutputSchemasForToolsList(
                recovered,
                id,
                this.outputPresentation,
              )
            : recovered;
        await this.publish(advertised, tool, options, request, toolList);
      };
      const admission = this.currentAdmission();
      if (
        admission !== undefined &&
        request?.holdsAdmission !== true &&
        failedToolCall !== undefined
      ) {
        const admitted = await admission(
          tool ?? "mcp_tool_error",
          request?.cancellation.signal,
          publish,
        );
        if (!admitted.ok)
          await this.publish(
            {
              ...message,
              result: replaceToolResultPayload(
                failedToolCall,
                await this.delivery.toErrorToolResult(
                  admitted.error,
                  tool !== undefined && toolReturnsTargetContent(tool),
                ),
              ),
            },
            tool,
            options,
            request,
            toolList,
          );
      } else await publish();
    } finally {
      request?.finishPublication();
      this.dropSettledOwner(id, owner);
    }
  }

  private toolRequestForReply(
    id: RequestId | undefined,
    owner: InFlightMcpRequest | undefined,
  ): McpToolRequest | undefined {
    if (owner?.toolRequest !== undefined) return owner.toolRequest;
    if (owner !== undefined || id === undefined) return undefined;
    const scoped = currentMcpToolRequest();
    return scoped?.id === id ? scoped : undefined;
  }

  private dropSettledOwner(
    id: RequestId | undefined,
    owner: InFlightMcpRequest | undefined,
  ): void {
    if (owner === undefined || id === undefined) return;
    if (this.inFlight.get(id) !== owner) return;
    this.inFlight.delete(id);
    owner.completion?.abort(OwnerCancellation.ownerClosed);
  }

  private async publish(
    message: JSONRPCMessage,
    tool: string | undefined,
    options: TransportSendOptions | undefined,
    request: McpToolRequest | undefined,
    toolList: { readonly cursor: string | undefined } | undefined,
  ): Promise<void> {
    if (isAborted(request?.cancellation.signal)) return;
    const paged =
      toolList !== undefined &&
      isJSONRPCResultResponse(message) &&
      message.id !== undefined
        ? paginateToolsList(message, toolList.cursor, this.toolsListPageBudget)
        : message;
    if (!isJSONRPCResultResponse(paged) || !isCallToolResult(paged.result)) {
      await this.transport.send(paged, options);
      return;
    }
    if (paged.result.isError !== true) {
      const known = request?.knownMetadata;
      const result =
        known?.retainedId === undefined
          ? paged.result
          : this.delivery.presentKnownMetadata(
              paged.result,
              known.retainedId,
              known.digest,
            );
      return this.transport.send(
        result === paged.result ? paged : { ...paged, result },
        options,
      );
    }
    const { structuredContent: _diagnostic, ...result } = paged.result;
    const marked =
      tool !== undefined &&
      toolReturnsTargetContent(tool) &&
      !carriesTargetContentMarker(result)
        ? {
            ...result,
            _meta: { ...result._meta, ...TARGET_CONTENT_RESULT_META },
          }
        : result;
    await this.transport.send({ ...paged, result: marked }, options);
  }

  private async recoverError(
    message: JSONRPCMessage,
    tool: string | undefined,
    request: McpToolRequest | undefined,
  ): Promise<JSONRPCMessage> {
    if (
      !isJSONRPCResultResponse(message) ||
      !isCallToolResult(message.result) ||
      message.result.isError !== true
    )
      return message;
    const budget = this.delivery.resultBudgetBytes;
    const targetContent =
      carriesTargetContentMarker(message.result) ||
      (tool !== undefined && toolReturnsTargetContent(tool));
    const preencoded = request?.projectedErrorEncoding;
    const [content] = message.result.content;
    if (
      preencoded !== undefined &&
      preencoded.ok &&
      preencoded.budgetBytes === budget &&
      preencoded.targetContent === targetContent &&
      content?.type === "text" &&
      content.text === preencoded.text &&
      message.result.content
        .slice(1)
        .every((block) => block.type === "resource_link")
    )
      return message;
    const preencodedOverflow =
      preencoded !== undefined &&
      !preencoded.ok &&
      preencoded.budgetBytes === budget &&
      preencoded.targetContent === targetContent &&
      message.result.content.length === 0
        ? preencoded
        : undefined;
    const isStructured =
      preencodedOverflow !== undefined ||
      message.result.structuredContent !== undefined;
    const structured =
      preencodedOverflow !== undefined
        ? preencodedOverflow.structuredContent
        : isStructured
          ? ownedJsonObjectSchema.parse(message.result.structuredContent)
          : undefined;
    const sdkResultWithMarker =
      !isStructured &&
      targetContent &&
      !carriesTargetContentMarker(message.result)
        ? {
            ...message.result,
            _meta: {
              ...message.result._meta,
              ...TARGET_CONTENT_RESULT_META,
            },
          }
        : message.result;
    const inputDiagnostic = preencodedOverflow?.inputDiagnostic;
    const diagnostic = !isStructured
      ? message.result.content.find((item) => item.type === "text")?.text
      : inputDiagnostic;
    let encoded =
      preencodedOverflow !== undefined
        ? preencodedOverflow.encoding
        : structured !== undefined
          ? encodeToolResult(structured, budget, "error-text", targetContent)
          : measureMcpResultWithinBudget(sdkResultWithMarker, budget);
    const refusal =
      encoded.ok && request?.handlerStarted !== true && tool !== undefined
        ? await this.inputElementRefusal(tool, diagnostic, targetContent)
        : undefined;
    if (refusal !== undefined) {
      const normalized = replaceToolResultPayload(message.result, refusal);
      const { structuredContent, ...wireResult } = normalized;
      if (isAborted(request?.cancellation.signal)) return message;
      encoded =
        normalized.content.length === 0
          ? encodeToolResult(
              ownedJsonObjectSchema.parse(structuredContent),
              budget,
              "error-text",
              targetContent,
            )
          : measureMcpResultWithinBudget(wireResult, budget);
      if (encoded.ok) return { ...message, result: normalized };
    }
    if (encoded.ok) return message;
    const operation = tool ?? "mcp_tool_error";
    const originalResult = ownedJsonObjectSchema.parse(
      inputDiagnostic === undefined
        ? message.result
        : {
            ...message.result,
            content: [{ type: "text", text: inputDiagnostic }],
          },
    );
    const retainedResult = structured ?? originalResult;
    const originalError = isStructured
      ? analysisErrorProjectionSchema.safeParse(structured?.["error"])
      : undefined;
    const preview =
      diagnostic === undefined
        ? undefined
        : {
            diagnostic_preview: diagnostic.slice(0, 256),
            diagnostic_truncated: diagnostic.length > 256,
          };
    const evidence = failureEvidence(
      "mcp",
      operation,
      preview === undefined
        ? retainedResult
        : {
            boundary:
              inputDiagnostic === undefined
                ? "sdk-input-validation"
                : "mcp-input-validation",
            ...preview,
          },
      originalResult,
    );
    const { nextStep, limits } = this.delivery.recoverErrorOverflow(
      evidence,
      this.currentEvidenceWriter(),
      encoded.constraint,
    );
    const projected = mcpResponseOverflowProjection({
      completed: false,
      constraint: encoded.constraint,
      effectiveResponseBytes: this.delivery.maximumResponseBytes,
      nextStep,
    });
    const replacement = await this.transportConstraintResult(
      operation,
      projected.reason,
      encoded.constraint === "string-length"
        ? mcpResultStringAllowance(nextStep)
        : {
            remediationAction: projected.remediationAction,
            limit: mcpResponseBudgetLimit(this.delivery.maximumResponseBytes),
          },
      {
        boundary: "mcp-response",
        ...(originalError?.success
          ? { original_error_code: originalError.data.code }
          : {}),
        result_budget_bytes: budget,
        response_bytes_at_least: encoded.bytesAtLeast,
        constraint: encoded.constraint,
        ...preview,
        ...limits,
      },
      targetContent,
    );
    return {
      ...message,
      result: replaceToolResultPayload(message.result, replacement),
    };
  }

  private async transportConstraintResult(
    operation: string,
    reason: string,
    options: ExclusiveLimitOrRemediation & ResourceConstraintRecovery,
    limits: Readonly<Record<string, JsonValue>>,
    targetContent: boolean,
  ): Promise<CallToolResult> {
    const deliver = (
      reportedLimits: Readonly<Record<string, JsonValue>>,
    ): Promise<CallToolResult> =>
      this.delivery.toErrorToolResult(
        new AnalysisResourceConstraintError(
          operation,
          "transport",
          reason,
          reportedLimits,
          options,
        ),
        targetContent,
      );
    const signal = currentMcpToolRequest()?.cancellation.signal;
    const delivered = await deliver(limits);
    const preview = limits.diagnostic_preview;
    if (
      isAborted(signal) ||
      delivered.content.length > 0 ||
      typeof preview !== "string"
    )
      return delivered;
    let low = 0;
    let high = preview.length - 1;
    let fitted: CallToolResult | undefined;
    let fittedLength = -1;
    while (low <= high) {
      const length = Math.floor((low + high) / 2);
      const candidate = await deliver({
        ...limits,
        diagnostic_preview: preview.slice(0, length),
        diagnostic_truncated: true,
      });
      if (isAborted(signal)) return candidate;
      if (candidate.content.length > 0) {
        fitted = candidate;
        fittedLength = length;
        low = length + 1;
      } else high = length - 1;
    }
    if (fitted !== undefined && fittedLength > 0) return fitted;
    const { diagnostic_preview: _preview, ...withoutPreview } = limits;
    const omitted = await deliver({
      ...withoutPreview,
      diagnostic_truncated: preview.length > 0,
    });
    return omitted.content.length > 0 || fitted === undefined
      ? omitted
      : fitted;
  }

  private async inputElementRefusal(
    tool: string,
    text: string | undefined,
    targetContent: boolean,
  ): Promise<CallToolResult | undefined> {
    if (
      text !==
      `Invalid arguments for tool ${tool}: arguments contain more than the maximum of ${String(this.maximumInputElements)} elements`
    )
      return undefined;
    const error = new AnalysisResourceConstraintError(
      tool,
      "transport",
      "The MCP tool arguments exceed the configured input element allowance; schema validation and tool execution did not start.",
      { max_input_elements: this.maximumInputElements },
      {
        remediationAction:
          tool === "inspect_analysis_view"
            ? 'If using inline Evidence, save the Evidence record as a local JSON file and use source {"kind":"evidence-file","path":"..."}; if it is retained, use its retained-evidence ID. Otherwise reduce the combined array elements and object members, or restart REA with a larger REA_MCP_MAX_INPUT_ELEMENTS allowance.'
            : this.evidenceReferenceAlternatives.has(tool)
              ? 'If the source Evidence is retained, use {"kind":"retained-evidence","evidence_id":"ev_..."} for declared Evidence fields; use a summary\'s parent_evidence_id for its complete source. Otherwise import the originating Evidence bundle when available. Reduce the arguments, or restart REA with a larger REA_MCP_MAX_INPUT_ELEMENTS allowance.'
              : "Reduce the combined array elements and object members in the arguments, or restart REA with a larger REA_MCP_MAX_INPUT_ELEMENTS allowance for this workload.",
        limit: mcpInputElementLimit(this.maximumInputElements),
      },
    );
    return this.delivery.toErrorToolResult(error, targetContent);
  }

  private async recoverProtocolError(
    message: JSONRPCMessage,
    tool: string | undefined,
    request: McpToolRequest | undefined,
  ): Promise<JSONRPCMessage> {
    const recovered = await this.recoverError(message, tool, request);
    if (!isJSONRPCErrorResponse(recovered) || tool === undefined)
      return recovered;
    const detail = mcpToolLookupRefusal(
      tool,
      recovered.error,
      this.toolLookup,
      this.maximumInputElements,
    );
    return detail === undefined
      ? recovered
      : { ...recovered, error: { ...recovered.error, message: detail } };
  }
}

const discoveryRequestSchema = (method: string) => {
  switch (method) {
    case "prompts/get":
      return specTypeSchemas.GetPromptRequest;
    case "prompts/list":
      return specTypeSchemas.ListPromptsRequest;
    case "completion/complete":
      return specTypeSchemas.CompleteRequest;
    case "tools/list":
      return specTypeSchemas.ListToolsRequest;
    default:
      return undefined;
  }
};
