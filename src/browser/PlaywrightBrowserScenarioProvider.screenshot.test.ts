import { describe, expect, it, vi } from "vitest";
import { AnalysisCapabilityUnavailableError } from "../domain/analysisErrorCore.js";
import { BrowserObservationError } from "../domain/browserObservationError.js";
import { ProviderAdapterError } from "../domain/providerAdapterError.js";
import { projectAnalysisError } from "../domain/analysisErrorProjection.js";
import { AnalysisCleanupLease } from "../resources/AnalysisCleanupLease.js";
import {
  captureWebScreenshotInputSchema,
  type OwnedCaptureWebScreenshotInput,
  type WebScreenshot,
} from "../domain/webScreenshot.js";
import { PlaywrightBrowserScenarioProvider } from "./PlaywrightBrowserScenarioProvider.js";

const input = captureWebScreenshotInputSchema.parse({
  url: "https://app.example.test/",
  viewport: { width: 800, height: 600 },
}) as OwnedCaptureWebScreenshotInput;

const shot = {
  target: { target_id: "owned-page" },
} as unknown as WebScreenshot;

describe("PlaywrightBrowserScenarioProvider owned screenshots", () => {
  it("delegates owned capture to the configured screenshot opener and retires its released lease", async () => {
    const order: string[] = [];
    const release = vi.fn(async () => {
      order.push("release");
    });
    const lease = new AnalysisCleanupLease(release, ["browser_transport"]);
    const signal = new AbortController().signal;
    const openScreenshot = vi.fn(
      async (
        capturedInput: OwnedCaptureWebScreenshotInput,
        options: { signal?: AbortSignal },
        retainCleanup: (
          retained: AnalysisCleanupLease,
          redactText?: (value: string) => string,
        ) => void,
      ) => {
        order.push("open");
        expect(capturedInput).toBe(input);
        expect(options.signal).toBe(signal);
        retainCleanup(lease);
        await lease.release();
        return shot;
      },
    );
    const provider = new PlaywrightBrowserScenarioProvider(async () => {
      throw new Error("scenario session opener must not be used");
    }, openScreenshot);
    const result = await provider.captureScreenshot(input, { signal });
    expect(result).toEqual({ ok: true, value: shot });
    expect(openScreenshot).toHaveBeenCalledOnce();
    await provider.close();
    expect(release).toHaveBeenCalledOnce();
    expect(order).toEqual(["open", "release"]);
  });

  it("retains screenshot cleanup with screenshot-specific diagnostics and redacts its resources", async () => {
    let denied = true;
    const lease = new AnalysisCleanupLease(async () => {
      if (denied) throw new Error("secret close failed");
    }, ["secret-profile"]);
    const primary = new BrowserObservationError(
      "capture_web_screenshot",
      "protocol_error",
    );
    const provider = new PlaywrightBrowserScenarioProvider(
      async () => {
        throw new Error("scenario session opener must not be used");
      },
      async (_input, _options, retainCleanup) => {
        retainCleanup(lease, (value) =>
          value.replaceAll("secret", "[REDACTED]"),
        );
        throw primary;
      },
    );
    try {
      const result = await provider.captureScreenshot(input);
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error).toMatchObject({
        cleanupIncomplete: true,
        cleanupResources: ["[REDACTED]-profile"],
      });
      expect(projectAnalysisError(result.error)).toMatchObject({
        code: "cleanup_incomplete",
        details: {
          cleanup: "incomplete",
          resources: ["[REDACTED]-profile"],
        },
      });
      expect(JSON.stringify(projectAnalysisError(result.error))).not.toContain(
        "secret",
      );

      const closed: unknown = await provider
        .close()
        .catch((cause: unknown) => cause);
      expect(closed).toMatchObject({
        operation: "capture_web_screenshot",
        cleanupIncomplete: true,
        cleanupResources: ["[REDACTED]-profile"],
      });
      expect(JSON.stringify(closed)).not.toContain("secret");

      denied = false;
      await provider.close();
      expect(result.error).toMatchObject({
        cleanupIncomplete: false,
        cleanupResources: [],
      });
      expect(closed).toMatchObject({
        cleanupIncomplete: false,
        cleanupResources: [],
      });
    } finally {
      denied = false;
      await provider.close();
    }
  });

  it("refuses owned capture when no screenshot opener is configured", async () => {
    const openSession = vi.fn();
    const provider = new PlaywrightBrowserScenarioProvider(openSession);
    const result = await provider.captureScreenshot(input);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBeInstanceOf(AnalysisCapabilityUnavailableError);
    expect(result.error).toMatchObject({
      providerId: "rea-playwright-browser-scenario",
      operation: "capture_web_screenshot",
      reason: "Owned screenshot capture is not configured.",
    });
    expect(openSession).not.toHaveBeenCalled();
  });

  it("wraps a plain opener failure as a provider adapter error for the screenshot operation", async () => {
    const provider = new PlaywrightBrowserScenarioProvider(
      async () => {
        throw new Error("scenario session opener must not be used");
      },
      async () => {
        throw new Error("launch exploded");
      },
    );
    const result = await provider.captureScreenshot(input);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBeInstanceOf(ProviderAdapterError);
    expect(result.error).toMatchObject({
      providerId: "rea-playwright-browser-scenario",
      operation: "capture_web_screenshot",
    });
  });

  it("refuses screenshot capture after the provider starts closing", async () => {
    const openScreenshot = vi.fn(async () => shot);
    const provider = new PlaywrightBrowserScenarioProvider(
      async () =>
        Promise.reject(new Error("scenario session opener must not be used")),
      openScreenshot,
    );
    await provider.close();
    const result = await provider.captureScreenshot(input);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBeInstanceOf(AnalysisCapabilityUnavailableError);
    expect(result.error).toMatchObject({
      providerId: "rea-playwright-browser-scenario",
      operation: "capture_web_screenshot",
      reason: "Browser scenario provider is closing.",
    });
    expect(openScreenshot).not.toHaveBeenCalled();
  });
});
