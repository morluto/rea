import { setImmediate as nextTurn } from "node:timers/promises";

import { expect, it, onTestFinished, vi } from "vitest";

import { phaseGate } from "../../tests/support/lifecycleHarness.js";
import { AnalysisCancelledError } from "../domain/analysisErrorCore.js";
import type {
  ListJavaScriptRuntimeTargetsInput,
  ObserveJavaScriptRuntimeInput,
} from "../domain/javascript/javascriptRuntimeObservation.js";
import {
  V8InspectorAdmission,
  V8InspectorProvider,
} from "./V8InspectorProvider.js";

const listingInput: ListJavaScriptRuntimeTargetsInput = {
  inspector_endpoint: "http://127.0.0.1:9222",
};

const observationInput: ObserveJavaScriptRuntimeInput = {
  inspector_endpoint: "http://127.0.0.1:9222",
  target_id: "fixture",
  observation_ms: 0,
};

it.each(["listing", "observation-transports", "observation-files"] as const)(
  "cancels an inspector %s while its retained cleanup retry is still held",
  async (surface) => {
    const admission = new V8InspectorAdmission();
    const gate = phaseGate();
    const files = vi
      .spyOn(admission.files, "retryCleanup")
      .mockImplementation(async () => {
        if (surface !== "observation-transports") await gate.hold();
      });
    const transports = vi
      .spyOn(admission.connections, "retryPending")
      .mockImplementation(async () => {
        if (surface === "observation-transports") await gate.hold();
      });
    const provider = new V8InspectorProvider(undefined, admission);
    const controller = new AbortController();
    const reason = new Error("cancel while retained inspector cleanup retries");
    const running =
      surface === "listing"
        ? provider.listTargets(listingInput, { signal: controller.signal })
        : provider.observe(observationInput, { signal: controller.signal });
    onTestFinished(async () => {
      gate.release();
      await running;
      files.mockRestore();
      transports.mockRestore();
      await provider.close();
    });
    try {
      await gate.reached(running, "retained inspector cleanup");
      controller.abort(reason);
      const outcome = await Promise.race([
        running,
        nextTurn("waiting for retained inspector cleanup" as const),
      ]);
      if (typeof outcome === "string") throw new Error(outcome);
      if (outcome.ok) throw new Error("Expected inspector cancellation");
      expect(outcome.error).toBeInstanceOf(AnalysisCancelledError);
      expect(outcome.error).toMatchObject({
        operation:
          surface === "listing"
            ? "list_javascript_runtime_targets"
            : "observe_javascript_runtime",
        cause: reason,
      });
    } finally {
      controller.abort();
      gate.release();
    }
  },
);
