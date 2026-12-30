import type { ProviderAvailability } from "../ports/AnalysisProvider.js";
import type { JebAnalysisAvailability } from "../ports/jeb/JebAnalysisPort.js";
import type { HostRestrictedFeature } from "../contracts/toolAvailability.js";
import type { OptionalProviderLoadFailures } from "../ports/OptionalObservationProviders.js";
import type { CommandProviderLaunchFailures } from "./reverse/ReverseEngineeringService.js";

export const OPTIONAL_AVAILABILITY_FEATURES = [
  "packetCaptureEnabled",
  "signalRecordingEnabled",
  "wasmArtifactEnabled",
  "evmInterfaceEnabled",
  "recordedCrashEnabled",
  "binaryLayoutEnabled",
  "firmwareInspectionEnabled",
  "firmwareExtractionEnabled",
  "javascriptRecoveryEnabled",
  "webModuleResolutionEnabled",
  "browserObservationEnabled",
  "browserScenarioEnabled",
  "electronObservationEnabled",
  "electronAutomationEnabled",
  "v8InspectorObservationEnabled",
] as const;
export type OptionalAvailabilityFeature =
  (typeof OPTIONAL_AVAILABILITY_FEATURES)[number];
export type OptionalAvailabilityFeatures = Readonly<
  Partial<Record<OptionalAvailabilityFeature, boolean>>
>;

export type AvailabilityPolicy = OptionalAvailabilityFeatures & {
  readonly hostUnsupported?: Readonly<
    Partial<Record<HostRestrictedFeature, boolean>>
  >;
  readonly evmLimiterAvailability?: ProviderAvailability;
  readonly processCaptureEnabled: boolean;
  readonly processCaptureHostRemediation?: string;
  readonly ownedProcessAvailability?: ProviderAvailability;
  readonly processCapturePtyFailure?: string;
  readonly optionalProviderLoadFailures?: OptionalProviderLoadFailures;
  readonly commandProviderFailures?: CommandProviderLaunchFailures;
  readonly androidAnalysisAvailability?: ProviderAvailability;
  readonly adbAnalysisAvailability?: ProviderAvailability;
  readonly apktoolAnalysisAvailability?: ProviderAvailability;
  readonly jebAnalysisAvailability?: JebAnalysisAvailability;
  readonly jvmAnalysisAvailability?: ProviderAvailability;
};

export interface CapabilityAvailabilityFacts {
  readonly probes?: Partial<CapabilityAvailabilityProbes>;
  readonly observeProviderLoadFailures?: () => OptionalProviderLoadFailures;
  readonly observeCommandProviderFailures?: () => CommandProviderLaunchFailures;
  readonly observeOptionalFeatures?: () => OptionalAvailabilityFeatures;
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
  readonly evmLimiterAvailability?: (
    signal: AbortSignal,
  ) => Promise<ProviderAvailability | undefined>;
}
