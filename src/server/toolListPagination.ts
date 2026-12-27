import {
  isJSONRPCResultResponse,
  type JSONRPCMessage,
  type JSONRPCResultResponse,
} from "@modelcontextprotocol/server";

import { projectAnalysisError } from "../domain/analysisErrorProjection.js";
import { digestCanonicalValue } from "../domain/canonicalDigest.js";
import { jsonByteLength } from "../domain/jsonSerialization.js";
import { jsonValueByteLengthSteps } from "../domain/jsonValueByteLength.js";
import { toolsListPageBudgetConstraint } from "../domain/parseFailureAnalysisError.js";
import { isRecord } from "../kernel/isRecord.js";
import {
  DEFAULT_MCP_TOOLS_LIST_PAGE_BUDGET,
  type McpToolsListPageBudget,
  mcpToolsListPageBudgetRecovery,
} from "../config/mcpToolsListPageBudget.js";
import { dispatchQueuedInterrupts } from "../process/queuedInterrupts.js";

const PAGE_SIZING_CHECKPOINT_BYTES = 64 * 1_024;

type ToolListCursor = {
  readonly v: 1;
  readonly offset: number;
  readonly digest: string;
};

const encodeToolListCursor = (cursor: ToolListCursor): string =>
  Buffer.from(JSON.stringify(cursor), "utf8").toString("base64url");

const decodeToolListCursor = (raw: string): ToolListCursor | undefined => {
  try {
    const parsed: unknown = JSON.parse(
      Buffer.from(raw, "base64url").toString("utf8"),
    );
    if (typeof parsed !== "object" || parsed === null) return undefined;
    const { v, offset, digest } = parsed as Record<string, unknown>;
    if (
      v !== 1 ||
      typeof offset !== "number" ||
      !Number.isInteger(offset) ||
      offset < 0 ||
      typeof digest !== "string" ||
      digest.length === 0
    )
      return undefined;
    return { v: 1, offset, digest };
  } catch {
    return undefined;
  }
};

const toolsListCursorError = (
  message: JSONRPCResultResponse,
  text: string,
): JSONRPCMessage =>
  ({
    jsonrpc: "2.0",
    id: message.id,
    error: { code: -32602, message: text },
  }) as JSONRPCMessage;

const advertisedToolName = (tool: unknown): string =>
  isRecord(tool) && typeof tool.name === "string" ? tool.name : "unknown";

const toolsListPageBudgetError = (
  message: JSONRPCResultResponse,
  budget: McpToolsListPageBudget,
  toolName: string,
): JSONRPCMessage => {
  const error = toolsListPageBudgetConstraint(budget, toolName, {
    remediationAction: mcpToolsListPageBudgetRecovery(budget),
    retryable: false,
    limit: {
      control_kind: "environment",
      environment: budget.setting,
      effective_value: budget.bytes,
      unit: "bytes",
      minimum: budget.floorBytes,
      maximum: budget.maximumBytes,
      default_value: budget.defaultBytes,
      applies_at: "next_startup",
    },
  });
  return {
    jsonrpc: "2.0",
    id: message.id,
    error: {
      code: -32000,
      message: error.message,
      data: projectAnalysisError(error),
    },
  } as JSONRPCMessage;
};

const pageToolsListMessage = (
  message: JSONRPCResultResponse,
  tools: readonly unknown[],
  nextCursor: string | undefined,
): JSONRPCMessage =>
  ({
    ...message,
    result: {
      ...(message.result as Record<string, unknown>),
      tools,
      ...(nextCursor === undefined ? {} : { nextCursor }),
    },
  }) as JSONRPCMessage;

const toolsListDigest = async (
  tools: readonly unknown[],
  signal: AbortSignal | undefined,
): Promise<string | undefined> => {
  const digest = digestCanonicalValue(tools, "tools/list");
  if (signal === undefined) return digest;
  await dispatchQueuedInterrupts();
  return signal.aborted ? undefined : digest;
};

const measureToolBytes = async (
  tool: unknown,
  maximum: number,
  signal: AbortSignal,
): Promise<number | undefined> => {
  const steps = jsonValueByteLengthSteps(tool, maximum);
  try {
    let step = steps.next();
    while (!step.done) {
      await dispatchQueuedInterrupts();
      if (signal.aborted) return undefined;
      step = steps.next();
    }
    return step.value;
  } finally {
    steps.return(0);
  }
};

const pageFromOffset = async (
  message: JSONRPCResultResponse,
  tools: readonly unknown[],
  {
    offset,
    digest,
    signal,
  }: {
    readonly offset: number;
    readonly digest: string | undefined;
    readonly signal: AbortSignal | undefined;
  },
  budget: McpToolsListPageBudget,
): Promise<JSONRPCMessage | undefined> => {
  const available =
    budget.bytes - jsonByteLength(pageToolsListMessage(message, [], undefined));
  const pageEndBytes: number[] = [];
  let bytes = 0;
  let nextCheckpoint = PAGE_SIZING_CHECKPOINT_BYTES;
  for (let index = offset; index < tools.length; index++) {
    const separator = Number(index > offset);
    const remaining = available - bytes - separator;
    if (remaining < 0) break;
    const tool = tools[index] ?? null;
    const size =
      signal === undefined
        ? jsonByteLength(tool, remaining)
        : await measureToolBytes(tool, remaining, signal);
    if (size === undefined) return undefined;
    if (size > remaining) break;
    bytes += size + separator;
    pageEndBytes.push(bytes);
    if (signal !== undefined && bytes >= nextCheckpoint) {
      await dispatchQueuedInterrupts();
      if (signal.aborted) return undefined;
      nextCheckpoint = bytes + PAGE_SIZING_CHECKPOINT_BYTES;
    }
  }
  if (signal !== undefined) {
    await dispatchQueuedInterrupts();
    if (signal.aborted) return undefined;
  }
  if (offset + pageEndBytes.length === tools.length && available >= 0)
    return offset === 0
      ? message
      : pageToolsListMessage(message, tools.slice(offset), undefined);
  while (pageEndBytes.length > 0) {
    digest ??= await toolsListDigest(tools, signal);
    if (digest === undefined) return undefined;
    const end = offset + pageEndBytes.length;
    const fittedBytes = pageEndBytes.pop()!;
    const nextCursor = encodeToolListCursor({ v: 1, offset: end, digest });
    const cursorBytes = jsonByteLength({ nextCursor }) - 1;
    if (fittedBytes + cursorBytes <= available)
      return pageToolsListMessage(
        message,
        tools.slice(offset, end),
        nextCursor,
      );
  }
  return toolsListPageBudgetError(
    message,
    budget,
    advertisedToolName(tools[offset]),
  );
};

export const paginateToolsList = async (
  message: JSONRPCMessage,
  cursor: string | undefined,
  budget: McpToolsListPageBudget = DEFAULT_MCP_TOOLS_LIST_PAGE_BUDGET,
  signal?: AbortSignal,
): Promise<JSONRPCMessage | undefined> => {
  if (signal?.aborted) return undefined;
  if (
    !isJSONRPCResultResponse(message) ||
    !isRecord(message.result) ||
    !Array.isArray(message.result.tools)
  )
    return message;
  const tools = message.result.tools as readonly unknown[];
  let parsed: ToolListCursor | undefined;
  if (cursor !== undefined) {
    parsed = decodeToolListCursor(cursor);
    if (parsed === undefined)
      return toolsListCursorError(
        message,
        "Invalid tools/list cursor. Restart tools/list without a cursor.",
      );
    const digest = await toolsListDigest(tools, signal);
    if (digest === undefined) return undefined;
    if (parsed.digest !== digest)
      return toolsListCursorError(
        message,
        "The tool catalog changed while listing tools. Restart tools/list without a cursor.",
      );
    if (parsed.offset >= tools.length)
      return toolsListCursorError(
        message,
        "The tools/list cursor is past the end of the catalog. Restart tools/list without a cursor.",
      );
  }
  return pageFromOffset(
    message,
    tools,
    { offset: parsed?.offset ?? 0, digest: parsed?.digest, signal },
    budget,
  );
};
