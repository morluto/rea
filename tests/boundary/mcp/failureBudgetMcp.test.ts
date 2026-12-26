import { fc, it as fcIt } from "@fast-check/vitest";
import type { CallToolResult } from "@modelcontextprotocol/client";
import { expect, it } from "vitest";

import {
  AGENT_RESULT_BUDGET_SETTING,
  FAILURE_DELIVERY,
  OMITTED_FAILURE_DETAILS,
} from "../../../src/domain/agentResultBudget.js";
import { AnalysisResourceConstraintError } from "../../../src/domain/analysisErrorCore.js";
import { analysisErrorProjectionSchema } from "../../../src/domain/analysisErrorProjectionSchema.js";
import { MINIMUM_AGENT_RESULT_BUDGET_BYTES } from "../../../src/domain/analysisResourceLimits.js";
import { parseEvidence } from "../../../src/domain/evidence.js";
import { err } from "../../../src/domain/result.js";
import {
  structuredOnlyProjection,
  textOnlyProjection,
} from "../../fixtures/mcpClientProjection.js";
import { connectBudgetedLayout } from "./budgetedLayout.js";

const BUDGET = MINIMUM_AGENT_RESULT_BUDGET_BYTES;

interface FailureShape {
  readonly messageLength: number;
  readonly rows: number;
}

const failureOf = ({ messageLength, rows }: FailureShape) =>
  new AnalysisResourceConstraintError(
    "inspect_binary_layout",
    "capacity",
    `stopped ${"x".repeat(messageLength)}`,
    {
      rows: Array.from({ length: rows }, (_, index) => ({
        offset: index,
        name: `row-${String(index)}`,
      })),
      stopped_at: rows,
    },
  );

type Received = { readonly error: Record<string, unknown> };

const received = (result: CallToolResult): Received => {
  expect(result.isError).toBe(true);
  const structured = structuredOnlyProjection(result);
  expect(textOnlyProjection(result)).toEqual(structured);
  return structured as Received;
};

const connect = async () => {
  let shape: FailureShape = { messageLength: 0, rows: 0 };
  const { client, target } = await connectBudgetedLayout("failure-budget", () =>
    err(failureOf(shape)),
  );
  const updated = await client.callTool({
    name: "update_analysis_settings",
    arguments: {
      changes: [
        { setting: AGENT_RESULT_BUDGET_SETTING, action: "set", value: BUDGET },
      ],
    },
  });
  expect(updated.isError).not.toBe(true);
  return {
    client,
    target,
    fail: async (next: FailureShape, detail?: "complete") => {
      shape = next;
      return (await client.callTool({
        name: "inspect_binary_layout",
        arguments: detail === undefined ? target : { ...target, detail },
      })) as CallToolResult;
    },
  };
};

const pageRetained = async (
  client: Awaited<ReturnType<typeof connect>>["client"],
  next: {
    readonly operation: string;
    readonly arguments: { readonly source: unknown; readonly view: object };
  },
): Promise<string> => {
  const pages: string[] = [];
  let offset: number | null = 0;
  while (offset !== null) {
    const page = await client.callTool({
      name: next.operation,
      arguments: {
        ...next.arguments,
        view: { ...next.arguments.view, offset },
      },
    });
    expect(page.isError).not.toBe(true);
    const { text, coverage } = parseEvidence(page.structuredContent)
      .normalized_result as unknown as {
      readonly text: string;
      readonly coverage: { readonly next_offset: number | null };
    };
    if (coverage.next_offset !== null)
      expect(coverage.next_offset).toBeGreaterThan(offset);
    pages.push(text);
    offset = coverage.next_offset;
  }
  return pages.join("");
};

it("summarizes an over-budget failure within the budget and keeps every fact retrievable", async () => {
  const { client, fail } = await connect();
  const shape = { messageLength: 200, rows: 400 };
  const complete = received(await fail(shape, "complete"));
  expect(Buffer.byteLength(JSON.stringify(complete))).toBeGreaterThan(BUDGET);

  const reply = await fail(shape);
  const summary = received(reply);
  expect(Buffer.byteLength(JSON.stringify(summary))).toBeLessThanOrEqual(
    BUDGET,
  );
  expect(analysisErrorProjectionSchema.parse(summary.error)).toBeDefined();
  const { details: summaryDetails, ...summaryFacts } = summary.error as {
    readonly details: Record<string, unknown>;
  };
  const { details: completeDetails, ...completeFacts } = complete.error as {
    readonly details: Record<string, unknown>;
  };
  expect(summaryFacts).toEqual(completeFacts);
  expect(summaryDetails[OMITTED_FAILURE_DETAILS]).toEqual(["reported_limits"]);
  expect(Object.keys(completeDetails)).toContain("reported_limits");
  const delivery = summaryDetails[FAILURE_DELIVERY] as {
    readonly evidence_id: string;
    readonly complete_bytes: number;
    readonly retained: string;
    readonly next: {
      readonly operation: string;
      readonly arguments: { readonly source: unknown; readonly view: object };
    };
  };
  expect(delivery).toMatchObject({
    kind: "agent-budget-summary",
    budget_bytes: BUDGET,
    complete_bytes: Buffer.byteLength(JSON.stringify(complete)),
    retained: "session",
    next: {
      operation: "inspect_analysis_view",
      arguments: {
        source: {
          kind: "retained-evidence",
          evidence_id: delivery.evidence_id,
        },
      },
    },
  });
  const retained = JSON.parse(await pageRetained(client, delivery.next)) as {
    readonly operation: string;
    readonly normalized_result: unknown;
  };
  expect(retained.operation).toBe("mcp_tool_error");
  expect(retained.normalized_result).toEqual(complete);
  const link = (reply.content as { type: string; uri?: string }[]).find(
    (block) => block.type === "resource_link",
  );
  expect(link?.uri).toBe(`rea://evidence/${delivery.evidence_id}`);
});

let connection: ReturnType<typeof connect> | undefined;

fcIt.prop(
  [
    fc.record({
      messageLength: fc.integer({ min: 0, max: 3 * BUDGET }),
      rows: fc.integer({ min: 0, max: 600 }),
    }),
  ],
  { numRuns: 30 },
)(
  "every error reply fits the agent result budget or names its retained failure",
  async (shape) => {
    connection ??= connect();
    const { fail } = await connection;
    const complete = received(await fail(shape, "complete"));
    const reply = received(await fail(shape));
    const delivery = (reply.error.details as Record<string, unknown>)[
      FAILURE_DELIVERY
    ] as { readonly evidence_id: string } | undefined;
    expect(Buffer.byteLength(JSON.stringify(reply))).toBeLessThanOrEqual(
      BUDGET,
    );
    if (Buffer.byteLength(JSON.stringify(complete)) <= BUDGET) {
      expect(reply).toEqual(complete);
    } else {
      expect(delivery?.evidence_id).toMatch(/^ev_/u);
      expect(analysisErrorProjectionSchema.parse(reply.error)).toBeDefined();
    }
  },
);

it("delivers a failure under the budget unchanged and lets detail complete opt out", async () => {
  const { fail } = await connect();
  const small = { messageLength: 10, rows: 2 };
  expect(received(await fail(small))).toEqual(
    received(await fail(small, "complete")),
  );
  const large = { messageLength: 10, rows: 800 };
  const explicit = received(await fail(large, "complete"));
  expect(
    (explicit.error.details as Record<string, unknown>)[FAILURE_DELIVERY],
  ).toBeUndefined();
  expect(Buffer.byteLength(JSON.stringify(explicit))).toBeGreaterThan(BUDGET);
});

it.each(["inspect_binary_layout", "read_bytes"])(
  "summarizes an over-budget %s input refusal and pages the complete error",
  async (name) => {
    const { client, target } = await connect();
    const unknown = Object.fromEntries(
      Array.from({ length: 96 }, (_, index) => [
        `unknown_argument_${String(index).padStart(4, "0")}`,
        index,
      ]),
    );
    const reply = received(
      (await client.callTool({
        name,
        arguments: {
          ...(name === "read_bytes" ? { address: "0x0", length: 1 } : target),
          ...unknown,
        },
      })) as CallToolResult,
    );
    expect(reply.error).toMatchObject({ code: "invalid_request" });
    expect(Buffer.byteLength(JSON.stringify(reply))).toBeLessThanOrEqual(
      BUDGET,
    );
    const delivery = (reply.error.details as Record<string, unknown>)[
      FAILURE_DELIVERY
    ] as { readonly next: Parameters<typeof pageRetained>[1] };
    expect(delivery).toMatchObject({
      retained: "session",
      evidence_id: expect.any(String),
      next: { operation: "inspect_analysis_view" },
    });
    const stored = JSON.parse(await pageRetained(client, delivery.next)) as {
      readonly normalized_result: Received;
    };
    expect(stored.normalized_result.error).toMatchObject({
      code: "invalid_request",
      details: { operation: name },
    });
    const report = JSON.stringify(stored.normalized_result);
    expect(report).toContain("unknown_argument_0000");
    expect(report).toContain("unknown_argument_0095");
  },
);
