import type { BrowserObservationPort } from "./BrowserObservationPort.js";
import type { BrowserScenarioCapturePort } from "./BrowserScenarioCapturePort.js";
import type { ElectronObservationPort } from "./javascript/ElectronObservationPort.js";
import type { ElectronActiveObservationPort } from "./javascript/ElectronActiveObservationPort.js";
import type { JavaScriptRuntimeObservationPort } from "./javascript/JavaScriptRuntimeObservationPort.js";
import { AnalysisCapabilityUnavailableError } from "../domain/analysisErrorCore.js";

export interface OptionalObservationProviders {
  readonly browserObservation?: BrowserObservationPort;
  readonly browserScenarioCapture?: BrowserScenarioCapturePort;
  readonly electronObservation?: ElectronObservationPort;
  readonly electronActiveObservation?: ElectronActiveObservationPort;
  readonly javascriptRuntimeObservation?: JavaScriptRuntimeObservationPort;
}

export interface OptionalProviderLoadFailure {
  readonly providerId: string;
  readonly reason: string;
}

export type OptionalProviderLoadFailures = Readonly<
  Partial<
    Record<
      keyof OptionalObservationProviders | "fridaInstrumentation",
      OptionalProviderLoadFailure
    >
  >
>;

export interface OptionalProviderLoadResult extends OptionalObservationProviders {
  readonly optionalProviderLoadFailures?: OptionalProviderLoadFailures;
}

export const optionalProviderUnavailable = (
  failure: OptionalProviderLoadFailure,
  operation: string,
): AnalysisCapabilityUnavailableError =>
  new AnalysisCapabilityUnavailableError(
    failure.providerId,
    operation,
    `Adapter could not load: ${failure.reason}`,
  );
