import { describe, expect, it, onTestFinished } from "vitest";

import { projectAnalysisError } from "../../domain/analysisErrorProjection.js";
import { completedModuleResolverLauncher } from "../../../tests/fixtures/webModuleTrace.js";
import {
  controlledCleanup,
  phaseGate,
  type PhaseGate,
} from "../../../tests/support/lifecycleHarness.js";
import { NativeModuleResolver } from "./NativeModuleResolver.js";

const input = {
  importerUrl: "https://app.test/main.js",
  importMap: null,
  specifiers: ["./dep.js"],
};

const retainedBrowser = (
  input: Parameters<NativeModuleResolver["resolve"]>[0],
  cleanup: ReturnType<typeof controlledCleanup>,
  retry: PhaseGate,
) => {
  let launches = 0;
  const completed = completedModuleResolverLauncher(input, async () => {});
  const launcher: ConstructorParameters<
    typeof NativeModuleResolver
  >[1] = async (...args) => {
    launches += 1;
    if (launches > 1) return completed(...args);
    return {
      version: () => "fixture",
      newContext: () => Promise.reject(new Error("fixture context failure")),
      close: () => cleanup.close(() => retry.hold()),
    };
  };
  return { launcher, launches: () => launches };
};

describe("native module resolver retained cleanup cancellation", () => {
  it("returns caller cancellation while a retained browser close is still gated", async () => {
    const cleanup = controlledCleanup({ refused: true });
    const retry = phaseGate();
    const browser = retainedBrowser(input, cleanup, retry);
    const provider = new NativeModuleResolver(
      { REA_BROWSER_EXECUTABLE: "/browser" },
      browser.launcher,
      "linux",
    );
    const first = await provider.resolve(input);
    if (first.ok) throw new Error("expected retained browser cleanup");
    expect(first.error.cleanupResources).toEqual(["chromium-browser"]);
    expect(cleanup.attempts).toBe(1);
    cleanup.allow();
    const controller = new AbortController();
    const reason = {
      request: "cancelled while retained browser close retries",
    };
    const cancelled = provider.resolve(input, { signal: controller.signal });
    onTestFinished(async () => {
      retry.release();
      await cancelled.catch(() => undefined);
      await provider.close();
    });
    await retry.reached(cancelled, "retained browser close retry");
    controller.abort(reason);
    await new Promise((resolve) => setImmediate(resolve));
    const settled = await Promise.race([cancelled, null]);
    expect(settled).not.toBeNull();
    const result = await cancelled;
    if (result.ok) throw new Error("expected cancellation");
    expect(result.error._tag).toBe("AnalysisCancelledError");
    expect(result.error.cause).toBe(reason);
    expect(projectAnalysisError(result.error).code).toBe("cancelled");
    expect(cleanup.attempts).toBe(2);
    expect(browser.launches()).toBe(1);
  });

  it("retries the retained browser cleanup for later resolutions after the cancelled wait", async () => {
    const cleanup = controlledCleanup({ refused: true });
    const retry = phaseGate();
    const browser = retainedBrowser(input, cleanup, retry);
    const provider = new NativeModuleResolver(
      { REA_BROWSER_EXECUTABLE: "/browser" },
      browser.launcher,
      "linux",
    );
    const first = await provider.resolve(input);
    if (first.ok) throw new Error("expected retained browser cleanup");
    cleanup.allow();
    const controller = new AbortController();
    const reason = {
      request: "cancelled while retained browser close retries",
    };
    const cancelled = provider.resolve(input, { signal: controller.signal });
    onTestFinished(async () => {
      retry.release();
      await cancelled.catch(() => undefined);
      await provider.close();
    });
    await retry.reached(cancelled, "retained browser close retry");
    controller.abort(reason);
    await new Promise((resolve) => setImmediate(resolve));
    expect(await Promise.race([cancelled, null])).not.toBeNull();
    const stopped = await cancelled;
    if (stopped.ok) throw new Error("expected cancellation");
    expect(stopped.error.cause).toBe(reason);
    retry.release();
    const next = await provider.resolve(input);
    if (!next.ok) throw next.error;
    expect(browser.launches()).toBe(2);
    expect(cleanup.attempts).toBe(2);
    await provider.close();
    expect(cleanup.attempts).toBe(2);
  });
});
