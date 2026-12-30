import { expect, it, vi } from "vitest";
import { CdpConnection } from "../../../src/browser/CdpConnection.js";
import { PlaywrightScenarioServiceWorkers } from "../../../src/browser/PlaywrightScenarioServiceWorkers.js";
import { AnalysisError } from "../../../src/domain/analysisErrorBase.js";
import { BrowserObservationError } from "../../../src/domain/browserObservationError.js";
import { browserObservationEndpointSchema } from "../../../src/domain/browserObservation.js";
import { projectAnalysisError } from "../../../src/domain/analysisErrorProjection.js";
import { startFakeCdpBrowser } from "../../fixtures/fakeCdpBrowser.js";
import { waitFor } from "../../support/testWait.js";

it.each(["Target.getTargets", "Target.attachToTarget"])(
  "retains %s setup failure and retries the exact policy transport after rejected close",
  async (method) => {
    const browser = await startFakeCdpBrowser({
      commandError: (command) =>
        command.method === method
          ? { code: -32000, message: "controlled primary failure" }
          : undefined,
    });
    const close = vi
      .spyOn(CdpConnection.prototype, "close")
      .mockRejectedValueOnce(
        new BrowserObservationError(
          "capture_browser_scenario",
          "cleanup_failed",
          {
            detail: "controlled close failure",
          },
        ),
      );
    const frame = {
      evaluate: async () => null,
      isDetached: () => false,
      url: () => browser.allowedOrigin,
    };
    const page = {
      frames: () => [frame],
      isClosed: () => true,
      mainFrame: () => frame,
    };
    const policy = new PlaywrightScenarioServiceWorkers(
      page,
      browserObservationEndpointSchema.parse(browser.browserWebSocketUrl),
      "allowed-page",
    );
    try {
      const failure: unknown = await policy
        .initialize()
        .catch((cause: unknown) => cause);
      if (!(failure instanceof AnalysisError))
        throw new Error("Expected typed setup failure");
      expect(failure.cleanupPrimary).toMatchObject({
        reason: "protocol_error",
        command: method,
        reportedMessage: "controlled primary failure",
      });
      expect(projectAnalysisError(failure).message).toContain(
        "controlled primary failure",
      );
      expect(failure.cleanupIncomplete).toBe(true);
      expect(close).toHaveBeenCalledTimes(1);
      expect(browser.activeConnectionCount()).toBe(1);

      await policy.close();
      await waitFor(() => expect(browser.activeConnectionCount()).toBe(0));
      expect(failure.cleanupIncomplete).toBe(false);
      expect(close).toHaveBeenCalledTimes(2);
      expect(close.mock.contexts[1]).toBe(close.mock.contexts[0]);
      await policy.close();
      expect(close).toHaveBeenCalledTimes(2);
    } finally {
      close.mockRestore();
      try {
        await policy.close();
      } finally {
        await browser.close();
      }
    }
  },
);
