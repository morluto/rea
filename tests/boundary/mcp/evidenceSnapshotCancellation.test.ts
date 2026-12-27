import { expect, vi } from "vitest";
import { EvidenceLedger } from "../../../src/application/investigation/EvidenceLedger.js";
import {
  INVESTIGATION_EXAMPLES,
  PROCESS_CAPTURE_RECONSTRUCTION,
  PROCESS_CAPTURE_REFERENCE,
  PROCESS_COMPARISON_EVIDENCE,
} from "../../../src/contracts/investigationExamples.js";
import * as evidence from "../../../src/domain/evidence.js";
import { createEvidenceBundle } from "../../../src/domain/evidenceBundle.js";
import { unknownTarget } from "../../../src/domain/targetIdentity.js";
import * as interrupts from "../../../src/process/queuedInterrupts.js";
import { createServer } from "../../../src/server/createServer.js";
import { createTestBinarySession } from "../../fixtures/binarySession.js";
import { parseMcpEvidenceBundle } from "../../fixtures/mcpEvidenceBundle.js";
import { observeOutcome, phaseGate } from "../../support/lifecycleHarness.js";
import { ownArtifactSession } from "../../support/mcp/artifactSession.js";
import { mcpTest as it } from "../../support/mcp/mcpFixture.js";
import { observeToolCall } from "../../support/mcpToolCallObserver.js";

it.for(["get_evidence_bundle", "verify_reconstruction"] as const)(
  "cancels a cold retained Evidence snapshot for %s",
  async (operation, { mcp, onTestFinished }) => {
    const session = createTestBinarySession(() => {
      throw new Error("Retained Evidence inspection must not start a provider");
    });
    ownArtifactSession(session, onTestFinished);
    const records = [
      PROCESS_CAPTURE_REFERENCE,
      PROCESS_CAPTURE_RECONSTRUCTION,
      PROCESS_COMPARISON_EVIDENCE,
      ...Array.from({ length: 260 }, (_, index) =>
        evidence.createEvidence(
          unknownTarget("not-observed"),
          { id: "fixture", name: "Fixture", version: "1" },
          {
            operation: "fixture_observation",
            parameters: { index },
            result: { index },
          },
        ),
      ),
    ];
    const lastRecord = records.at(-1);
    if (lastRecord === undefined)
      throw new Error("Missing retained snapshot fixture");
    for (const record of records)
      expect(session.recordEvidence(record).ok).toBe(true);
    const server = createServer(
      { kind: "session", session },
      { environment: {} },
    );
    server.enableRequestTracking();
    const client = await mcp.connect(server, {
      name: "retained-snapshot-cancellation",
      version: "1",
    });
    const gate = phaseGate<AbortSignal>();
    const originalSnapshot = EvidenceLedger.prototype.snapshotBundle;
    let snapshotSignal: AbortSignal | undefined;
    const snapshot = vi
      .spyOn(EvidenceLedger.prototype, "snapshotBundle")
      .mockImplementationOnce(function (this: EvidenceLedger, name, signal) {
        snapshotSignal = signal;
        return originalSnapshot.call(this, name, signal);
      });
    const synchronousSnapshot = vi.spyOn(
      EvidenceLedger.prototype,
      "immutableBundle",
    );
    const materialized = vi.spyOn(evidence, "immutableEvidence");
    const dispatch = interrupts.dispatchQueuedInterrupts;
    let held = false;
    const checkpoint = vi
      .spyOn(interrupts, "dispatchQueuedInterrupts")
      .mockImplementation(async () => {
        if (!held && snapshotSignal !== undefined) {
          held = true;
          await gate.hold(snapshotSignal);
        }
        await dispatch();
      });
    const request = {
      name: operation,
      arguments:
        operation === "get_evidence_bundle"
          ? { detail: "complete" }
          : INVESTIGATION_EXAMPLES.verify_reconstruction,
    };
    const controller = new AbortController();
    const observed = observeToolCall(operation, { kind: "none" });
    const pending = observeOutcome(
      client.callTool(request, { signal: controller.signal }),
    );
    try {
      const signal = await gate.reached(
        pending,
        "retained snapshot checkpoint",
      );
      expect(signal.aborted).toBe(false);
      expect(materialized).toHaveBeenCalled();
      expect(materialized).not.toHaveBeenCalledWith(lastRecord);
      controller.abort(new Error("cancel retained snapshot"));
      await observed.cancelled(server.drainRequests(), "snapshot cancellation");
      expect(signal.aborted).toBe(true);
      gate.release();
      await observed.settled(
        server.drainRequests(),
        "snapshot request settled",
      );
      expect(await pending).toMatchObject({ ok: false });
      expect(synchronousSnapshot).not.toHaveBeenCalled();
      expect(materialized).not.toHaveBeenCalledWith(lastRecord);
      expect(snapshot).toHaveBeenCalledExactlyOnceWith(operation, signal);
      await expect(snapshot.mock.results[0]?.value).resolves.toMatchObject({
        ok: false,
        error: { _tag: "AnalysisCancelledError", operation },
      });
      expect(observed.replies).toEqual([]);
      expect(session.recordsForAnalysis()).toEqual(records);
      await expect(client.ping()).resolves.toEqual({});
      const retried = await client.callTool(request);
      expect(retried.isError).not.toBe(true);
      expect(materialized).toHaveBeenCalledWith(lastRecord);
      if (operation === "get_evidence_bundle") {
        expect(parseMcpEvidenceBundle(retried)).toEqual(
          createEvidenceBundle(records),
        );
      } else {
        expect(
          evidence.parseEvidence(retried.structuredContent).normalized_result,
        ).toMatchObject({
          status: "pass",
        });
      }
    } finally {
      controller.abort();
      gate.release();
      await server.drainRequests();
      observed.restore();
      checkpoint.mockRestore();
      materialized.mockRestore();
      synchronousSnapshot.mockRestore();
      snapshot.mockRestore();
    }
  },
);
