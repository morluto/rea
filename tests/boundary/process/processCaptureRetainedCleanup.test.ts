import { setImmediate as nextTurn } from "node:timers/promises";

import { expect, it, onTestFinished } from "vitest";

import { projectAnalysisError } from "../../../src/domain/analysisErrorProjection.js";
import { processScenarioSchema } from "../../../src/domain/process/processScenario.js";
import { AnalysisCleanupLease } from "../../../src/resources/AnalysisCleanupLease.js";
import { ProcessCaptureResourceScope } from "../../../src/process/capture/ProcessCaptureLifecycle.js";
import { ProcessCaptureError } from "../../../src/process/capture/ProcessCaptureError.js";
import { captureProcessScenario } from "../../../src/process/capture/ProcessHarness.js";
import { phaseGate } from "../../support/lifecycleHarness.js";

it.each([false, true])(
  "cancels a process capture waiting for retained cleanup (retry fails: %s)",
  async (retryFails) => {
    const scope = new ProcessCaptureResourceScope();
    let releases = 0;
    const gate = phaseGate();
    const lease = new AnalysisCleanupLease(async () => {
      releases += 1;
      if (releases === 1) throw new Error("retained capture close failed");
      if (releases === 2) {
        await gate.hold();
        if (retryFails) throw new Error("retained capture close failed again");
      }
    }, ["/fixture/retained-process-capture"]);
    scope.retain(lease);
    await expect(scope.retryCleanup()).rejects.toBeDefined();
    expect(releases).toBe(1);
    const controller = new AbortController();
    const reason = new Error("cancel during retained capture cleanup");
    const scenario = processScenarioSchema.parse({
      executable: process.execPath,
    });
    const pending = captureProcessScenario(
      scenario,
      controller.signal,
      process.platform,
      {},
      undefined,
      undefined,
      undefined,
      scope,
    );
    onTestFinished(async () => {
      gate.release();
      while (!lease.released) await scope.retryCleanup().catch(() => undefined);
      await scope.close();
    });
    await gate.reached(pending, "retained capture cleanup retry");
    controller.abort(reason);
    const outcome = await Promise.race([
      pending.then(
        (result) => ({ kind: "settled" as const, result }),
        (cause: unknown) => ({ kind: "rejected" as const, cause }),
      ),
      nextTurn({ kind: "waiting" as const }),
    ]);
    if (outcome.kind === "waiting")
      throw new Error("process capture waited for retained cleanup");
    if (outcome.kind === "rejected") throw outcome.cause;
    const result = outcome.result;
    if (result.ok) throw new Error("Expected cancellation during cleanup");
    expect(result.error).toBeInstanceOf(ProcessCaptureError);
    expect(result.error).toMatchObject({
      reason: "cancelled",
      userCategory: "cancelled",
      cause: reason,
    });
    expect(projectAnalysisError(result.error)).toMatchObject({
      code: "cancelled",
      details: { operation: "process_capture" },
    });
    expect(releases).toBe(2);
    expect(lease.released).toBe(false);
  },
);
