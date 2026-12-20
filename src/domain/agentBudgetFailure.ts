import {
  FAILURE_DELIVERY,
  OMITTED_FAILURE_DETAILS,
  TRUNCATED_FAILURE_FIELDS,
  type AgentBudgetDelivery,
} from "./agentResultBudget.js";
import type { AnalysisErrorProjection } from "./analysisErrorProjection.js";
import { analysisErrorProjectionSchema } from "./analysisErrorProjectionSchema.js";
import { createEvidence, type Evidence } from "./evidence.js";
import { excerptEnd } from "./excerpt.js";
import type { JsonValue } from "./jsonValue.js";
import { jsonValueByteLength } from "./jsonValueByteLength.js";
import { unknownTarget } from "./targetIdentity.js";

const FAILURE_EVIDENCE = {
  mcp: {
    operation: "mcp_tool_error",
    provider: { id: "rea-mcp", name: "REA MCP delivery", version: "1" },
  },
  cli: {
    operation: "cli_command_error",
    provider: { id: "rea-cli", name: "REA CLI delivery", version: "1" },
  },
} as const;

export const failureEvidence = (
  adapter: keyof typeof FAILURE_EVIDENCE,
  tool: string,
  result: JsonValue,
  rawResult?: JsonValue,
): Evidence => {
  const { operation, provider } = FAILURE_EVIDENCE[adapter];
  return createEvidence(unknownTarget("unsupported-subject"), provider, {
    operation,
    parameters: { tool_name: tool },
    result,
    ...(rawResult === undefined ? {} : { rawResult }),
  });
};

const ELLIPSIS = "…";
const ELLIPSIS_BYTES = jsonValueByteLength(ELLIPSIS);

const shortened = (text: string, bytes: number): string => {
  if (jsonValueByteLength(text, bytes) <= bytes) return text;
  let low = 0;
  let high = Math.min(text.length - 1, bytes);
  while (low < high) {
    const length = Math.ceil((low + high) / 2);
    const prefix = text.slice(0, excerptEnd(text, length));
    if (jsonValueByteLength(prefix + ELLIPSIS, bytes) <= bytes) low = length;
    else high = length - 1;
  }
  return text.slice(0, excerptEnd(text, low)) + ELLIPSIS;
};

export const boundedFailureSummary = (
  failure: AnalysisErrorProjection,
  limitBytes: number,
  delivery: AgentBudgetDelivery,
): AnalysisErrorProjection => {
  const { details = {}, ...core } = failure;
  const keys = Object.keys(details);
  const build = (
    head: typeof core,
    kept: ReadonlySet<string>,
    truncated: readonly string[],
  ): AnalysisErrorProjection =>
    ({
      ...head,
      details: {
        ...Object.fromEntries(
          keys
            .filter((key) => kept.has(key))
            .map((key) => [key, details[key] as JsonValue]),
        ),
        [OMITTED_FAILURE_DETAILS]: keys.filter((key) => !kept.has(key)),
        ...(truncated.length === 0
          ? {}
          : { [TRUNCATED_FAILURE_FIELDS]: truncated }),
        [FAILURE_DELIVERY]: delivery as unknown as JsonValue,
      },
    }) as unknown as AnalysisErrorProjection;
  const size = (value: AnalysisErrorProjection) =>
    jsonValueByteLength(value as JsonValue, limitBytes + 1);

  let head = core;
  let truncated: string[] = [];
  const kept = new Set<string>();
  const bare = build(head, kept, truncated);
  if (size(bare) > limitBytes) {
    const originalMessage = core.message;
    const originalAction = core.remediation.action;
    const messageBytes = jsonValueByteLength(originalMessage);
    const actionBytes = jsonValueByteLength(originalAction);
    const withText = (message: string, action: string) => ({
      ...core,
      message,
      remediation: { ...core.remediation, action },
    });
    const blank = withText("", "");
    const emptyTextBytes = 2 * jsonValueByteLength("");
    const allowance = (fields: readonly string[]) =>
      limitBytes -
      jsonValueByteLength(build(blank, kept, fields) as JsonValue) +
      emptyTextBytes;
    const messageField = "message";
    const actionField = "remediation.action";
    const messageOnly = [messageField];
    const actionOnly = [actionField];
    const both = [messageField, actionField];
    const fairShare = Math.max(ELLIPSIS_BYTES, Math.floor(allowance(both) / 2));
    const preferred =
      actionBytes <= fairShare
        ? messageOnly
        : messageBytes <= fairShare
          ? actionOnly
          : both;
    let bestBytes = jsonValueByteLength(bare as JsonValue);
    for (const fields of new Set([preferred, both, messageOnly, actionOnly])) {
      const available = allowance(fields);
      const messageAllowance =
        fields === both ? Math.floor(available / 2) : available - actionBytes;
      const actionAllowance =
        fields === both
          ? available - messageAllowance
          : available - messageBytes;
      const message = fields.includes(messageField)
        ? shortened(originalMessage, Math.max(ELLIPSIS_BYTES, messageAllowance))
        : originalMessage;
      const action = fields.includes(actionField)
        ? shortened(originalAction, Math.max(ELLIPSIS_BYTES, actionAllowance))
        : originalAction;
      const changed = fields.filter((field) =>
        field === messageField
          ? message !== originalMessage
          : action !== originalAction,
      );
      const candidate = withText(message, action);
      const bytes = jsonValueByteLength(
        build(candidate, kept, changed) as JsonValue,
        bestBytes,
      );
      if (bytes >= bestBytes) continue;
      head = candidate;
      truncated = changed;
      bestBytes = bytes;
      if (bytes <= limitBytes) break;
    }
  }
  const candidates = keys
    .map((key) => ({
      key,
      bytes: jsonValueByteLength(details[key] as JsonValue, limitBytes + 1),
    }))
    .filter(({ bytes }) => bytes <= limitBytes)
    .sort((left, right) => left.bytes - right.bytes);
  for (const { key } of candidates) {
    kept.add(key);
    if (size(build(head, kept, truncated)) > limitBytes) kept.delete(key);
  }
  const conforms = () =>
    analysisErrorProjectionSchema.safeParse(build(head, kept, truncated))
      .success;
  const restored: string[] = [];
  const omitted = keys
    .filter((key) => !kept.has(key))
    .map((key) => ({
      key,
      bytes: jsonValueByteLength(details[key] as JsonValue),
    }))
    .sort((left, right) => left.bytes - right.bytes);
  for (const { key } of omitted) {
    if (conforms()) break;
    kept.add(key);
    restored.push(key);
  }
  for (const key of restored.reverse()) {
    kept.delete(key);
    if (!conforms()) kept.add(key);
  }
  return build(head, kept, truncated);
};
