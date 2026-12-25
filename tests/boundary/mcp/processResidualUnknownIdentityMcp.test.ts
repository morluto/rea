import { fileURLToPath } from "node:url";

import type { Client } from "@modelcontextprotocol/client";
import { expect, vi } from "vitest";

import { parseEvidence } from "../../../src/domain/evidence.js";
import * as processCaptureParsing from "../../../src/domain/process/processCaptureParsing.js";
import * as processComparisonEvidence from "../../../src/domain/process/processComparisonEvidence.js";
import { silentLogger } from "../../../src/logger.js";
import { createApplicationMcpHarness } from "../../fixtures/applicationMcpHarness.js";
import { createTestBinarySession } from "../../fixtures/binarySession.js";
import { observeToolCall } from "../../support/mcpToolCallObserver.js";
import { itWithCaptureCapability } from "../process/processCaptureCapability.js";

const partialProcessFixture = fileURLToPath(
  new URL("../../fixtures/processFidelity.mjs", import.meta.url),
);

const capturePartialProcess = async (client: Client, settleMs: number) => {
  const response = await client.callTool({
    name: "capture_process_scenario",
    arguments: {
      executable: process.execPath,
      arguments: [partialProcessFixture, "partial"],
      settle_ms: settleMs,
    },
  });
  expect(response.isError, JSON.stringify(response.content)).not.toBe(true);
  return parseEvidence(response.structuredContent);
};

itWithCaptureCapability(
  "retains residuals from distinct process captures with the same missing scope",
  async () => {
    const harness = await createApplicationMcpHarness({
      session: createTestBinarySession(() => {
        throw new Error("Process capture must not launch an analysis provider");
      }),
      serverOptions: { logger: silentLogger },
    });
    const { client } = harness;
    try {
      const captures = [];
      for (const settleMs of [50, 75])
        captures.push(await capturePartialProcess(client, settleMs));
      expect(captures[0]?.evidence_id).not.toBe(captures[1]?.evidence_id);
      for (const capture of captures)
        expect(capture.normalized_result).toMatchObject({
          residual_unknowns: expect.arrayContaining([
            expect.objectContaining({ scope: "network" }),
          ]),
        });

      const unknowns = await client.callTool({
        name: "list_unknowns",
        arguments: { domain: "process-network" },
      });
      expect(unknowns.isError, JSON.stringify(unknowns.content)).not.toBe(true);
      expect(unknowns.structuredContent).toMatchObject({
        result: {
          total: 2,
          items: expect.arrayContaining(
            captures.map((capture) =>
              expect.objectContaining({
                question: `Was network behavior fully observed during capture? (Evidence ${capture.evidence_id})`,
                supporting_evidence_ids: [capture.evidence_id],
              }),
            ),
          ),
        },
      });
    } finally {
      await harness.close();
    }
  },
  30_000,
);

itWithCaptureCapability(
  "stops before validating a second process capture when comparison is cancelled",
  async () => {
    const session = createTestBinarySession(() => {
      throw new Error(
        "Comparing retained process captures must not start a provider",
      );
    });
    const harness = await createApplicationMcpHarness({
      session,
      serverOptions: { logger: silentLogger },
    });
    const { client } = harness;
    try {
      const left = await capturePartialProcess(client, 50);
      const right = await capturePartialProcess(client, 50);
      expect(left.evidence_id).not.toBe(right.evidence_id);
      const retainedBefore = session.investigationStatistics().evidence_records;

      const controller = new AbortController();
      const reason = new Error(
        "stop after validating the first process capture",
      );
      const parse = processCaptureParsing.safeParseProcessCapture;
      let cancellation: NodeJS.Immediate | undefined;
      const parser = vi
        .spyOn(processCaptureParsing, "safeParseProcessCapture")
        .mockImplementationOnce((value) => {
          const result = parse(value);
          cancellation = setImmediate(() => controller.abort(reason));
          return result;
        });
      const compare = vi.spyOn(
        processComparisonEvidence,
        "compareProcessCaptureEvidence",
      );
      const name = "compare_process_captures";
      const request = {
        name,
        arguments: {
          left: { kind: "retained-evidence", evidence_id: left.evidence_id },
          right: { kind: "retained-evidence", evidence_id: right.evidence_id },
        },
      };
      const observed = observeToolCall(name, { kind: "none" });
      try {
        await expect(
          client.callTool(request, { signal: controller.signal }),
        ).rejects.toMatchObject({
          code: "REQUEST_TIMEOUT",
          message: expect.stringContaining(reason.message),
        });
        const serverSide = new Promise<never>(() => undefined);
        await observed.cancelled(serverSide, "process comparison cancellation");
        await observed.settled(serverSide, "cancelled process comparison");
        expect(observed.replies).toEqual([]);
        expect(parser.mock.calls[0]?.[0]).toEqual(left.normalized_result);
        expect({
          validations: parser.mock.calls.length,
          comparisons: compare.mock.calls.length,
          retained: session.investigationStatistics().evidence_records,
        }).toEqual({
          validations: 1,
          comparisons: 0,
          retained: retainedBefore,
        });
      } finally {
        if (cancellation !== undefined) clearImmediate(cancellation);
        controller.abort();
        observed.restore();
        compare.mockRestore();
        parser.mockRestore();
      }

      await expect(client.ping()).resolves.toEqual({});
      const progress: (string | undefined)[] = [];
      const retry = await client.callTool(request, {
        onprogress: ({ message }) => progress.push(message),
      });
      expect(retry.isError, JSON.stringify(retry.content)).not.toBe(true);
      expect(progress[0]).toBe(`prepare: Preparing ${name}`);
      expect(progress.at(-1)).toBe(`complete: Completed ${name}`);
      const result = parseEvidence(retry.structuredContent);
      expect(result.operation).toBe(name);
      expect(result.parameters).toMatchObject({
        left_evidence_id: left.evidence_id,
        right_evidence_id: right.evidence_id,
      });
      expect([...result.evidence_links].sort()).toEqual(
        [left.evidence_id, right.evidence_id].sort(),
      );
    } finally {
      await harness.close();
    }
  },
  30_000,
);
