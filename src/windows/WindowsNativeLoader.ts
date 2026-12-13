import { HOST_PLATFORM, type HostPlatform } from "../platform/HostPlatform.js";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

import { z } from "zod";

import { PACKAGE_METADATA } from "../generatedPackageMetadata.js";
import {
  WINDOWS_NATIVE_ARTIFACT,
  WINDOWS_NATIVE_TARGETS,
  parseWindowsNativeManifest,
  validateWindowsNativeArtifact,
  windowsNativeArtifactRelativePath,
  type WindowsNativeArchitecture,
} from "../domain/windowsNativeArtifact.js";
import { RuntimeControlUnavailableError } from "../domain/runtimeControlUnavailableError.js";
import { errorMessage } from "../kernel/errorMessage.js";
import { isRecord } from "../kernel/isRecord.js";

/** A native resource remains opaque until the addon validates its object tag. */
export const windowsHandleSchema = z.custom<object>((value): value is object =>
  isRecord(value),
);

/** Observed identity of an opened local NTFS or ReFS object. */
export const windowsFileIdentitySchema = z.strictObject({
  requestedPath: z.string(),
  finalPath: z.string(),
  filesystem: z.enum(["NTFS", "ReFS"]),
  volumeSerial: z.string().regex(/^[a-f0-9]{16}$/u),
  fileId: z.string().regex(/^[a-f0-9]{32}$/u),
  size: z.int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  directory: z.boolean(),
});

const inspectionSchema = z.strictObject({
  abiVersion: z.literal(WINDOWS_NATIVE_ARTIFACT.abiVersion),
  nodeApiVersion: z.literal(WINDOWS_NATIVE_ARTIFACT.nodeApiVersion),
  architecture: z.enum(["x64", "arm64"]),
  filesystem: windowsFileIdentitySchema,
  privateDacl: z.literal(true),
  privateBridgeDescriptorAccess: z.literal(true),
  atomicJobAssignment: z.literal(true),
  killOnOwnerClose: z.literal(true),
  protocolStdin: z.boolean().optional(),
  /** Absent from artifacts built before owned Job Object commit limits. */
  jobMemoryLimit: z.literal(true).optional(),
  /** Absent from artifacts built before transient private-runtime writes. */
  runtimeWriteTransient: z.literal(true).optional(),
  /** Absent from artifacts built before Windows read-only process sampling. */
  processSample: z.literal(true).optional(),
  /** Absent from artifacts built before Windows native UI observation, or hosts where UIA/WIC could not initialize. */
  nativeUi: z.literal(true).optional(),
});

type NativeCall = (
  operation: string,
  arguments_: readonly unknown[],
) => unknown;
const bindingSchema = z.strictObject({
  call: z.custom<NativeCall>(
    (value): value is NativeCall => typeof value === "function",
  ),
});

/** Validated native operations and the observations establishing readiness. */
export interface WindowsNativeAuthority {
  readonly call: NativeCall;
  readonly inspection: z.infer<typeof inspectionSchema>;
}

/** Availability of the bundled native implementation, including load failures. */
export type WindowsNativeLoadResult =
  | { readonly available: true; readonly authority: WindowsNativeAuthority }
  | {
      readonly available: false;
      readonly reason: string;
      readonly failureStage:
        | "host"
        | "artifact"
        | "load"
        | "self-test"
        | "inspection";
      /** Only a failed native invocation can recover on a later query. */
      readonly retryable?: true;
    };

/** Trusted package reads and module loading, replaceable in loader tests. */
export interface WindowsNativeLoadHost {
  readonly platform: NodeJS.Platform;
  readonly architecture: string;
  readonly nodeApiVersion: string | undefined;
  readonly packageVersion: string;
  readManifest(): unknown;
  readArtifact(artifact: string): Buffer;
  loadArtifact(artifact: string): unknown;
}

const isWindowsNativeArchitecture = (
  architecture: string,
): architecture is WindowsNativeArchitecture =>
  Object.hasOwn(WINDOWS_NATIVE_TARGETS, architecture);

const resolvedWindowsNativeArchitecture = (
  architecture?: string,
): WindowsNativeArchitecture => {
  const candidate =
    architecture ??
    (HOST_PLATFORM.platform === "win32"
      ? HOST_PLATFORM.architecture
      : WINDOWS_NATIVE_ARTIFACT.architecture);
  return isWindowsNativeArchitecture(candidate)
    ? candidate
    : WINDOWS_NATIVE_ARTIFACT.architecture;
};

/** Package-relative addon path for a validated authority or the current Windows host. */
export const windowsNativeArtifactPath = (
  architecture?: WindowsNativeArchitecture,
): string =>
  windowsNativeArtifactRelativePath(
    resolvedWindowsNativeArchitecture(architecture),
  );

/** Absolute path to the packaged addon for a validated authority or the current Windows host. */
export const windowsNativeAddonPath = (
  architecture?: WindowsNativeArchitecture,
): string =>
  fileURLToPath(
    new URL(
      `../../${windowsNativeArtifactPath(architecture)}`,
      import.meta.url,
    ),
  );

/** Name the host's own artifact, so arm64 recovery does not point at x64. */
const missingWindowsNativeFileReason = (
  file: string,
  artifact: string,
): string =>
  `Missing packaged Windows native file native/windows/build/${file} (ENOENT). Restore both native/windows/build/manifest.json and native/windows/build/${artifact} from the rea-agents@${PACKAGE_METADATA.version} tarball only when this checkout matches that published release's native contract. Matching package version alone is insufficient; otherwise build them from this exact source checkout using native/windows/README.md. No native artifact was loaded.`;

/** Recovery when Windows refuses to load the verified artifact, for example by code-integrity policy. */
export const WINDOWS_NATIVE_LOAD_REFUSED_REMEDIATION =
  "The file matched the package manifest, so restoring or reinstalling it will not help. If Windows reports that an Application Control policy blocked the file, Smart App Control or an App Control for Business policy refused it. Windows native controls, which Ghidra and JADX need on Windows, stay unavailable; rea setup can still register clients. Run REA on a host whose policy allows this file, or ask the REA maintainers about a signed build.";

export type WindowsNativeFailureStage = Exclude<
  WindowsNativeLoadResult,
  { available: true }
>["failureStage"];

/** Stage-specific recovery guidance for an unavailable Windows native authority. */
export const windowsNativeFailureRemediation = (
  failureStage: WindowsNativeFailureStage,
): string =>
  failureStage === "host"
    ? "Use a Windows x64 or arm64 host and a supported Node.js runtime with Node-API 8 or newer."
    : failureStage === "load"
      ? WINDOWS_NATIVE_LOAD_REFUSED_REMEDIATION
      : failureStage === "artifact"
        ? "Use the published REA package whose bundled native artifact matches this Windows host's architecture (rea-windows-x64.node or rea-windows-arm64.node). Restore native/windows/build/manifest.json and that artifact from a same-version rea-agents tarball only for its corresponding release source. Matching package version alone is insufficient for an unreleased checkout; otherwise build them from this exact source checkout using native/windows/README.md. The loader checks version, ABI, architecture, and digest before granting authority; no download or install is performed automatically."
        : failureStage === "inspection"
          ? "Install the REA package whose bundled native artifact matches this Windows host's architecture; its native inspection must prove every required security control."
          : "Inspect the preserved native self-test error. Check that the process has a writable local NTFS/ReFS temporary directory and that its filesystem, DACL, Job Object, and cleanup operations are permitted. Resolve the reported constraint, then rerun rea doctor; reinstalling Ghidra or Java cannot fix this self-test.";

/** Refusal when the Windows native authority cannot be loaded or self-tested before launch. */
export class WindowsNativeAuthorityUnavailableError extends RuntimeControlUnavailableError {
  readonly code = "windows-native-authority-unavailable";
  readonly failureStage: WindowsNativeFailureStage;

  constructor(loaded: Exclude<WindowsNativeLoadResult, { available: true }>) {
    super(loaded.reason, {
      retryable: loaded.retryable === true,
      remediationAction: windowsNativeFailureRemediation(loaded.failureStage),
    });
    this.name = "WindowsNativeAuthorityUnavailableError";
    this.failureStage = loaded.failureStage;
  }
}

/** A packaged native file is absent; its reason already carries the recovery. */
class MissingWindowsNativeFileError extends Error {}

const readPackagedWindowsNativeFile = <T>(
  file: string,
  artifact: string,
  read: () => T,
): T => {
  try {
    return read();
  } catch (cause: unknown) {
    if (
      typeof cause === "object" &&
      cause !== null &&
      "code" in cause &&
      cause.code === "ENOENT"
    )
      throw new MissingWindowsNativeFileError(
        missingWindowsNativeFileReason(file, artifact),
        { cause },
      );
    throw cause;
  }
};

/** Validate compatibility and artifact identity before invoking the native addon. */
export const loadWindowsNativeAuthority = (
  host: WindowsNativeLoadHost,
): WindowsNativeLoadResult => {
  const architecture = host.architecture;
  if (host.platform !== "win32" || !isWindowsNativeArchitecture(architecture))
    return {
      available: false,
      failureStage: "host",
      reason:
        "REA Windows native controls require a Windows x64 or arm64 host.",
    };
  const target = WINDOWS_NATIVE_TARGETS[architecture];
  const nodeApiVersion = Number(host.nodeApiVersion);
  if (
    !Number.isSafeInteger(nodeApiVersion) ||
    nodeApiVersion < WINDOWS_NATIVE_ARTIFACT.nodeApiVersion
  )
    return {
      available: false,
      failureStage: "host",
      reason: "REA Windows native controls require Node-API 8 or newer.",
    };
  try {
    const manifest = parseWindowsNativeManifest(
      readPackagedWindowsNativeFile("manifest.json", target.artifact, () =>
        host.readManifest(),
      ),
      host.packageVersion,
      architecture,
    );
    if (!manifest.ok) throw manifest.error;
    const artifact = readPackagedWindowsNativeFile(
      target.artifact,
      target.artifact,
      () => host.readArtifact(target.artifact),
    );
    const valid = validateWindowsNativeArtifact(manifest.value, artifact);
    if (!valid.ok) throw valid.error;
    let loadedModule: unknown;
    try {
      loadedModule = host.loadArtifact(target.artifact);
    } catch (cause: unknown) {
      return {
        available: false,
        failureStage: "load",
        reason: `REA Windows native controls are unavailable: Windows refused to load the verified native/windows/build/${target.artifact}: ${errorMessage(cause)} ${WINDOWS_NATIVE_LOAD_REFUSED_REMEDIATION}`,
      };
    }
    const binding = bindingSchema.parse(loadedModule);
    let observed: unknown;
    try {
      observed = binding.call("inspect", []);
    } catch (cause: unknown) {
      return {
        available: false,
        failureStage: "self-test",
        retryable: true,
        reason: `REA Windows native self-test failed: ${errorMessage(cause)}`,
      };
    }
    const parsed = inspectionSchema.safeParse(observed);
    if (!parsed.success)
      return {
        available: false,
        failureStage: "inspection",
        reason: `REA Windows native inspection is invalid: ${parsed.error.message}`,
      };
    const inspection = parsed.data;
    if (inspection.architecture !== architecture)
      return {
        available: false,
        failureStage: "inspection",
        reason: `REA Windows native inspection reports ${inspection.architecture} on this ${architecture} host`,
      };
    return { available: true, authority: { call: binding.call, inspection } };
  } catch (cause: unknown) {
    // Every artifact-stage refusal except the missing-file refusal (whose
    // reason already carries its recovery) is fixed only by replacing the
    // pair, so it carries that recovery; callers that print only the reason
    // still name the fix.
    const recovery =
      cause instanceof MissingWindowsNativeFileError
        ? ""
        : `. ${windowsNativeFailureRemediation("artifact")}`;
    return {
      available: false,
      failureStage: "artifact",
      reason: `REA Windows native controls are unavailable: ${errorMessage(cause)}${recovery}`,
    };
  }
};

let cached: WindowsNativeLoadResult | undefined;

const loadPackagedWindowsNativeAuthority = ({
  platform,
  architecture,
}: HostPlatform): WindowsNativeLoadResult =>
  loadWindowsNativeAuthority({
    platform,
    architecture,
    nodeApiVersion: process.versions.napi,
    packageVersion: PACKAGE_METADATA.version,
    readManifest: () => {
      const encoded = readFileSync(
        new URL("../../native/windows/build/manifest.json", import.meta.url),
        "utf8",
      );
      const value: unknown = JSON.parse(encoded);
      return value;
    },
    readArtifact: (artifact) =>
      readFileSync(
        new URL(`../../native/windows/build/${artifact}`, import.meta.url),
      ),
    loadArtifact: (artifact) => {
      const value: unknown = createRequire(import.meta.url)(
        fileURLToPath(
          new URL(`../../native/windows/build/${artifact}`, import.meta.url),
        ),
      );
      return value;
    },
  });

/**
 * Cache stable admission; let a later query retry failed owned inspection.
 * Only this host's result is cached: another host's admission rules are a
 * test seam and load the packaged artifact uncached.
 */
export const systemWindowsNativeAuthority = (
  host: HostPlatform = HOST_PLATFORM,
): WindowsNativeLoadResult => {
  if (host !== HOST_PLATFORM) return loadPackagedWindowsNativeAuthority(host);
  if (cached?.available === false && cached.retryable === true)
    cached = undefined;
  cached ??= loadPackagedWindowsNativeAuthority(host);
  return cached;
};

/** Require the verified backend when an operation depends on native authority. */
export const requireWindowsNativeAuthority = (): WindowsNativeAuthority => {
  const loaded = systemWindowsNativeAuthority();
  if (!loaded.available)
    throw new WindowsNativeAuthorityUnavailableError(loaded);
  return loaded.authority;
};
