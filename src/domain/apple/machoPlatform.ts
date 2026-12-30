import { LC } from "./machoLoadCommandCodes.js";

export type MachoVersionMinPlatform = 1 | 2 | 3 | 4;

const MACHO_VERSION_MIN_PLATFORMS: ReadonlyMap<
  number,
  MachoVersionMinPlatform
> = new Map([
  [LC.VERSION_MIN_MACOSX, 1],
  [LC.VERSION_MIN_IPHONEOS, 2],
  [LC.VERSION_MIN_TVOS, 3],
  [LC.VERSION_MIN_WATCHOS, 4],
]);

export const classifyMachoVersionMinCommand = (
  command: number,
  size: number,
):
  | { readonly kind: "exact"; readonly platform: MachoVersionMinPlatform }
  | { readonly kind: "truncated" | "oversized" }
  | null => {
  const platform = MACHO_VERSION_MIN_PLATFORMS.get(command);
  if (platform === undefined) return null;
  if (size === 16) return { kind: "exact", platform };
  return { kind: size < 16 ? "truncated" : "oversized" };
};

/**
 * dyld derives legacy simulator platforms from the CPU type. tvOS uses
 * x86_64 only; iOS and watchOS also recognize i386. Explicit LC_BUILD_VERSION
 * platforms do not use this rule.
 */
export const legacyMachoPlatform = (
  platform: MachoVersionMinPlatform,
  cpuType: number | null,
): number => {
  if (platform === 3) return cpuType === 0x01000007 ? 8 : 3;
  if (cpuType === 7 || cpuType === 0x01000007) {
    if (platform === 2) return 7;
    if (platform === 4) return 9;
  }
  return platform;
};

const PLATFORM_NAMES = new Map<number, string>([
  [1, "MACOS"],
  [2, "IOS"],
  [3, "TVOS"],
  [4, "WATCHOS"],
  [5, "BRIDGEOS"],
  [6, "MACCATALYST"],
  [7, "IOSSIMULATOR"],
  [8, "TVOSSIMULATOR"],
  [9, "WATCHOSSIMULATOR"],
  [10, "DRIVERKIT"],
  [11, "VISIONOS"],
  [12, "VISIONOSSIMULATOR"],
  [13, "FIRMWARE"],
  [14, "SEPOS"],
  [15, "MACOS_EXCLAVECORE"],
  [16, "MACOS_EXCLAVEKIT"],
  [17, "IOS_EXCLAVECORE"],
  [18, "IOS_EXCLAVEKIT"],
  [19, "TVOS_EXCLAVECORE"],
  [20, "TVOS_EXCLAVEKIT"],
  [21, "WATCHOS_EXCLAVECORE"],
  [22, "WATCHOS_EXCLAVEKIT"],
  [23, "VISIONOS_EXCLAVECORE"],
  [24, "VISIONOS_EXCLAVEKIT"],
]);

export const machoPlatformName = (platform: number): string =>
  PLATFORM_NAMES.get(platform) ?? String(platform);
