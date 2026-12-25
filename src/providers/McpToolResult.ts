import { z } from "zod";
import { ownedJsonValueSchema, type JsonValue } from "../domain/jsonValue.js";
import { err, ok, type Result } from "../domain/result.js";
import { safeParseJson } from "../domain/safeJson.js";

const structuredContentSchema = z.custom<Record<string, unknown>>((value) => {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
});

export const mcpToolResultSchema = z.object({
  isError: z.boolean().optional(),
  structuredContent: structuredContentSchema.optional(),
  content: z.array(
    z.object({ type: z.string(), text: z.string().optional() }).passthrough(),
  ),
});

export const mcpTextBlocks = (
  content: z.infer<typeof mcpToolResultSchema>["content"],
): string[] =>
  content.flatMap((block) =>
    block.type === "text" && block.text !== undefined ? [block.text] : [],
  );

export interface McpMalformedJsonText {
  readonly reason: "malformed_json";
  readonly cause: unknown;
}

export const decodeMcpJsonText = (
  text: string,
): Result<JsonValue, McpMalformedJsonText> => {
  const parsed = safeParseJson(text);
  if (!parsed.ok) return err({ reason: "malformed_json", cause: parsed.cause });
  return ok(ownedJsonValueSchema.parse(parsed.value));
};
