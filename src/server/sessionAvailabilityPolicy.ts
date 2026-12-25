import { processCaptureHostRefusal } from "../process/capture/ProcessCaptureCapability.js";
import type { AvailabilityPolicy } from "../application/CapabilityInventory.js";
import {
  HOST_RESTRICTED_FEATURES,
  type HostRestrictedFeature,
} from "../contracts/toolAvailability.js";
import type { CapabilityAvailabilityFacts } from "../application/CapabilityAvailability.js";

const combineHostUnsupported = (
  configured: AvailabilityPolicy["hostUnsupported"],
  observed: NonNullable<AvailabilityPolicy["hostUnsupported"]>,
): Partial<Record<HostRestrictedFeature, boolean>> => {
  const combined: Partial<Record<HostRestrictedFeature, boolean>> = {};
  for (const feature of HOST_RESTRICTED_FEATURES)
    if (configured?.[feature] === true || observed[feature] === true)
      combined[feature] = true;
  return combined;
};

export const sessionAvailabilityPolicy = (
  configured: (() => AvailabilityPolicy) | undefined,
  defaults: CapabilityAvailabilityFacts,
  platform: NodeJS.Platform,
): (() => AvailabilityPolicy) => {
  const captureRefusal = processCaptureHostRefusal(platform);
  const policy =
    configured ??
    (() => {
      const features = {
        ...defaults.optionalFeatures,
        ...defaults.observeOptionalFeatures?.(),
      };
      return {
        packetCaptureEnabled: features.packetCaptureEnabled ?? false,
        signalRecordingEnabled: features.signalRecordingEnabled ?? false,
        wasmArtifactEnabled: features.wasmArtifactEnabled ?? false,
        evmInterfaceEnabled: features.evmInterfaceEnabled ?? false,
        processCaptureEnabled: true,
        recordedCrashEnabled: features.recordedCrashEnabled ?? false,
        binaryLayoutEnabled: features.binaryLayoutEnabled ?? false,
        firmwareInspectionEnabled: features.firmwareInspectionEnabled ?? false,
        firmwareExtractionEnabled: features.firmwareExtractionEnabled ?? false,
        harmonyAbcEnabled: features.harmonyAbcEnabled ?? false,
        javascriptRecoveryEnabled: features.javascriptRecoveryEnabled ?? false,
        webModuleResolutionEnabled:
          features.webModuleResolutionEnabled ?? false,
        browserObservationEnabled: features.browserObservationEnabled ?? false,
        browserScenarioEnabled: features.browserScenarioEnabled ?? false,
        electronObservationEnabled:
          features.electronObservationEnabled ?? false,
        electronAutomationEnabled: features.electronAutomationEnabled ?? false,
        v8InspectorObservationEnabled:
          features.v8InspectorObservationEnabled ?? false,
      };
    });
  return () => {
    const value: AvailabilityPolicy = policy();
    return {
      ...value,
      processCaptureEnabled:
        captureRefusal === undefined && value.processCaptureEnabled,
      ...(captureRefusal === undefined
        ? {}
        : {
            processCaptureHostRemediation:
              captureRefusal.remediationAction ?? captureRefusal.reason,
          }),
      ...(defaults.optionalProviderLoadFailures === undefined
        ? {}
        : {
            optionalProviderLoadFailures: defaults.optionalProviderLoadFailures,
          }),
      ...(defaults.commandProviderFailures === undefined
        ? {}
        : {
            commandProviderFailures: defaults.commandProviderFailures,
          }),
      ...(defaults.hostUnsupported === undefined
        ? {}
        : {
            hostUnsupported: combineHostUnsupported(
              value.hostUnsupported,
              defaults.hostUnsupported,
            ),
          }),
    };
  };
};
