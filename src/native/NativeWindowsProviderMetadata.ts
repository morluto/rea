import { NATIVE_WINDOWS_TOOL_CONTRACTS } from "../contracts/native/nativeToolContracts.js";
import type { TargetApplicability } from "../domain/targetApplicability.js";
import type { CapabilityDescriptor } from "../ports/AnalysisProvider.js";
import { NATIVE_WINDOWS_PROVIDER_IDENTITY } from "./NativeWindowsProviderIdentity.js";

const WINDOWS_PROCESS_TARGET_APPLICABILITY: TargetApplicability = Object.freeze(
  {
    kinds: Object.freeze(["executable"] as const),
    formats: Object.freeze(["pe"] as const),
    reason:
      "Windows read-only process sampling requires an active PE executable target.",
  },
);

/** Declare Windows-only read-only runtime sampling coverage without loading native controls. */
export const nativeWindowsCapabilities = (
  platform: NodeJS.Platform,
): readonly CapabilityDescriptor[] => {
  const supported = platform === "win32";
  const limitations = Object.freeze([
    "Windows read-only process sampling requires Windows x64 or arm64 with the bundled native controls (processSample support) and matching user privileges for the selected PID.",
  ]);
  return Object.freeze(
    NATIVE_WINDOWS_TOOL_CONTRACTS.map((contract): CapabilityDescriptor => {
      const availability = supported
        ? ({ available: true, reason: null } as const)
        : ({
            available: false,
            availabilityCode: "unsupported_host",
            reason: "Windows read-only process sampling requires Windows.",
          } as const);
      return Object.freeze({
        provider: NATIVE_WINDOWS_PROVIDER_IDENTITY,
        operation: contract.name,
        ...(supported
          ? { targetApplicability: WINDOWS_PROCESS_TARGET_APPLICABILITY }
          : {}),
        ...availability,
        effects: Object.freeze({
          mutatesArtifact: false,
          launchesProcess: supported,
          mayShowUi: false,
          mayAccessNetwork: false,
          mayWriteFilesystem: false,
          changesPermissions: false,
          requiresRoot: false,
        }),
        limitations,
      });
    }),
  );
};
