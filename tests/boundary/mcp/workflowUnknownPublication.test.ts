import { join } from "node:path";
import { writeFile } from "node:fs/promises";

import { expect, it, vi } from "vitest";

import { BinarySession } from "../../../src/application/binary/BinarySession.js";
import { InvestigationRecords } from "../../../src/application/investigation/InvestigationRecords.js";
import {
  AnalysisCapabilityUnavailableError,
  AnalysisResourceConstraintError,
} from "../../../src/domain/analysisErrorCore.js";
import { err } from "../../../src/domain/result.js";
import { observed } from "../../fixtures/analysisExecution.js";
import { createApplicationMcpHarness } from "../../fixtures/applicationMcpHarness.js";
import { createTestProviderRouter } from "../../fixtures/binarySession.js";
import { parseMcpToolError } from "../../fixtures/mcpToolError.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { observeOutcome } from "../../support/lifecycleHarness.js";
import { observeToolCall } from "../../support/mcpToolCallObserver.js";
import { parseEvidence } from "../../../src/domain/evidence.js";
import { ToolResultDelivery } from "../../../src/server/ToolResultDelivery.js";

const connectTraceFixture = async (profile = "compact") => {
  const directory = await createTestTempDirectory("rea-unknown-publication-");
  const target = join(directory, "fixture.com");
  await writeFile(target, Buffer.from([0xb8, 0x00, 0x4c, 0xcd, 0x21]));
  const session = new BinarySession(
    createTestProviderRouter(() => ({
      execute: async (name) => {
        switch (name) {
          case "health":
            return observed(null);
          case "search_strings":
            return observed([]);
          case "search_procedures":
            return observed([{ address: "0x10", value: "goal" }]);
          case "xrefs":
            return observed(["0x20", "0x30", "0x40"]);
          case "resolve_containing_procedure":
            return err(
              new AnalysisCapabilityUnavailableError(
                "fixture",
                name,
                "not supported",
              ),
            );
          default:
            throw new Error(`Unexpected operation ${name}`);
        }
      },
      close: async () => ({ ok: true, value: null }),
    })),
    new InvestigationRecords(),
  );
  const harness = await createApplicationMcpHarness({
    session,
    serverOptions: {
      environment: {
        ...process.env,
        REA_MCP_INPUT_SCHEMA_PROFILE: profile,
        REA_MCP_OUTPUT_SCHEMA_PROFILE: profile,
      },
    },
  });
  const opened = await harness.client.callTool({
    name: "open_binary",
    arguments: { path: target, format: "dos-com" },
  });
  expect(opened.isError, JSON.stringify(opened)).not.toBe(true);
  return harness;
};

it.each(["compact"] as const)(
  "reports the committed Unknown prefix and retained trace through MCP (%s)",
  async (profile) => {
    const { client, session } = await connectTraceFixture(profile);
    const original = session.recordUnknown.bind(session);
    let attempts = 0;
    vi.spyOn(session, "recordUnknown").mockImplementation((input) => {
      attempts += 1;
      return attempts === 2
        ? err(
            new AnalysisResourceConstraintError(
              "record_unknown",
              "capacity",
              "fixture limit",
              null,
            ),
          )
        : original(input);
    });
    const progress: string[] = [];
    const reply = await client.callTool(
      { name: "trace_feature", arguments: { query: "goal" } },
      {
        onprogress: (update) => {
          if (update.message) progress.push(update.message);
        },
      },
    );
    const projected = parseMcpToolError(reply).error;
    expect(projected.code).toBe("resource_constraint");
    expect(projected.details?.workflow_unknown_publication).toMatchObject({
      evidence_retention: "retained",
      total_questions: 3,
      created_questions: 1,
      existing_questions: 0,
      next_question_index: 1,
    });
    expect(projected.remediation.action).toContain("get_evidence_bundle");
    expect(progress.at(-1)).toContain("failed");
    const retained = session.exportEvidenceBundle();
    const trace = retained.records.find(
      (record) => record.operation === "trace_feature",
    );
    expect(trace).toBeDefined();
    expect(projected.details?.workflow_unknown_publication).toMatchObject({
      evidence_id: trace?.evidence_id,
    });
    expect(trace?.normalized_result).toMatchObject({
      references: expect.arrayContaining([
        expect.objectContaining({ source_address: "0x20" }),
        expect.objectContaining({ source_address: "0x30" }),
        expect.objectContaining({ source_address: "0x40" }),
      ]),
    });
    expect(session.listUnknowns()).toHaveLength(1);
  },
);

it("stops publishing workflow Unknowns after SDK cancellation and retries the same trace", async () => {
  const { client, session } = await connectTraceFixture();
  const original = session.recordUnknown.bind(session);
  const controller = new AbortController();
  const reason = new Error("stop after the first workflow question");
  let cancellation: NodeJS.Immediate | undefined;
  const record = vi
    .spyOn(session, "recordUnknown")
    .mockImplementation((input) => {
      const result = original(input);
      if (result.ok && cancellation === undefined)
        cancellation = setImmediate(() => controller.abort(reason));
      return result;
    });
  const delivery = vi.spyOn(
    ToolResultDelivery.prototype,
    "toPartialErrorToolResult",
  );
  const request = { name: "trace_feature", arguments: { query: "goal" } };
  const observedCall = observeToolCall(request.name, { kind: "none" });
  const serverSettlement = new Promise<never>(() => undefined);
  try {
    const outcome = await observeOutcome(
      client.callTool(request, { signal: controller.signal }),
    );
    await observedCall.settled(
      serverSettlement,
      "cancelled workflow publication",
    );
    expect(record).toHaveBeenCalledTimes(1);
    expect(session.listUnknowns()).toMatchObject([
      { question: record.mock.calls[0]?.[0].question },
    ]);
    expect(outcome.ok).toBe(false);
    await observedCall.cancelled(
      serverSettlement,
      "SDK workflow publication cancellation",
    );
    expect(observedCall.replies).toEqual([]);
    expect(delivery.mock.calls[0]?.[0]).toMatchObject({
      _tag: "AnalysisCancelledError",
      operation: request.name,
      workflowUnknownPublication: {
        evidence_retention: "retained",
        total_questions: 3,
        created_questions: 1,
        existing_questions: 0,
        next_question_index: 1,
      },
    });
  } finally {
    if (cancellation !== undefined) clearImmediate(cancellation);
    controller.abort();
    observedCall.restore();
    delivery.mockRestore();
    record.mockRestore();
  }

  await expect(client.ping()).resolves.toEqual({});
  const traces = session
    .exportEvidenceBundle()
    .records.filter((evidence) => evidence.operation === request.name);
  expect(traces).toHaveLength(1);
  const [trace] = traces;
  if (trace === undefined) throw new Error("Expected retained trace Evidence");
  const retained = await client.callTool({
    name: "get_evidence_bundle",
    arguments: {
      detail: "records",
      filters: { evidence_id: trace.evidence_id },
    },
  });
  expect(retained.isError).not.toBe(true);
  expect(retained.structuredContent).toMatchObject({
    result: { records: [trace] },
  });

  const retry = await client.callTool(request);
  expect(retry.isError).not.toBe(true);
  expect(parseEvidence(retry.structuredContent).evidence_id).toBe(
    trace.evidence_id,
  );
  expect(session.listUnknowns()).toHaveLength(3);
});
