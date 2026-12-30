import type { CallToolResult } from "@modelcontextprotocol/server";
import { expect } from "vitest";
import { z } from "zod";

import { analysisErrorProjectionSchema } from "../../src/domain/analysisErrorProjectionSchema.js";

const mcpErrorSchema = z.strictObject({ error: analysisErrorProjectionSchema });

export function parseCancelledMcpDelivery(result: CallToolResult) {
  expect(result.isError).toBe(true);
  expect(result.content).toEqual([]);
  const { error } = mcpErrorSchema.parse(result.structuredContent);
  expect(error.code).toBe("cancelled");
  return error;
}

export function parseMcpToolError(result: CallToolResult) {
  expect(result.isError).toBe(true);
  const text = result.content.find((item) => item.type === "text");
  if (text?.type !== "text") throw new Error("Tool error omitted text content");
  return mcpErrorSchema.parse(JSON.parse(text.text));
}

export function expectAdapterErrorParity(
  mcpError: { readonly remediation: { readonly action: string } },
  cliJson: unknown,
  operation: string,
) {
  const { remediation: mcpRecovery, ...mcpFacts } = mcpError;
  const { remediation: cliRecovery, ...cliFacts } = z
    .object({ remediation: z.object({ action: z.string() }).loose() })
    .loose()
    .parse(cliJson);
  expect(mcpFacts).toEqual(cliFacts);
  expect(cliRecovery.action).not.toContain(operation);
  if (mcpRecovery.action.includes(operation))
    expect(cliRecovery.action).toContain(
      `rea ${operation.replaceAll("_", "-")}`,
    );
}

export const retainedEvidenceDetailsSchema = z.object({
  partial_observation: z.strictObject({
    kind: z.literal("retained-evidence"),
    evidence_id: z.string(),
  }),
});
