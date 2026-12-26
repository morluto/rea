import { AsyncLocalStorage } from "node:async_hooks";
import {
  ProtocolErrorCode,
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
import { excerptEnd } from "../domain/excerpt.js";
import { failureEvidence } from "../domain/agentBudgetFailure.js";
import { ownedJsonObjectSchema, type JsonValue } from "../domain/jsonValue.js";
import {
  mcpResponseOverflowProjection,
  type ToolResultDelivery,
} from "./ToolResultDelivery.js";
import { toolReturnsTargetContent } from "../contracts/toolEffects.js";
import {
  carriesTargetContentMarker,
  encodeToolResultCooperatively,
  measureMcpResultWithinBudgetCooperatively,
  mcpResultStringAllowance,
  TARGET_CONTENT_RESULT_META,
} from "./toolResultEncoding.js";
import { mcpResponseBudgetLimit } from "../config/mcpResponseBudget.js";
import {
  mcpInputElementRefusal,
  type McpEvidenceInputLookup,
} from "./mcpInputRefusal.js";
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

interface TransportConstraint {
  readonly operation: string;
  readonly reason: string;
  readonly options: ExclusiveLimitOrRemediation & ResourceConstraintRecovery;
  readonly limits: Readonly<Record<string, JsonValue>>;
}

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

const diagnosticPreview = (text: string, maximum: number) => {
  const prefix = text.slice(0, excerptEnd(text, maximum));
  return {
    diagnostic_preview: prefix,
    diagnostic_truncated: prefix.length < text.length,
  };
};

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
    private readonly toolsListPageBudget: McpToolsListPageBudget,
    private readonly toolLookup: McpToolLookup & McpEvidenceInputLookup,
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
    const refusal =
      message.method === "tools/call"
        ? mcpToolLookupRefusal(
            message,
            this.toolLookup,
            this.maximumInputElements,
          )
        : discoveryRequestRefusal(message);
    if (refusal !== undefined) {
      void this.send({
        jsonrpc: "2.0",
        id: message.id,
        error: { code: ProtocolErrorCode.InvalidParams, message: refusal },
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
        message.params["arguments"],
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
    const signal = request?.cancellation.signal;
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
        if (isAborted(signal)) return;
        const recovered = await this.recoverError(reply, tool, request).catch(
          (cause: unknown) => {
            if (isAborted(signal) && cause === signal.reason) return undefined;
            throw cause;
          },
        );
        if (
          recovered === undefined ||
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
    toolList: InFlightMcpRequest["toolList"],
  ): Promise<void> {
    const signal = request?.cancellation.signal;
    if (isAborted(signal)) return;
    const paged =
      toolList !== undefined &&
      isJSONRPCResultResponse(message) &&
      message.id !== undefined
        ? await paginateToolsList(
            message,
            toolList.cursor,
            this.toolsListPageBudget,
            toolList.cancellation.signal,
          )
        : message;
    if (paged === undefined || isAborted(toolList?.cancellation.signal)) return;
    if (!isJSONRPCResultResponse(paged) || !isCallToolResult(paged.result)) {
      await this.transport.send(paged, options);
      return;
    }
    if (paged.result.isError !== true) {
      const known = request?.knownMetadata;
      const result =
        known?.retainedId === undefined
          ? paged.result
          : await this.delivery.presentKnownMetadata(
              paged.result,
              known.retainedId,
              known.digest,
              signal,
            );
      if (result === undefined || isAborted(signal)) return;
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
  ): Promise<JSONRPCMessage | undefined> {
    if (
      !isJSONRPCResultResponse(message) ||
      !isCallToolResult(message.result) ||
      message.result.isError !== true
    )
      return message;
    const budget = this.delivery.resultBudgetBytes;
    const signal = request?.cancellation.signal;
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
    const measureUnencoded = (wire: CallToolResult, value?: JsonValue) =>
      value === undefined
        ? measureMcpResultWithinBudgetCooperatively(wire, budget, signal)
        : encodeToolResultCooperatively(value, budget, {
            representations: "error-text",
            targetContent,
            signal,
          });
    let encoded =
      preencodedOverflow?.encoding ??
      (await measureUnencoded(sdkResultWithMarker, structured));
    if (encoded === undefined || isAborted(signal)) return undefined;
    const refusal =
      encoded.ok &&
      tool !== undefined &&
      request?.exceededInputLimit(this.maximumInputElements) === true
        ? mcpInputElementRefusal(
            tool,
            this.maximumInputElements,
            this.toolLookup,
          )
        : undefined;
    if (refusal !== undefined) {
      const normalized = replaceToolResultPayload(
        message.result,
        await this.transportConstraintResult(refusal, targetContent),
      );
      const { structuredContent, ...wireResult } = normalized;
      if (isAborted(signal)) return undefined;
      encoded = await measureUnencoded(
        wireResult,
        normalized.content.length === 0
          ? ownedJsonObjectSchema.parse(structuredContent)
          : undefined,
      );
      if (encoded === undefined || isAborted(signal)) return undefined;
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
      diagnostic === undefined ? undefined : diagnosticPreview(diagnostic, 256);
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
      {
        operation,
        reason: projected.reason,
        options:
          encoded.constraint === "string-length"
            ? mcpResultStringAllowance(nextStep)
            : {
                remediationAction: projected.remediationAction,
                limit: mcpResponseBudgetLimit(
                  this.delivery.maximumResponseBytes,
                ),
              },
        limits: {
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
      },
      targetContent,
    );
    return {
      ...message,
      result: replaceToolResultPayload(message.result, replacement),
    };
  }

  private async transportConstraintResult(
    { operation, reason, options, limits }: TransportConstraint,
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
      const shortened = diagnosticPreview(preview, length);
      const candidate = await deliver({ ...limits, ...shortened });
      if (isAborted(signal)) return candidate;
      if (candidate.content.length > 0) {
        fitted = candidate;
        fittedLength = shortened.diagnostic_preview.length;
        low = length + 1;
      } else high = shortened.diagnostic_preview.length - 1;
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

const discoveryRequestRefusal = (
  request: JSONRPCRequest,
): string | undefined => {
  const schema = discoveryRequestSchema(request.method);
  const result = schema?.["~standard"].validate(request);
  return result?.issues === undefined
    ? undefined
    : `Invalid ${request.method} request: ${JSON.stringify(result.issues)}`;
};
