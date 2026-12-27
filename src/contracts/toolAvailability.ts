export const HOST_RESTRICTED_FEATURES = [
  "packetCapture",
  "pcapCapture",
  "signalRecording",
  "evmInterface",
  "binaryLayout",
  "recordedCrash",
  "firmwareInspection",
  "firmwareExtraction",
  "javascriptRecovery",
  "persistentDebugger",
  "rizinDebugPlatform",
] as const;
export type HostRestrictedFeature = (typeof HOST_RESTRICTED_FEATURES)[number];

export type ToolAvailabilityDeclaration =
  | "standalone"
  | "active-target"
  | { readonly host: HostRestrictedFeature };

export const ACTIVE_TARGET_PREREQUISITE =
  "Needs an open target: call open_binary first.";

export const describeToolPrerequisite = (
  description: string,
  availability: ToolAvailabilityDeclaration | undefined,
): string =>
  availability === "active-target"
    ? `${description} ${ACTIVE_TARGET_PREREQUISITE}`
    : description;
