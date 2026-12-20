import { unknownTarget } from "../domain/targetIdentity.js";
import { isDeepStrictEqual } from "node:util";
import { digestCanonicalValue } from "../domain/canonicalDigest.js";
import type { ProviderIdentity } from "../ports/AnalysisProvider.js";
import {
  scenarioWithRedactedLiteralCredentials,
  type BrowserScenario,
} from "../domain/browserScenario.js";
import type { BrowserScenarioCapture } from "../domain/browserScenarioCapture.js";
import {
  createEvidence,
  type Evidence,
  type EvidenceObservation,
} from "../domain/evidence.js";
import { jsonObjectSchema, type JsonValue } from "../domain/jsonValue.js";

export interface BrowserScenarioEvidenceReport {
  readonly source: JsonValue;
  readonly facts: BrowserScenarioCapture;
}

const browserScenarioParameters = (
  scenario: BrowserScenario,
): EvidenceObservation["parameters"] => {
  const redacted = scenarioWithRedactedLiteralCredentials(scenario);
  const recorded =
    redacted.browser.mode === "connect"
      ? {
          ...redacted,
          browser: {
            ...redacted.browser,
            cdp_endpoint: redacted.browser.cdp_endpoint.recorded,
          },
        }
      : redacted;
  return {
    ...jsonObjectSchema.parse(recorded),
    scenario_sha256: digestCanonicalValue(recorded, "Browser scenario"),
  };
};

export const createBrowserScenarioEvidence = (
  scenario: BrowserScenario,
  report: BrowserScenarioEvidenceReport,
  provider: ProviderIdentity,
): Evidence => {
  const capture = report.facts;
  return createEvidence(unknownTarget("not-observed"), provider, {
    predicateType: "rea.browser-scenario-capture",
    operation: "capture_browser_scenario",
    parameters: browserScenarioParameters(scenario),
    result: capture,
    rawResult: isDeepStrictEqual(report.source, capture) ? null : report.source,
    confidence: "observed",
    authority: "controlled-replay",
    environment: {
      id: `${capture.browser.product}@${capture.browser.version}`,
      platform: "unknown",
      architecture: "unknown",
      isolation:
        capture.browser.process_ownership === "provider-owned"
          ? "process"
          : "none",
    },
    limitations: [
      ...capture.limitations,
      "Browser host platform and architecture were not observed.",
    ],
  });
};
