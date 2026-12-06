import { NATIVE_UI_TOOL_CONTRACTS } from "../contracts/native/nativeToolContracts.js";
import type { CapabilityDescriptor } from "../ports/AnalysisProvider.js";
import { NATIVE_UI_PROVIDER_IDENTITY } from "./NativeUiProviderIdentity.js";

/** Declare cross-platform native UI observation coverage without starting a helper. */
export const nativeUiCapabilities = (
  platform: NodeJS.Platform,
): readonly CapabilityDescriptor[] => {
  const supported = platform === "darwin" || platform === "win32";
  const limitations =
    platform === "win32"
      ? Object.freeze([
          "Windows observation requires the bundled Windows x64 native addon with UI Automation and WIC support.",
        ])
      : platform === "darwin"
        ? Object.freeze([
            "macOS observation requires Xcode command-line tools and Screen Recording / Accessibility permissions as requested.",
          ])
        : Object.freeze([
            "Native UI observation is available on macOS (Mach-O) and Windows (PE).",
          ]);
  return Object.freeze(
    NATIVE_UI_TOOL_CONTRACTS.map((contract): CapabilityDescriptor => {
      const availability = supported
        ? ({ available: true, reason: null } as const)
        : ({
            available: false,
            availabilityCode: "unsupported_host",
            reason: "Native UI observation requires macOS or Windows.",
          } as const);
      return Object.freeze({
        provider: NATIVE_UI_PROVIDER_IDENTITY,
        operation: contract.name,
        ...availability,
        effects: Object.freeze({
          mutatesArtifact: false,
          launchesProcess: platform === "darwin",
          mayShowUi: contract.name === "capture_native_ui_scenario",
          mayAccessNetwork: contract.name === "capture_native_ui_scenario",
          mayWriteFilesystem: contract.effects.writesFilesystem,
          changesPermissions: false,
          requiresRoot: false,
        }),
        limitations,
      });
    }),
  );
};
