import { processCaptureHostRefusal } from "../process/capture/ProcessCaptureCapability.js";
import {
  HOST_RESTRICTED_FEATURES,
  type HostRestrictedFeature,
} from "../contracts/toolAvailability.js";
import {
  OPTIONAL_AVAILABILITY_FEATURES,
  type OptionalAvailabilityFeature,
  type AvailabilityPolicy,
  type CapabilityAvailabilityFacts,
} from "../application/CapabilityAvailability.js";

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
      const enabled: Partial<Record<OptionalAvailabilityFeature, boolean>> = {};
      for (const feature of OPTIONAL_AVAILABILITY_FEATURES)
        enabled[feature] = features[feature] ?? false;
      return { ...enabled, processCaptureEnabled: true };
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
