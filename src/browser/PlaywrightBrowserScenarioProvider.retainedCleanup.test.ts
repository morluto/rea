import { setImmediate as nextTurn } from "node:timers/promises";

import { expect, it, onTestFinished } from "vitest";

import { phaseGate } from "../../tests/support/lifecycleHarness.js";
import { AnalysisOutputError } from "../domain/analysisErrorCore.js";
import { browserScenarioSchema } from "../domain/browserScenario.js";
import { AnalysisCleanupLease } from "../resources/AnalysisCleanupLease.js";
import { PlaywrightBrowserScenarioProvider } from "./PlaywrightBrowserScenarioProvider.js";

const scenario = browserScenarioSchema.parse({
  browser: { mode: "launch", executable_path: "/opt/chromium" },
  start_url: { url: "https://app.example.test/" },
  actions: [{ step_id: "wait", action: "wait_for_timeout", duration_ms: 1 }],
  storage: {},
  secrets: [],
  capture: { after_each_step: ["url"], at_end: [], events: [] },
});

it("cancels a scenario capture waiting for retained cleanup", async () => {
  const gate = phaseGate();
  const primary = new AnalysisOutputError(
    "capture_browser_scenario",
    "authored opening failure",
  );
  let opens = 0;
  const provider = new PlaywrightBrowserScenarioProvider(
    async (_scenario, options) => {
      opens += 1;
      options.retainCleanup?.(
        new AnalysisCleanupLease(() => gate.hold(), ["browser_profile"]),
      );
      throw primary;
    },
  );
  const retained = await provider.captureScenario(scenario);
  if (retained.ok) throw new Error("Expected retained cleanup");
  expect(retained.error.cleanupIncomplete).toBe(true);

  const controller = new AbortController();
  const reason = new Error("cancel while retained scenario cleanup retries");
  const running = provider.captureScenario(scenario, {
    signal: controller.signal,
  });
  onTestFinished(async () => {
    controller.abort();
    gate.release();
    await running;
    await provider.close();
  });
  try {
    await gate.reached(running, "retained scenario cleanup");
    controller.abort(reason);
    const outcome = await Promise.race([
      running,
      nextTurn("waiting for retained scenario cleanup" as const),
    ]);
    if (typeof outcome === "string") throw new Error(outcome);
    if (outcome.ok) throw new Error("Expected scenario cancellation");
    expect(outcome.error).toMatchObject({
      reason: "cancelled",
      cleanupIncomplete: false,
      cause: reason,
    });
    expect(opens).toBe(1);
    gate.release();
    await provider.close();
    expect(retained.error).toMatchObject({
      cleanupIncomplete: false,
      cleanupResources: [],
    });
  } finally {
    controller.abort();
    gate.release();
  }
});
