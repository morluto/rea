import type { Client } from "@modelcontextprotocol/client";
import type { CallToolResult } from "@modelcontextprotocol/server";
import { expect } from "vitest";
import { parseEvidence } from "../../../src/domain/evidence.js";
import { parseMcpToolError } from "../../fixtures/mcpToolError.js";

export const text = (result: CallToolResult): string => {
  const content = result.content.find((item) => item.type === "text");
  if (content?.type !== "text") throw new Error("missing text result");
  return content.text;
};

export const structured = (result: CallToolResult): Record<string, unknown> => {
  if (result.isError === true) return parseMcpToolError(result);
  if (
    typeof result.structuredContent !== "object" ||
    result.structuredContent === null
  )
    throw new Error("missing structured result");
  return Object.fromEntries(Object.entries(result.structuredContent));
};

export const callOk = async (
  client:
    | Pick<Client, "callTool">
    | ((
        name: string,
        args: Record<string, unknown>,
      ) => Promise<CallToolResult>),
  name: string,
  args: Record<string, unknown> = {},
): Promise<CallToolResult> => {
  const result =
    typeof client === "function"
      ? await client(name, args)
      : ((await client.callTool({ name, arguments: args })) as CallToolResult);
  if (result.isError === true)
    throw new Error(
      `Setup step ${name} failed: ${JSON.stringify(result.content)}`,
    );
  return result;
};

export const textBytes = (content: unknown): number => {
  const [first] = Array.isArray(content) ? content : [];
  if (first?.type !== "text") throw new Error("Missing MCP text result");
  return Buffer.byteLength(String(first.text));
};

export const structuredEvidence = (reply: CallToolResult) => {
  expect(reply.isError, JSON.stringify(reply)).not.toBe(true);
  return parseEvidence(reply.structuredContent);
};

export const evidenceResult = <Value>(
  reply: CallToolResult,
  schema: { parse(value: unknown): Value },
): Value => schema.parse(structuredEvidence(reply).normalized_result);
