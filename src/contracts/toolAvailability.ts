/** Optional integrations whose verified hosts exclude some platforms. */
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
  "lldbDebugger",
] as const;
export type HostRestrictedFeature = (typeof HOST_RESTRICTED_FEATURES)[number];

/**
 * What a tool needs before it can run, declared with its contract and
 * interpreted once by the capability inventory.
 *
 * - `"standalone"`: a built-in workflow over caller-selected input. It needs
 *   no optional provider, deep-analysis provider or host integration, so it
 *   is always available.
 * - `"active-target"`: the tool acts on the target opened by open_binary and
 *   dispatches through the binary-analysis session, so it needs one open
 *   before it can run. Its provider family still decides the rest.
 * - `{ host }`: an optional integration that the host must support and the
 *   operator must configure; the inventory owns each feature's configuration
 *   flag and remediation.
 *
 * A contract without a declaration takes its availability from its provider
 * family or a named rule in the inventory, and needs no open target.
 */
export type ToolAvailabilityDeclaration =
  | "standalone"
  | "active-target"
  | { readonly host: HostRestrictedFeature };

/**
 * The advertised statement of an `"active-target"` prerequisite. It is on
 * each such tool's description, not only in server instructions, so it
 * reaches clients that drop instructions or load one tool at a time.
 */
export const ACTIVE_TARGET_PREREQUISITE =
  "Needs an open target: call open_binary first.";

/** A tool's advertised description, ending with its declared prerequisite. */
export const describeToolPrerequisite = (
  description: string,
  availability: ToolAvailabilityDeclaration | undefined,
): string =>
  availability === "active-target"
    ? `${description} ${ACTIVE_TARGET_PREREQUISITE}`
    : description;
