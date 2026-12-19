import { expect } from "vitest";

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

export const structuredOnlyProjection = (
  result: ReceivedToolResult,
): unknown => {
  if (result.structuredContent !== undefined) return result.structuredContent;
  const [text] = textBlocks(result);
  if (text === undefined) throw new Error("Tool result carries no text");
  return JSON.parse(text);
};

export const textOnlyProjection = (result: ReceivedToolResult): unknown => {
  const blocks = textBlocks(result);
  expect(blocks).toHaveLength(1);
  return JSON.parse(blocks[0]!);
};

export const clientProjections = (result: ReceivedToolResult): unknown => {
  const structured = structuredOnlyProjection(result);
  expect(textOnlyProjection(result)).toEqual(structured);
  return structured;
};

export const budgetedSummaryOf = (result: ReceivedToolResult): unknown => {
  const { summary, delivery } = clientProjections(result) as {
    readonly summary?: unknown;
    readonly delivery?: unknown;
  };
  expect(delivery).toMatchObject({ kind: "agent-budget-summary" });
  return summary;
};

export const receivedEvidence = (result: ReceivedToolResult): unknown => {
  const projected = clientProjections(result);
  return typeof projected === "object" &&
    projected !== null &&
    "delivery" in projected
    ? budgetedSummaryOf(result)
    : projected;
};
