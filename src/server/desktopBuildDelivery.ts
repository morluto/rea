import type { CallToolResult } from "@modelcontextprotocol/server";

import type { DesktopBuildComputers } from "../application/desktop/DesktopBuildComputers.js";
import type { ProgressReporter } from "../ports/ProgressReporter.js";
import type { JsonValue } from "../domain/jsonValue.js";

export type DesktopBuildToolComputers = Pick<
  DesktopBuildComputers,
  "start" | "act" | "close" | "steps" | "measure" | "redaction" | "progressMs"
>;

export const withHeartbeat = async <Value>(
  progress: ProgressReporter,
  phase: string,
  intervalMs: number,
  run: (progress: ProgressReporter) => Promise<Value>,
): Promise<Value> => {
  const startedAt = Date.now();
  const timer = setInterval(() => {
    void progress
      .report({
        phase,
        completed: 0,
        total: null,
        message: `working (${String(Math.round((Date.now() - startedAt) / 1000))} s)`,
      })
      .catch(() => undefined);
  }, intervalMs);
  try {
    return await run(progress);
  } finally {
    clearInterval(timer);
  }
};

export const redactedResult = (
  result: CallToolResult,
  redact: DesktopBuildComputers["redaction"],
): CallToolResult => ({
  ...result,
  content: result.content.map((block) =>
    block.type === "text"
      ? { ...block, text: redact.redact(block.text) }
      : block,
  ),
  ...(result.structuredContent === undefined
    ? {}
    : {
        structuredContent: redact.redactJson(
          result.structuredContent as JsonValue,
        ) as Record<string, unknown>,
      }),
});
