import {
  parseExecutableHeader,
  readFatArchitectureFamilies,
  type ExecutableMetadata,
} from "../domain/binaryTarget.js";
import {
  isMachOFormat,
  type BinaryArchitecture,
} from "../domain/binaryTargetTypes.js";
import type { GhidraExecutableHeaderProbe } from "./GhidraExecutableHeader.js";

/** Ghidra native tool directory for each supported host platform and architecture. */
export const NATIVE_PLATFORMS: Readonly<
  Partial<
    Record<
      NodeJS.Platform,
      Readonly<Partial<Record<NodeJS.Architecture, string>>>
    >
  >
> = {
  linux: { x64: "linux_x86_64", arm64: "linux_arm_64" },
  darwin: { x64: "mac_x86_64", arm64: "mac_arm_64" },
  win32: { x64: "win_x86_64", arm64: "win_arm_64" },
};

/** Executable format each supported host runs its own Ghidra native tools as. */
const NATIVE_TOOL_FORMATS: Readonly<
  Partial<Record<NodeJS.Platform, ExecutableMetadata["format"]>>
> = {
  linux: "elf",
  darwin: "mach-o",
  win32: "pe",
};

/** Node architecture identifiers as the executable-header parser reports them. */
const NATIVE_ARCHITECTURES: readonly {
  readonly node: NodeJS.Architecture;
  readonly binary: BinaryArchitecture;
}[] = [
  { node: "x64", binary: "x86_64" },
  { node: "ia32", binary: "x86" },
  { node: "arm", binary: "arm" },
  { node: "arm64", binary: "arm64" },
];

/** Compatibility of one present native decompiler with the inspected host. */
export type NativeDecompilerCompatibility =
  | {
      readonly status: "incompatible";
      readonly detail: string;
      readonly remediation: string;
    }
  | { readonly status: "compatible"; readonly detail: string }
  | { readonly status: "unknown"; readonly detail: string };

/**
 * Judge a native decompiler by its own executable header instead of the
 * directory name that admits it.
 *
 * Only a header that positively contradicts the host is `incompatible`. An
 * absent, unreadable, truncated, or unrecognized header stays `unknown`, so a
 * file the other checks already accept is never refused on missing evidence.
 */
export const assessNativeDecompiler = (
  path: string,
  platform: NodeJS.Platform,
  architecture: NodeJS.Architecture,
  probe: GhidraExecutableHeaderProbe | undefined,
): NativeDecompilerCompatibility => {
  const expectedFormat = NATIVE_TOOL_FORMATS[platform];
  const expectedArchitecture = NATIVE_ARCHITECTURES.find(
    ({ node }) => node === architecture,
  )?.binary;
  if (expectedFormat === undefined || expectedArchitecture === undefined)
    return {
      status: "unknown",
      detail: `${path} is executable, but no native tool format is defined for ${platform}/${architecture}`,
    };
  const parsed =
    probe === undefined
      ? undefined
      : parseExecutableHeader(probe.bytes, architecture, probe.size);
  // Slice selection can refuse a FAT table that still proves this host is
  // excluded, such as one declaring only arm64 and arm64e; its validated
  // families decide. A malformed host slice remains an unknown outcome.
  const families =
    probe !== undefined && parsed !== undefined && !parsed.ok
      ? readFatArchitectureFamilies(probe.bytes, probe.size)
      : null;
  const header = parsed?.ok
    ? parsed.value
    : families?.ok &&
        !families.value.some((family) => family === expectedArchitecture)
      ? {
          format: "mach-o-universal" as const,
          architecture: families.value.join("/") || "no supported architecture",
        }
      : undefined;
  if (header === undefined)
    return {
      status: "unknown",
      detail: `${path} is executable, but its executable format for ${platform}/${architecture} could not be established`,
    };
  const observed = `${header.format} ${header.architecture}`;
  const expected = `${expectedFormat} ${expectedArchitecture}`;
  const formatMatches = isMachOFormat(expectedFormat)
    ? isMachOFormat(header.format)
    : header.format === expectedFormat;
  if (formatMatches && header.architecture === expectedArchitecture)
    return {
      status: "compatible",
      detail: `${path} reports ${observed}, which matches ${platform}/${architecture}`,
    };
  const nativeDirectory = NATIVE_PLATFORMS[platform]?.[architecture];
  const executable = platform === "win32" ? "decompile.exe" : "decompile";
  return {
    status: "incompatible",
    detail: `${path} reports ${observed}, but ${platform}/${architecture} requires ${expected}`,
    remediation: `Provide an executable Ghidra/Features/Decompiler/os/${nativeDirectory ?? "<platform>"}/${executable} built for ${expected}, or its build/os equivalent. REA does not build or install native tools.`,
  };
};

/** The published installation guide; the npm package does not ship `docs/`. */
const INSTALLATION_GUIDE =
  "https://github.com/morluto/rea/blob/main/docs/getting-started/installation.md";

/**
 * Where to get a decompiler that official release archives omit. Ghidra's
 * official archives ship native binaries only for Windows and Linux x64; the
 * archive's decompiler source builds the others.
 */
export const nativeDecompilerBuildHint = (
  platform: NodeJS.Platform,
  architecture: NodeJS.Architecture,
): string =>
  platform === "darwin" && (architecture === "x64" || architecture === "arm64")
    ? ` Official Ghidra release archives include no macOS decompiler; build it from the archive's decompiler source as described in ${INSTALLATION_GUIDE}#${architecture === "arm64" ? "macos-arm64-native-decompiler" : "missing-macos-native-decompiler"}.`
    : platform === "linux" && architecture === "arm64"
      ? ` Official Ghidra release archives include no Linux arm64 decompiler; build Ghidra's native components for this host as described in ${INSTALLATION_GUIDE}#ghidra.`
      : "";

/**
 * Whether a JVM os.name value selects the host platform's native OS directory.
 * Unknown values never align with the validated host directory; admission
 * must not treat them as matching.
 */
export const jvmOsNameMatchesPlatform = (
  platform: NodeJS.Platform,
  osName: string,
): boolean => {
  const normalized = osName.toLowerCase();
  if (platform === "win32") return normalized.startsWith("windows");
  if (platform === "darwin")
    return normalized.startsWith("mac") || normalized.startsWith("darwin");
  if (platform === "linux") return normalized.startsWith("linux");
  return false;
};

/**
 * Map a JVM os.arch value to the Ghidra native directory that JVM selects.
 * Unknown values stay unknown; admission must not treat them as aligned with
 * the validated host directory.
 */
export const jvmOsArchNativeDirectory = (
  platform: NodeJS.Platform,
  osArch: string | undefined,
): string | undefined => {
  if (osArch === undefined) return undefined;
  const normalized = osArch.toLowerCase();
  const node: NodeJS.Architecture | undefined =
    normalized === "x86_64" || normalized === "amd64" || normalized === "x64"
      ? "x64"
      : normalized === "aarch64" || normalized === "arm64"
        ? "arm64"
        : undefined;
  return node === undefined ? undefined : NATIVE_PLATFORMS[platform]?.[node];
};
