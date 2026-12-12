import { expect } from "vitest";

/** A tool result as an MCP client receives it. */
interface ReceivedToolResult {
  readonly content?: unknown;
  readonly structuredContent?: unknown;
}

const textBlocks = (result: ReceivedToolResult): string[] =>
  (Array.isArray(result.content) ? result.content : []).flatMap(
    (block: { readonly type?: unknown; readonly text?: unknown }) =>
      block.type === "text" && typeof block.text === "string"
        ? [block.text]
        : [],
  );

/**
 * What a client that forwards only `structuredContent` gives the model, as
 * Codex and VS Code do when it is present: that value, with every text block
 * dropped. `_meta` reaches no model.
 */
export const structuredOnlyProjection = (
  result: ReceivedToolResult,
): unknown => {
  if (result.structuredContent !== undefined) return result.structuredContent;
  const [text] = textBlocks(result);
  if (text === undefined) throw new Error("Tool result carries no text");
  return JSON.parse(text);
};

/**
 * What a client that forwards only `content` gives the model, as Gemini CLI
 * and the LangChain MCP adapter do: the text blocks, never
 * `structuredContent` or `_meta`. REA sends one text block, the
 * serialization of its structured result.
 */
export const textOnlyProjection = (result: ReceivedToolResult): unknown => {
  const blocks = textBlocks(result);
  expect(blocks).toHaveLength(1);
  return JSON.parse(blocks[0]!);
};

/**
 * Both projections, which must agree: a fact the agent needs reaches the
 * model whichever channel its client forwards.
 */
export const clientProjections = (result: ReceivedToolResult): unknown => {
  const structured = structuredOnlyProjection(result);
  expect(textOnlyProjection(result)).toEqual(structured);
  return structured;
};

/**
 * The summary record that replaced complete Evidence over the agent result
 * budget, read as the model receives it in either projection, after
 * checking that its delivery facts arrived with it.
 */
export const budgetedSummaryOf = (result: ReceivedToolResult): unknown => {
  const { summary, delivery } = clientProjections(result) as {
    readonly summary?: unknown;
    readonly delivery?: unknown;
  };
  expect(delivery).toMatchObject({ kind: "agent-budget-summary" });
  return summary;
};

/**
 * The Evidence record a successful result delivers as the model receives
 * it: complete or explicitly selected Evidence as is, or the summary that
 * replaced it over the agent result budget.
 */
export const receivedEvidence = (result: ReceivedToolResult): unknown => {
  const projected = clientProjections(result);
  return typeof projected === "object" &&
    projected !== null &&
    "delivery" in projected
    ? budgetedSummaryOf(result)
    : projected;
};
