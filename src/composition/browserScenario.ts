import type { BrowserScenarioCapturePort } from "../ports/BrowserScenarioCapturePort.js";
import { PlaywrightBrowserScenarioProvider } from "../browser/PlaywrightBrowserScenarioProvider.js";
import { PlaywrightScenarioSession } from "../browser/PlaywrightScenarioSession.js";
import { captureOwnedPlaywrightScreenshot } from "../browser/PlaywrightOwnedScreenshot.js";

/** Construct a fresh provider without opening a target or acquiring an engine. */
export const createBrowserScenarioProvider = (
  environment: Readonly<Record<string, string | undefined>>,
): BrowserScenarioCapturePort =>
  new PlaywrightBrowserScenarioProvider(
    (scenario, options) =>
      PlaywrightScenarioSession.open(scenario, environment, options),
    (input, options, retainCleanup) =>
      captureOwnedPlaywrightScreenshot(input, environment, {
        ...(options.signal === undefined ? {} : { signal: options.signal }),
        retainCleanup: (lease) => retainCleanup(lease),
      }),
  );
