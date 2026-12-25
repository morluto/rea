import type { BrowserScenarioCapturePort } from "../ports/BrowserScenarioCapturePort.js";
import { PlaywrightBrowserScenarioProvider } from "../browser/PlaywrightBrowserScenarioProvider.js";
import { PlaywrightScenarioSession } from "../browser/PlaywrightScenarioSession.js";

export const createBrowserScenarioProvider = (
  environment: Readonly<Record<string, string | undefined>>,
): BrowserScenarioCapturePort =>
  new PlaywrightBrowserScenarioProvider((scenario, options) =>
    PlaywrightScenarioSession.open(scenario, environment, options),
  );
