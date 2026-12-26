import { windowsNativeHostSupported } from "../domain/windowsNativeArtifactHost.js";
import { HOST_PLATFORM, type HostPlatform } from "../platform/HostPlatform.js";
import { readFileSync } from "node:fs";

import { z } from "zod";

import { PACKAGE_METADATA } from "../generatedPackageMetadata.js";
import {
  WINDOWS_NATIVE_ARTIFACT,
  type WindowsNativeManifest,
  parseWindowsNativeManifest,
  validateWindowsNativeArtifact,
} from "../domain/windowsNativeArtifact.js";
import { RuntimeControlUnavailableError } from "../domain/runtimeControlUnavailableError.js";
import { errorMessage } from "../kernel/errorMessage.js";
import { isRecord } from "../kernel/isRecord.js";
import {
  WindowsNativeProjectionError,
  projectWindowsNativeArtifact,
} from "./WindowsNativeProjection.js";

export const windowsHandleSchema = z.custom<object>((value): value is object =>
  isRecord(value),
);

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
  architecture: z.literal(WINDOWS_NATIVE_ARTIFACT.architecture),
  filesystem: windowsFileIdentitySchema,
  privateDacl: z.literal(true),
  privateBridgeDescriptorAccess: z.literal(true),
  atomicJobAssignment: z.literal(true),
  killOnOwnerClose: z.literal(true),
  protocolStdin: z.boolean().optional(),
  jobMemoryLimit: z.literal(true).optional(),
  runtimeWriteTransient: z.literal(true).optional(),
  processSample: z.literal(true).optional(),
  configPathOwnership: z.literal(true).optional(),
  nativeUi: z.literal(true).optional(),
  loadedImageBinding: z.literal(true).optional(),
  runtimeKeepFiles: z.literal(true).optional(),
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

export interface WindowsNativeImageIdentity {
  readonly volumeSerial: string;
  readonly fileId: string;
}

export interface WindowsNativeAuthority {
  readonly call: NativeCall;
  readonly imagePath: string;
  readonly imageIdentity: WindowsNativeImageIdentity;
  readonly inspection: z.infer<typeof inspectionSchema>;
}

export type WindowsNativeLoadResult =
  | { readonly available: true; readonly authority: WindowsNativeAuthority }
  | {
      readonly available: false;
      readonly reason: string;
      readonly failureStage:
        | "host"
        | "artifact"
        | "projection"
        | "load"
        | "self-test"
        | "inspection";
      readonly retryable?: true;
    };

export interface WindowsNativeLoadHost {
  readonly platform: NodeJS.Platform;
  readonly architecture: string;
  readonly nodeApiVersion: string | undefined;
  readonly packageVersion: string;
  readManifest(): unknown;
  readArtifact(): Buffer;
  projectArtifact(artifact: Buffer): string;
  loadArtifact(imagePath: string): unknown;
}

const missingWindowsNativeFileReason = (file: string): string =>
  `Missing packaged Windows native file native/windows/build/${file} (ENOENT). Restore both native/windows/build/manifest.json and native/windows/build/rea-windows-x64.node from the rea-agents@${PACKAGE_METADATA.version} tarball only when this checkout matches that published release's native contract. Matching package version alone is insufficient; otherwise build them from this exact source checkout using native/windows/README.md. No native artifact was loaded.`;

export const WINDOWS_NATIVE_LOAD_REFUSED_REMEDIATION =
  "The file matched the package manifest, so restoring or reinstalling it will not help. If Windows reports that an Application Control policy blocked the file, Smart App Control or an App Control for Business policy refused it. Windows native controls, which Ghidra and JADX need on Windows, stay unavailable; rea setup can still register clients. Run REA on a host whose policy allows this file, or ask the REA maintainers about a signed build.";

const WINDOWS_NATIVE_PROJECTION_REMEDIATION =
  "REA keeps a private copy of its Windows helper in the per-user folder ~/.rea/cache/native/windows and refuses to use it unless only your account and SYSTEM can reach it. This can fail when Windows PowerShell is missing or blocked by policy (Constrained Language Mode or AppLocker), when your user profile is not on a local NTFS or ReFS drive, or when the profile folder was moved through a junction or symbolic link. Fix the one that applies, then run rea doctor again. Deleting ~/.rea/cache/native is safe; REA recreates it.";

export type WindowsNativeFailureStage = Exclude<
  WindowsNativeLoadResult,
  { available: true }
>["failureStage"];

export const windowsNativeFailureRemediation = (
  failureStage: WindowsNativeFailureStage,
): string =>
  failureStage === "host"
    ? "Use a Windows x64 host and a supported Node.js runtime with Node-API 8 or newer."
    : failureStage === "load"
      ? WINDOWS_NATIVE_LOAD_REFUSED_REMEDIATION
      : failureStage === "projection"
        ? WINDOWS_NATIVE_PROJECTION_REMEDIATION
        : failureStage === "artifact"
          ? "Use the matching published Windows x64 REA package. Restore native/windows/build/manifest.json and native/windows/build/rea-windows-x64.node from a same-version rea-agents tarball only for its corresponding release source. Matching package version alone is insufficient for an unreleased checkout; otherwise build them from this exact source checkout using native/windows/README.md. The loader checks version, ABI, architecture, and digest before granting authority; no download or install is performed automatically."
          : failureStage === "inspection"
            ? "Install the matching Windows x64 REA package; its native inspection must prove every required security control."
            : "Inspect the preserved native self-test error. Check that the process has a writable local NTFS/ReFS temporary directory and that its filesystem, DACL, Job Object, and cleanup operations are permitted. Resolve the reported constraint, then rerun rea doctor; reinstalling Ghidra or Java cannot fix this self-test.";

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

class MissingWindowsNativeFileError extends Error {}

const readPackagedWindowsNativeFile = <T>(file: string, read: () => T): T => {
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
        missingWindowsNativeFileReason(file),
        { cause },
      );
    throw cause;
  }
};

const openedImageSchema = windowsFileIdentitySchema.extend({
  handle: windowsHandleSchema,
});

const verifyLoadedImage = (
  call: NativeCall,
  imagePath: string,
  manifest: WindowsNativeManifest,
): WindowsNativeImageIdentity => {
  const loaded = windowsFileIdentitySchema.parse(
    call("loaded_image_verify", [imagePath]),
  );
  const image = openedImageSchema.parse(call("open", [imagePath]));
  let bytes: Buffer;
  try {
    if (
      image.volumeSerial !== loaded.volumeSerial ||
      image.fileId !== loaded.fileId
    )
      throw new Error("The opened native image is not the loaded image");
    const chunks: Buffer[] = [];
    let offset = 0;
    while (offset < image.size) {
      const chunk = z
        .instanceof(Buffer)
        .parse(call("read", [image.handle, offset, 65_536]));
      if (chunk.length === 0) break;
      chunks.push(chunk);
      offset += chunk.length;
    }
    bytes = Buffer.concat(chunks);
  } finally {
    call("close", [image.handle]);
  }
  const valid = validateWindowsNativeArtifact(manifest, bytes);
  if (!valid.ok) throw valid.error;
  return { volumeSerial: loaded.volumeSerial, fileId: loaded.fileId };
};

const dlopened = new Map<string, unknown>();

const dlopenOnce = (imagePath: string): unknown => {
  if (!dlopened.has(imagePath)) {
    const module = { exports: {} };
    process.dlopen(module, imagePath);
    dlopened.set(imagePath, module.exports);
  }
  return dlopened.get(imagePath);
};

export const loadWindowsNativeAuthority = (
  host: WindowsNativeLoadHost,
): WindowsNativeLoadResult => {
  if (!windowsNativeHostSupported(host))
    return {
      available: false,
      failureStage: "host",
      reason: "REA Windows native controls require a Windows x64 host.",
    };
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
      readPackagedWindowsNativeFile("manifest.json", () => host.readManifest()),
      host.packageVersion,
    );
    if (!manifest.ok) throw manifest.error;
    const artifact = readPackagedWindowsNativeFile(
      WINDOWS_NATIVE_ARTIFACT.artifact,
      () => host.readArtifact(),
    );
    const valid = validateWindowsNativeArtifact(manifest.value, artifact);
    if (!valid.ok) throw valid.error;
    let imagePath: string;
    try {
      imagePath = host.projectArtifact(artifact);
    } catch (cause: unknown) {
      if (!(cause instanceof WindowsNativeProjectionError)) throw cause;
      return {
        available: false,
        failureStage: "projection",
        ...(cause.retryable ? { retryable: true as const } : {}),
        reason: `REA Windows native controls are unavailable: ${cause.message}`,
      };
    }
    let loadedModule: unknown;
    try {
      loadedModule = host.loadArtifact(imagePath);
    } catch (cause: unknown) {
      return {
        available: false,
        failureStage: "load",
        reason: `REA Windows native controls are unavailable: Windows refused to load the verified native image ${imagePath}: ${errorMessage(cause)} ${WINDOWS_NATIVE_LOAD_REFUSED_REMEDIATION}`,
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
    let imageIdentity: WindowsNativeImageIdentity;
    try {
      if (inspection.loadedImageBinding !== true)
        throw new Error("loadedImageBinding is required");
      imageIdentity = verifyLoadedImage(
        binding.call,
        imagePath,
        manifest.value,
      );
    } catch (cause: unknown) {
      return {
        available: false,
        failureStage: "inspection",
        reason: `REA Windows native loaded image is not the validated artifact (retained projection ${imagePath}): ${errorMessage(cause)}`,
      };
    }
    return {
      available: true,
      authority: { call: binding.call, imagePath, imageIdentity, inspection },
    };
  } catch (cause: unknown) {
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
    readArtifact: () =>
      readFileSync(
        new URL(
          "../../native/windows/build/rea-windows-x64.node",
          import.meta.url,
        ),
      ),
    projectArtifact: (artifact) => projectWindowsNativeArtifact(artifact),
    loadArtifact: dlopenOnce,
  });

export const createWindowsNativeAuthorityCache = (
  load: (host: HostPlatform) => WindowsNativeLoadResult,
) => {
  let cached: WindowsNativeLoadResult | undefined;
  return (host: HostPlatform = HOST_PLATFORM): WindowsNativeLoadResult => {
    if (host !== HOST_PLATFORM) return load(host);
    if (cached === undefined || (!cached.available && cached.retryable))
      cached = load(host);
    return cached;
  };
};

export const systemWindowsNativeAuthority = createWindowsNativeAuthorityCache(
  loadPackagedWindowsNativeAuthority,
);

export const requireWindowsNativeAuthority = (): WindowsNativeAuthority => {
  const loaded = systemWindowsNativeAuthority();
  if (!loaded.available)
    throw new WindowsNativeAuthorityUnavailableError(loaded);
  return loaded.authority;
};
