import { windowsNativeHostSupported } from "../domain/windowsNativeArtifactHost.js";
import type { HostPlatform } from "../platform/HostPlatform.js";
import { isExecutableFileSync } from "../filesystem/regularFileProbe.js";

import { homeDirectoryFromEnvironment } from "../config/homeDirectory.js";

import {
  linuxHopperLauncherCandidates,
  REA_MANAGED_LINUX_HOPPER_LAUNCHER,
} from "./LinuxHopperPaths.js";
import {
  localMacHopperRenamedLauncherCandidates,
  MAC_HOPPER_SYSTEM_LAUNCHER,
  macHopperCanonicalLauncherCandidates,
} from "./MacHopperPaths.js";

export interface HopperLauncherDiscovery {
  readonly candidates: readonly string[];
  readonly stopsAtUnresolvedHome?: true;
  readonly probesMacApplicationBundles: boolean;
  readonly fallback: string;
}

export const hopperHostSupported = (platform: NodeJS.Platform): boolean =>
  platform === "darwin" || platform === "linux";

export const unsupportedHopperHostAdvice = (host: HostPlatform) => ({
  reason: `Hopper does not run on ${host.platform === "win32" ? "Windows" : host.platform}, so setup cannot install it.`,
  alternative: windowsNativeHostSupported(host)
    ? "For native analysis, set GHIDRA_INSTALL_DIR to your Ghidra folder or set up IDA"
    : "For native analysis, use REA on a supported Linux, macOS, or Windows x64 computer",
});

export const hopperLauncherDiscovery = (
  platform: NodeJS.Platform,
  homeDirectory: string | undefined,
): HopperLauncherDiscovery => {
  const completeness =
    homeDirectory === undefined
      ? ({ stopsAtUnresolvedHome: true } as const)
      : {};
  if (platform === "darwin")
    return {
      candidates: macHopperCanonicalLauncherCandidates(homeDirectory),
      ...completeness,
      probesMacApplicationBundles: true,
      fallback: MAC_HOPPER_SYSTEM_LAUNCHER,
    };
  if (platform === "linux")
    return {
      candidates: linuxHopperLauncherCandidates(homeDirectory),
      ...completeness,
      probesMacApplicationBundles: false,
      fallback: REA_MANAGED_LINUX_HOPPER_LAUNCHER,
    };
  return {
    candidates: [],
    probesMacApplicationBundles: false,
    fallback: MAC_HOPPER_SYSTEM_LAUNCHER,
  };
};

export const defaultHopperLauncherPath = (
  platform: NodeJS.Platform,
  homeDirectory: string,
  executable: (path: string) => boolean = isExecutableFileSync,
): string => {
  const discovery = hopperLauncherDiscovery(platform, homeDirectory);
  for (const candidate of discovery.candidates)
    if (executable(candidate)) return candidate;
  if (discovery.probesMacApplicationBundles)
    for (const candidate of localMacHopperRenamedLauncherCandidates(
      homeDirectory,
    ))
      if (executable(candidate)) return candidate;
  return discovery.fallback;
};

export const selectedHopperLauncherPath = (
  configured: string | undefined,
  platform: NodeJS.Platform,
  environment: Readonly<NodeJS.ProcessEnv>,
): string =>
  configured ??
  defaultHopperLauncherPath(
    platform,
    homeDirectoryFromEnvironment(environment, platform),
  );
