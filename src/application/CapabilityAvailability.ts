import type { ProviderAvailability } from "../ports/AnalysisProvider.js";
import type { JebAnalysisAvailability } from "../ports/jeb/JebAnalysisPort.js";
import type { HarmonyAbcAnalysisAvailability } from "../ports/harmony/HarmonyAbcAnalysisPort.js";
import type { AvailabilityPolicy } from "./CapabilityInventory.js";
import type { OptionalProviderLoadFailures } from "../ports/OptionalObservationProviders.js";
import type { CommandProviderLaunchFailures } from "./reverse/ReverseEngineeringService.js";

export type OptionalAvailabilityFeatures = Pick<
  AvailabilityPolicy,
  | "packetCaptureEnabled"
  | "signalRecordingEnabled"
  | "wasmArtifactEnabled"
  | "evmInterfaceEnabled"
  | "browserObservationEnabled"
  | "browserScenarioEnabled"
  | "electronObservationEnabled"
  | "electronAutomationEnabled"
  | "v8InspectorObservationEnabled"
  | "javascriptRecoveryEnabled"
  | "webModuleResolutionEnabled"
  | "binaryLayoutEnabled"
  | "recordedCrashEnabled"
  | "firmwareInspectionEnabled"
  | "firmwareExtractionEnabled"
  | "harmonyAbcEnabled"
>;

export interface CapabilityAvailabilityFacts {
  readonly probes?: Partial<CapabilityAvailabilityProbes>;
  readonly observeProviderLoadFailures?: () => OptionalProviderLoadFailures;
  readonly observeCommandProviderFailures?: () => CommandProviderLaunchFailures;
  readonly observeOptionalFeatures?: () => Partial<OptionalAvailabilityFeatures>;
  readonly optionalProviderLoadFailures?:
    | OptionalProviderLoadFailures
    | undefined;
  readonly commandProviderFailures?: CommandProviderLaunchFailures | undefined;
  readonly hostUnsupported?: AvailabilityPolicy["hostUnsupported"];
  readonly optionalFeatures?: OptionalAvailabilityFeatures;
}

export type ProcessPrerequisites = Pick<
  AvailabilityPolicy,
  "ownedProcessAvailability" | "processCapturePtyFailure"
>;

export interface CapabilityAvailabilityProbes {
  readonly processPrerequisites?: (
    signal: AbortSignal,
    tools: { readonly javascript: boolean; readonly capture: boolean },
  ) => Promise<ProcessPrerequisites>;
  readonly androidAnalysisAvailability: (
    signal: AbortSignal,
  ) => Promise<ProviderAvailability>;
  readonly adbAnalysisAvailability?: (
    signal: AbortSignal,
  ) => Promise<ProviderAvailability>;
  readonly jvmAnalysisAvailability?: (
    signal: AbortSignal,
  ) => Promise<ProviderAvailability>;
  readonly apktoolAnalysisAvailability?: (
    signal: AbortSignal,
  ) => Promise<ProviderAvailability>;
  readonly jebAnalysisAvailability?: (
    signal: AbortSignal,
  ) => Promise<JebAnalysisAvailability>;
  readonly harmonyAbcAvailability?: (
    signal: AbortSignal,
  ) => Promise<HarmonyAbcAnalysisAvailability>;
  readonly evmLimiterAvailability?: (
    signal: AbortSignal,
  ) => Promise<ProviderAvailability | undefined>;
}
