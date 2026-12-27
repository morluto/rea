import { ANDROID_SUPER_RECOGNITION_BYTES } from "../domain/firmware/androidSuperImage.js";
import { probeUefiFlashImage } from "../uefi/UefiFormatProbe.js";
import { BINARY_TARGET_FORMAT_KINDS } from "../domain/targetFormats.js";
import type { TargetFormatsOfKind } from "../domain/targetFormats.js";
import { HOST_PLATFORM } from "../platform/HostPlatform.js";
import {
  artifactNameForClassification,
  namedArtifactFormat,
} from "../domain/artifactNameSelection.js";
import { mayHaveSourceMapPrefix } from "../domain/sourceMapPrefix.js";
import { createCachedPrefixReader } from "../filesystem/readFileHandleRange.js";
import { hasXarMagic } from "../domain/binaryContainer.js";
import {
  readExecutableMetadata,
  readHandleRange,
  throwIfTargetResolutionCancelled,
} from "./BinaryTargetExecutableProbes.js";
import {
  regularFileCancellation,
  RegularFileCleanupFailure,
  RegularFileCancelled,
  withOwnedRegularFile,
  OwnedRegularFileOperationFailure,
} from "../filesystem/OwnedRegularFile.js";
import {
  regularFileCleanupLeases,
  RetainedRegularFileCleanupFailure,
  retryRegularFileCleanup,
} from "../process/RegularFileRead.js";
import type { AnalysisError } from "../domain/analysisErrorBase.js";
import {
  type AnalysisCleanupLease,
  AnalysisCleanupLeaseGroup,
  type ArtifactResourceScope,
  ArtifactReaderFailure,
} from "../resources/index.js";
import { jsonValueSchema, type JsonValue } from "../domain/jsonValue.js";
import { analysisErrorWithCancellation } from "../domain/analysisErrorCancellation.js";
import { childFailureDiagnostics } from "../domain/analysisErrorProjection.js";
import { constants } from "node:fs";
import { access, realpath, stat, type FileHandle } from "node:fs/promises";
import { extname } from "node:path";

import { BinaryTargetError } from "../domain/configurationErrors.js";
import type { FunctionBoundsSelection } from "../domain/functionBounds.js";
import {
  classifyBinaryTargetFilesystemFailure,
  type TargetFilesystemContext,
  type TargetFilesystemStage,
} from "../domain/binaryTargetFilesystemFailure.js";
import {
  assertStableRegularFileIdentity,
  RegularFileChangedError,
  RegularFileOperationCancelled,
  type StableRegularFileDescriptor,
} from "../filesystem/RegularFile.js";
import { hashStableRegularFileDescriptor } from "../filesystem/StableFileHash.js";
import {
  AnalysisArtifactChangedError,
  AnalysisCancelledError,
  cancelledBy,
  carriedReason,
} from "../domain/analysisErrorCore.js";
import {
  hasIdaDatabaseSignature,
  type AnalysisDatabaseEngine,
} from "../domain/analysisDatabase.js";
import type { BinaryTarget } from "../domain/binaryTargetTypes.js";
import {
  admitDebugCompanion,
  debugCompanionRejectedError,
} from "./DebugCompanionAdmission.js";
import { admitPdbCompanion } from "./PdbCompanionAdmission.js";
import { err, ok, type Result } from "../domain/result.js";
import {
  resolveAppleBundleExecutable,
  type ResolvedAppBundle,
} from "./AppBundleExecutable.js";
import {
  OPENABLE_APPLE_BUNDLE_TYPES_TEXT,
  isUnopenedAppleBundleExtension,
  openableAppleBundleExtension,
} from "../domain/apple/appleBundleTypes.js";
import { validateDosComLength } from "../domain/dosCom.js";
import {
  admitRawBinary,
  rawBinarySelectionError,
  type NativeLoadSelection,
  type RawBinaryAdmission,
  type RawBinaryAdmissionRejection,
} from "../domain/rawBinary.js";
import { admitGamecubeDol } from "../domain/gamecubeDolAdmission.js";
import { DOL_HEADER_SIZE } from "../domain/gamecubeDol.js";
import {
  createXmlPlistSignatureProbe,
  MAX_XML_PLIST_PROBE_BYTES,
} from "../domain/apple/appleArchiveFormat.js";
import {
  hasDiskImageSignature,
  rawDiskImageHeaderTruncation,
} from "../domain/apple/diskImageFormat.js";
import {
  ARTIFACT_LEADING_BYTES,
  ArtifactDocumentProbe,
  type ArtifactDocumentFormat,
} from "../domain/artifactDocument.js";
import { KubernetesAuditEventProbe } from "../domain/linux/kubernetesAuditEventProbe.js";
import {
  isTruncatedQualcommMbnSelection,
  recognizeArtifactFormat,
} from "../domain/artifactFormatRecognition.js";
import { isTruncatedInesSelection } from "../domain/inesContainer.js";
import { amigaHunkPrefixGrowth } from "../domain/amigaHunk.js";
import { isTruncatedRiffXma2Selection } from "../domain/mediaAssetFormats.js";
import { parseGitLfsPointer } from "../domain/gitLfsPointer.js";
import { gzipTarProbePrefixBytes } from "../domain/tarFormat.js";
import {
  ISO9660_DESCRIPTOR_OFFSET,
  ISO9660_SIGNATURE_BYTES,
} from "../domain/iso9660/iso9660Structures.js";
import { DFUSE_SUFFIX_BYTES } from "../domain/firmware/dfuse.js";
import {
  locateEspFlashLayout,
  type EspFlashSelection,
} from "../domain/firmware/espFlashLocation.js";
import { espFlashSelectionError } from "../domain/firmware/espFlashSelection.js";
import { zipDeclaresAndroidPackage } from "../domain/zip/androidPackageDirectory.js";
import {
  ESP8266_IMAGE_HEADER_BYTES,
  admitEsp8266ImageHeader,
} from "../domain/firmware/espImage.js";
import {
  hasTrailingZipArchive,
  zipRootPackageSelection,
} from "../domain/zipPackageFormat.js";

import { claimsExecutableHeader } from "../domain/binaryTarget.js";
import { readJvmClassIdentity } from "../domain/java/jvmClassFile.js";
import type { JvmClassMetadata } from "../domain/formatMetadata/jvmClassMetadata.js";
import {
  absoluteCallerPath,
  windowsShellDrivePath,
} from "../filesystem/callerPath.js";
import { localPathStringSchema } from "../domain/localPath.js";
import { errorMessage } from "../kernel/errorMessage.js";

const XML_PLIST_PROBE_CHUNK_BYTES = 64 * 1024;
const UNRECOGNIZED_FORMAT_REMEDIATION =
  'No supported format recognizes this file; details.leading_bytes holds its first bytes in hex. If it could be a device update, extract_firmware looks for firmware layers anywhere in it, such as a compressed file system, and returns the programs inside. It needs Linux and Unblob. inspect_byte_entropy accepts any file and reports its SHA-256 and entropy, inspect_file_strings lists its printable strings with offsets, and inspect_yara_matches scans it with caller-supplied rules. Open it with format "raw-binary", architecture and entry_point only when it is headerless machine code, such as a firmware or memory image.';

export interface BinaryTargetResolverOptions {
  readonly cwd?: string;
  readonly hostArchitecture?: NodeJS.Architecture;
  readonly targetKind?: BinaryTarget["kind"];
  readonly loadSelection?: NativeLoadSelection;
  readonly dsymPath?: string;
  readonly pdbPath?: string;
  readonly espFlash?: EspFlashSelection;
  readonly functionBounds?: FunctionBoundsSelection;
  readonly signal?: AbortSignal;
  readonly resources?: ArtifactResourceScope;
}

export const parseBinaryTarget = async (
  input: string,
  options: BinaryTargetResolverOptions = {},
): Promise<
  Result<
    BinaryTarget,
    BinaryTargetError | AnalysisCancelledError | AnalysisArtifactChangedError
  >
> => {
  const { signal } = options;
  const admitted = localPathStringSchema.safeParse(input);
  if (!admitted.success) {
    if (signal?.aborted === true)
      return err(cancelledBy("resolve_binary_target", signal));
    return err(
      new BinaryTargetError(
        input,
        admitted.error.issues[0]?.message ?? "Invalid local path",
        { cause: admitted.error },
      ),
    );
  }
  const candidate = absoluteCallerPath(admitted.data, { cwd: options.cwd });
  let stage: TargetFilesystemStage = "resolve";
  const resolve = async (): Promise<TargetResolution> => {
    throwIfTargetResolutionCancelled(signal);
    await access(candidate, constants.R_OK);
    throwIfTargetResolutionCancelled(signal);
    const canonical = await realpath(candidate);
    stage = "read";
    const sourcePath =
      HOST_PLATFORM.platform === "win32" ? candidate : canonical;
    throwIfTargetResolutionCancelled(signal);
    const resolved = await resolveAppBundle(canonical, options);
    if (!resolved.ok) return resolved;
    throwIfTargetResolutionCancelled(signal);
    const {
      executable: path,
      infoPlist,
      bundleExecutableSelection,
    } = resolved.value;
    const bundle =
      infoPlist === undefined ? {} : { bundleInfoPlist: infoPlist };
    const classifiedAs = infoPlist === undefined ? candidate : path;
    return withOwnedRegularFile<TargetResolution>(
      path,
      {
        symlinks: "reject",
        ...(signal === undefined ? {} : { signal }),
      },
      async (source) => {
        try {
          return await readOpenedBinaryTarget(
            source,
            {
              path,
              sourcePath,
              callerInputPath: admitted.data,
              selectedPath: candidate,
              classifiedAs,
              ...bundle,
              ...(bundleExecutableSelection === undefined
                ? {}
                : { bundleExecutableSelection }),
            },
            options,
          );
        } catch (cause: unknown) {
          throw new OwnedRegularFileOperationFailure(cause);
        }
      },
    );
  };
  const settle = async (
    operation: () => Promise<TargetResolution>,
  ): Promise<TargetResolution> => {
    try {
      const resolved = await (options.resources === undefined
        ? operation()
        : options.resources.run(operation));
      return finalizedTargetResolution(resolved, signal);
    } catch (cause: unknown) {
      if (cause instanceof RegularFileCleanupFailure) {
        const fileFailure =
          cause as RegularFileCleanupFailure<TargetResolution>;
        if (options.resources === undefined)
          return err(
            targetFileCleanupError(
              new RetainedRegularFileCleanupFailure(fileFailure),
              candidate,
              stage,
              signal,
            ),
          );
        const retried = await retryRegularFileCleanup(
          fileFailure,
          options.resources,
          signal,
        );
        if (retried.failure !== undefined)
          return err(
            targetFileCleanupError(retried.failure, candidate, stage, signal),
          );
        const { operationFailure, outcome } = fileFailure;
        if (outcome.kind === "failed")
          return targetResolutionFailure(
            operationFailure ?? outcome.cause,
            candidate,
            { stage },
            signal,
          );
        return finalizedTargetResolution(outcome.value, signal);
      }
      if (cause instanceof RegularFileCancelled)
        return finalizedTargetResolution(
          cause.outcome.value as TargetResolution,
          signal,
        );
      if (
        cause instanceof ArtifactReaderFailure &&
        cause.cleanup !== undefined
      ) {
        const error = new BinaryTargetError(
          candidate,
          "A previous target file could not be closed",
          {
            cause,
            cleanup: cause.cleanup,
            partialObservation: cause.partialObservation,
          },
        );
        bindTargetCleanupLeases(cause, error);
        return err(error);
      }
      return targetResolutionFailure(
        cause,
        candidate,
        {
          stage,
          windowsDrivePath:
            stage === "resolve"
              ? windowsShellDrivePath(admitted.data)
              : undefined,
        },
        signal,
      );
    }
  };
  const target = await settle(resolve);
  const { functionBounds } = options;
  return target.ok && functionBounds !== undefined
    ? settle(() => readFunctionBounds(target.value, functionBounds, signal))
    : target;
};

type TargetResolution = Result<
  BinaryTarget,
  BinaryTargetError | AnalysisCancelledError | AnalysisArtifactChangedError
>;

const readOpenedBinaryTarget = async (
  source: StableRegularFileDescriptor,
  selected: {
    readonly path: string;
    readonly sourcePath: string;
    readonly callerInputPath: string;
    readonly selectedPath: string;
    readonly classifiedAs: string;
  } & Pick<BinaryTarget, "bundleInfoPlist" | "bundleExecutableSelection">,
  options: BinaryTargetResolverOptions,
): Promise<TargetResolution> => {
  const { handle, initial: metadata } = source;
  const {
    path,
    sourcePath,
    callerInputPath,
    selectedPath,
    classifiedAs,
    bundleInfoPlist,
    bundleExecutableSelection,
  } = selected;
  const bundle = bundleInfoPlist === undefined ? {} : { bundleInfoPlist };
  const identity = async () => ({
    path,
    sourcePath,
    ...(callerInputPath === path ? {} : { callerInputPath }),
    ...bundle,
    ...(bundleExecutableSelection === undefined
      ? {}
      : { bundleExecutableSelection }),
    sha256: await sha256Handle(source, path, signal),
  });
  const hostArchitecture =
    options.hostArchitecture ?? HOST_PLATFORM.architecture;
  const { targetKind, signal, loadSelection = {} } = options;
  const formatHint = loadSelection.format;
  const { dsymPath, pdbPath } = options;
  throwIfTargetResolutionCancelled(signal);
  const flashPairing = espFlashSelectionError({
    format: formatHint,
    flashOffset: options.espFlash?.flashOffset,
    partitionTableOffset: options.espFlash?.partitionTableOffset,
  });
  if (flashPairing !== undefined)
    return err(
      new BinaryTargetError(path, flashPairing, {
        constraint: "load_selection_rejected",
      }),
    );
  if (dsymPath !== undefined && formatHint !== undefined)
    return rejectDebugCompanion(
      path,
      "dsym_path applies only to detected Mach-O executable targets, not to explicit format selections",
      {
        dsym_path: dsymPath,
        format_hint: formatHint,
        rejection: "explicit_format_hint",
      },
    );
  if (pdbPath !== undefined && formatHint !== undefined)
    return rejectDebugCompanion(
      path,
      "pdb_path applies only to detected PE executable targets, not to explicit format selections",
      {
        pdb_path: pdbPath,
        format_hint: formatHint,
        rejection: "explicit_format_hint",
      },
      "pdb_path",
    );
  if (formatHint === "raw-binary") {
    if (targetKind !== undefined && targetKind !== "executable")
      return err(
        new BinaryTargetError(
          path,
          "raw-binary format requires an executable target kind",
          { constraint: "load_selection_rejected" },
        ),
      );
    const selected = admitRawBinary({
      architecture: loadSelection.architecture,
      entryPoint: loadSelection.entryPoint,
      baseAddress: loadSelection.baseAddress,
      architectureVariant: loadSelection.architectureVariant,
      vectorTableAddress: loadSelection.vectorTableAddress,
      fileBytes: metadata.size,
    });
    let admitted: Result<RawBinaryAdmission, RawBinaryAdmissionRejection>;
    if (!selected.ok) admitted = selected;
    else if ("admit" in selected.value)
      admitted = selected.value.admit(
        await readHandleRange(
          handle,
          selected.value.fileOffset,
          selected.value.byteLength,
          signal,
        ),
      );
    else admitted = ok(selected.value);
    if (!admitted.ok)
      return err(
        new BinaryTargetError(path, admitted.error.reason, {
          constraint: admitted.error.constraint,
          ...(admitted.error.field === undefined
            ? {}
            : { field: admitted.error.field }),
          ...(admitted.error.diagnostics === undefined
            ? {}
            : { diagnostics: admitted.error.diagnostics }),
        }),
      );
    return ok({
      ...(await identity()),
      kind: "executable",
      format: "raw-binary",
      architecture: admitted.value.architecture,
      availableArchitectures: [admitted.value.architecture],
      rawLoad: admitted.value.load,
    });
  }
  const pairing = rawBinarySelectionError(loadSelection);
  if (pairing !== undefined)
    return err(
      new BinaryTargetError(path, pairing.message, {
        constraint: "load_selection_rejected",
        field: pairing.field,
      }),
    );
  if (formatHint === "gamecube-dol") {
    if (targetKind !== undefined && targetKind !== "executable")
      return err(
        new BinaryTargetError(
          path,
          "gamecube-dol format requires an executable target kind",
          { constraint: "load_selection_rejected" },
        ),
      );
    const headerBytes = await readLeadingBytes(
      handle,
      Math.min(metadata.size, DOL_HEADER_SIZE),
      path,
      signal,
    );
    const admitted = admitGamecubeDol({
      bytes: headerBytes,
      fileSize: metadata.size,
      entryPoint: loadSelection.entryPoint,
    });
    if (!admitted.ok)
      return err(
        new BinaryTargetError(path, admitted.error.reason, {
          constraint: admitted.error.constraint,
        }),
      );
    return ok({
      ...(await identity()),
      kind: "executable",
      format: "gamecube-dol",
      architecture: admitted.value.architecture,
      availableArchitectures: [admitted.value.architecture],
      byteOrder: "big",
      bits: 32,
      entryPoint: admitted.value.entryPoint,
      entryPointSource: admitted.value.entryPointSource,
      dol: admitted.value.header,
    });
  }
  if (formatHint === "esp-flash-image") {
    if (targetKind !== undefined && targetKind !== "archive")
      return err(
        new BinaryTargetError(
          path,
          "ESP flash image format requires an archive target kind",
          { constraint: "load_selection_rejected" },
        ),
      );
    const selection = options.espFlash ?? {};
    const located = await locateEspFlashLayout(
      metadata.size,
      (position, length) => readHandleRange(handle, position, length, signal),
      selection,
      { explicit: true, ...(signal === undefined ? {} : { signal }) },
    );
    if (!located.ok && typeof located.error === "string")
      return err(
        new BinaryTargetError(
          path,
          `ESP flash image layout is not recognized: ${located.error}`,
          { constraint: "file_format_rejected" },
        ),
      );
    return ok({
      ...(await identity()),
      artifactSelectedPath: selectedPath,
      kind: "archive",
      format: "esp-flash-image",
      espFlash: {
        selected: true,
        flashOffset: selection.flashOffset ?? null,
        partitionTableOffset: selection.partitionTableOffset ?? null,
      },
    });
  }
  if (formatHint === "dos-com") {
    if (targetKind !== undefined && targetKind !== "executable")
      return err(
        new BinaryTargetError(
          path,
          "DOS COM format requires an executable target kind",
          { constraint: "load_selection_rejected" },
        ),
      );
    const length = validateDosComLength(metadata.size);
    if (!length.ok)
      return err(
        new BinaryTargetError(path, length.error, {
          constraint: "file_format_rejected",
        }),
      );
    return ok({
      ...(await identity()),
      kind: "executable",
      format: "dos-com",
      architecture: "x86",
      availableArchitectures: ["x86"],
    });
  }
  if (formatHint === "esp8266-image") {
    if (targetKind !== undefined && targetKind !== "archive")
      return err(
        new BinaryTargetError(
          path,
          "ESP8266 image format requires an archive target kind",
          { constraint: "load_selection_rejected" },
        ),
      );
    const admitted = admitEsp8266ImageHeader(
      await readLeadingBytes(
        handle,
        Math.min(metadata.size, ESP8266_IMAGE_HEADER_BYTES),
        path,
        signal,
      ),
      metadata.size,
    );
    if (!admitted.ok)
      return err(
        new BinaryTargetError(path, admitted.error.message, {
          constraint: "file_format_rejected",
        }),
      );
    return ok({
      ...(await identity()),
      artifactSelectedPath: selectedPath,
      kind: "archive",
      format: "esp8266-image",
    });
  }
  // Probe WASM content before suffix-only database routing; an explicit
  // database selection keeps the caller's chosen interpretation. Formats
  // recognized by a fixed content signature (iNES, UEFI, plist, ISO 9660)
  // outrank a `.hop` suffix.
  const recognizedArtifact =
    targetKind === "database"
      ? undefined
      : await detectArtifactFormat(classifiedAs, source, signal, path);
  const artifactFormat =
    typeof recognizedArtifact === "object"
      ? recognizedArtifact.kind
      : recognizedArtifact;
  const artifactIdentity = async () => ({
    ...(await identity()),
    artifactSelectedPath: selectedPath,
  });
  const databaseEngine =
    targetKind === undefined || targetKind === "database"
      ? await detectDatabaseEngine(path, handle, signal)
      : null;
  const databaseTarget =
    targetKind === "database" ||
    (targetKind === undefined &&
      artifactFormat !== "ines" &&
      artifactFormat !== "uefi" &&
      artifactFormat !== "plist" &&
      artifactFormat !== "iso9660" &&
      artifactFormat !== "jvm-class" &&
      databaseEngine !== null);
  if (databaseTarget && dsymPath !== undefined)
    return rejectDebugCompanion(
      path,
      "dsym_path applies only to Mach-O executable targets; this target is an analysis database",
      {
        dsym_path: dsymPath,
        target_kind: "database",
        target_format: "analysis-database",
        rejection: "non_macho_target",
      },
    );
  if (databaseTarget && pdbPath !== undefined)
    return rejectDebugCompanion(
      path,
      "pdb_path applies only to PE executable targets; this target is an analysis database",
      {
        pdb_path: pdbPath,
        target_kind: "database",
        target_format: "analysis-database",
        rejection: "non_pe_target",
      },
      "pdb_path",
    );
  if (databaseTarget)
    return ok({
      ...(await identity()),
      kind: "database",
      format: "analysis-database",
      databaseEngine,
    });
  if (artifactFormat !== undefined && dsymPath !== undefined)
    return rejectDebugCompanion(
      path,
      `dsym_path applies only to Mach-O executable targets; this target is ${artifactFormat}`,
      {
        dsym_path: dsymPath,
        target_format: artifactFormat,
        rejection: "non_macho_target",
      },
    );
  if (artifactFormat !== undefined && pdbPath !== undefined)
    return rejectDebugCompanion(
      path,
      `pdb_path applies only to PE executable targets; this target is ${artifactFormat}`,
      {
        pdb_path: pdbPath,
        target_format: artifactFormat,
        rejection: "non_pe_target",
      },
      "pdb_path",
    );
  if (typeof recognizedArtifact === "object")
    return ok({
      ...(await artifactIdentity()),
      kind: "artifact",
      format: recognizedArtifact.kind,
      jvmClass: recognizedArtifact,
    });
  if (recognizedArtifact !== undefined) {
    const artifactFormat = recognizedArtifact;
    const identity = await artifactIdentity();
    if (artifactFormat === "esp-flash-image")
      return ok({
        ...identity,
        kind: "archive",
        format: artifactFormat,
        espFlash: {
          selected: false,
          flashOffset: null,
          partitionTableOffset: null,
        },
      });
    return isArchiveFormat(artifactFormat)
      ? ok({ ...identity, kind: "archive", format: artifactFormat })
      : ok({ ...identity, kind: "artifact", format: artifactFormat });
  }
  const detected = await readExecutableMetadata(
    source,
    hostArchitecture,
    signal,
  );
  if (!detected.ok) {
    const claimed = await claimsLeadingExecutableHeader(
      handle,
      metadata.size,
      signal,
    );
    if (
      !claimed &&
      (await hasTrailingZipArchive(metadata.size, (position, length) =>
        readHandleRange(handle, position, length, signal),
      ))
    ) {
      const format = await zipRootFormatByContent(
        artifactNameForClassification(classifiedAs, path),
        metadata.size,
        (position, length) => readHandleRange(handle, position, length, signal),
      );
      if (dsymPath !== undefined)
        return rejectDebugCompanion(
          path,
          "dsym_path applies only to Mach-O executable targets; this target is an archive with a trailing ZIP",
          {
            dsym_path: dsymPath,
            target_kind: "archive",
            target_format: format,
            rejection: "trailing_zip_archive",
          },
        );
      if (pdbPath !== undefined)
        return rejectDebugCompanion(
          path,
          "pdb_path applies only to PE executable targets; this target is an archive with a trailing ZIP",
          {
            pdb_path: pdbPath,
            target_kind: "archive",
            target_format: format,
            rejection: "trailing_zip_archive",
          },
          "pdb_path",
        );
      return ok({
        ...(await artifactIdentity()),
        kind: "archive",
        format,
      });
    }
    const reason =
      typeof detected.error === "string"
        ? detected.error
        : detected.error.reason;
    const diagnostics =
      typeof detected.error === "string"
        ? undefined
        : detected.error.diagnostics;
    return err(
      new BinaryTargetError(path, reason, {
        constraint: "file_format_rejected",
        ...(diagnostics === undefined ? {} : { diagnostics }),
        observedContent: {
          fileBytes: metadata.size,
          leadingBytes: await readLeadingBytes(
            handle,
            Math.min(metadata.size, ARTIFACT_LEADING_BYTES),
            path,
            signal,
          ),
        },
        ...(claimed
          ? {}
          : { remediationAction: UNRECOGNIZED_FORMAT_REMEDIATION }),
      }),
    );
  }
  if (pdbPath !== undefined && dsymPath !== undefined)
    return rejectDebugCompanion(
      path,
      "pdb_path and dsym_path select different companion formats; only one can be admitted",
      {
        pdb_path: pdbPath,
        dsym_path: dsymPath,
        rejection: "conflicting_companions",
      },
      "pdb_path",
    );
  if (pdbPath !== undefined) {
    if (detected.value.format !== "pe")
      return rejectDebugCompanion(
        path,
        `pdb_path applies only to PE executable targets; this target is ${detected.value.format}`,
        {
          pdb_path: pdbPath,
          target_format: detected.value.format,
          rejection: "non_pe_target",
        },
        "pdb_path",
      );
    const companion = await admitPdbCompanion({
      pdbPath,
      codeView: detected.value.codeView,
      ...(options.resources === undefined
        ? {}
        : { resources: options.resources }),
      ...(signal === undefined ? {} : { signal }),
    });
    if (!companion.ok)
      return err(
        debugCompanionRejectedError(path, companion.error, "pdb_path"),
      );
    return ok({
      ...(await identity()),
      kind: "executable",
      ...detected.value,
      pdbCompanion: { ...companion.value },
    });
  }
  if (dsymPath !== undefined) {
    if (
      detected.value.format !== "mach-o" &&
      detected.value.format !== "mach-o-universal"
    )
      return rejectDebugCompanion(
        path,
        `dsym_path applies only to Mach-O executable targets; this target is ${detected.value.format}`,
        {
          dsym_path: dsymPath,
          target_format: detected.value.format,
          rejection: "non_macho_target",
        },
      );
    const companion = await admitDebugCompanion({
      dsymPath,
      targetPath: path,
      targetHandle: handle,
      targetSize: metadata.size,
      architecture: detected.value.architecture,
      ...(detected.value.format === "mach-o-universal"
        ? {
            targetSlice: detected.value.universalSlice,
            targetSlices: detected.value.universalSlices,
          }
        : {}),
      ...(options.resources === undefined
        ? {}
        : { resources: options.resources }),
      ...(signal === undefined ? {} : { signal }),
    });
    if (!companion.ok)
      return err(debugCompanionRejectedError(path, companion.error));
    return ok({
      ...(await identity()),
      kind: "executable",
      ...detected.value,
      debugCompanion: { ...companion.value },
    });
  }
  return ok({
    ...(await identity()),
    kind: "executable",
    ...detected.value,
  });
};

const rejectDebugCompanion = (
  path: string,
  reason: string,
  diagnostics: Readonly<Record<string, JsonValue>>,
  parameter: "dsym_path" | "pdb_path" = "dsym_path",
): TargetResolution =>
  err(
    new BinaryTargetError(path, reason, {
      constraint: "debug_companion_rejected",
      related: { parameters: [parameter] },
      diagnostics,
      ...(parameter === "pdb_path"
        ? {
            remediationAction:
              "Pass pdb_path only for a PE image and without dsym_path, or omit pdb_path to analyze without it.",
          }
        : {}),
    }),
  );

const retainTargetCancellation = <
  Failure extends
    | BinaryTargetError
    | AnalysisCancelledError
    | AnalysisArtifactChangedError,
>(
  failure: Failure,
  signal: AbortSignal | undefined,
): Failure => {
  if (signal?.aborted === true)
    analysisErrorWithCancellation(
      failure,
      cancelledBy("resolve_binary_target", signal),
    );
  return failure;
};

const functionBoundsRefusal = (
  path: string,
  reason: string,
  remediationAction: string,
  cause?: unknown,
): TargetResolution =>
  err(
    new BinaryTargetError(path, reason, {
      constraint: "load_selection_rejected",
      field: "function_bounds_path",
      remediationAction,
      ...(cause === undefined ? {} : { cause }),
    }),
  );

const readFunctionBounds = async (
  target: BinaryTarget,
  selection: FunctionBoundsSelection,
  signal: AbortSignal | undefined,
): Promise<TargetResolution> => {
  if (target.kind !== "executable")
    return functionBoundsRefusal(
      selection.path,
      `function_bounds_path applies to an executable, not to a ${target.format} ${target.kind}`,
      "Omit function_bounds_path for this target.",
    );
  try {
    return await withOwnedRegularFile<TargetResolution>(
      selection.path,
      signal === undefined ? {} : { signal },
      async (source) => {
        const { sha256, bytes } = await hashStableRegularFileDescriptor(
          source,
          selection.path,
          { symlinks: "follow", ...(signal === undefined ? {} : { signal }) },
        );
        return ok({
          ...target,
          functionBounds: { ...selection, sha256, bytes },
        });
      },
    );
  } catch (cause: unknown) {
    if (
      cause instanceof RegularFileCleanupFailure ||
      regularFileCancellation(cause) !== undefined
    )
      throw cause;
    return functionBoundsRefusal(
      selection.path,
      `the function map could not be read: ${errorMessage(cause)}`,
      "Pass function_bounds_path the absolute path of a readable text file, or omit it.",
      cause,
    );
  }
};

const finalizedTargetResolution = (
  result: TargetResolution,
  signal?: AbortSignal,
): TargetResolution => {
  if (!result.ok) return err(retainTargetCancellation(result.error, signal));
  if (signal?.aborted !== true) return result;
  return err(
    cancelledBy("resolve_binary_target", signal, {
      diagnostics: { completed_target: jsonValueSchema.parse(result.value) },
    }),
  );
};

const targetCleanupLeases = new WeakMap<
  AnalysisError,
  readonly AnalysisCleanupLease[]
>();

const bindTargetCleanupLeases = (
  cause: unknown,
  error: AnalysisError,
): readonly AnalysisCleanupLease[] => {
  const leases = regularFileCleanupLeases(cause) ?? [];
  if (leases.length > 0) {
    new AnalysisCleanupLeaseGroup(error, leases);
    targetCleanupLeases.set(error, leases);
  }
  return leases;
};

const composeTargetCleanupError = (input: {
  readonly path: string;
  readonly reason: string;
  readonly cause: RetainedRegularFileCleanupFailure | ArtifactReaderFailure;
  readonly primary:
    | BinaryTargetError
    | AnalysisCancelledError
    | AnalysisArtifactChangedError
    | undefined;
  readonly ownCleanup:
    | { readonly reason: string; readonly resources: readonly string[] }
    | undefined;
  readonly extraDiagnostics?: Readonly<Record<string, JsonValue>>;
}): BinaryTargetError => {
  const { path, reason, cause, primary, ownCleanup, extraDiagnostics } = input;
  if (
    primary !== undefined &&
    primary.cleanupIncomplete &&
    ownCleanup !== undefined
  ) {
    const ownError = new BinaryTargetError(path, reason, {
      cause,
      cleanup: ownCleanup,
    });
    const ownLeases = bindTargetCleanupLeases(cause, ownError);
    const primaryLeases =
      targetCleanupLeases.get(primary) ??
      regularFileCleanupLeases(primary.cause) ??
      [];
    const combinedLeases = [...new Set([...primaryLeases, ...ownLeases])];
    const mergedCleanup = {
      reason:
        primary.cleanup?.reason !== undefined
          ? `${primary.cleanup.reason}; ${ownCleanup.reason}`
          : ownCleanup.reason,
      resources: [
        ...new Set([...primary.cleanupResources, ...ownCleanup.resources]),
      ],
    };
    const error = new BinaryTargetError(path, reason, {
      cause,
      cleanupPrimary: primary,
      cleanup: mergedCleanup,
      ...childFailureDiagnostics(
        {
          primary_error: { error: primary },
          cleanup_error: { error: ownError },
        },
        extraDiagnostics ?? {},
      ),
    });
    if (combinedLeases.length > 0) {
      new AnalysisCleanupLeaseGroup(error, combinedLeases);
      targetCleanupLeases.set(error, combinedLeases);
    }
    return error;
  }
  const error = new BinaryTargetError(path, reason, {
    cause,
    cleanupPrimary: primary,
    ...(ownCleanup === undefined ? {} : { cleanup: ownCleanup }),
    ...childFailureDiagnostics(
      primary === undefined ? {} : { primary_error: { error: primary } },
      extraDiagnostics ?? {},
    ),
  });
  bindTargetCleanupLeases(cause, error);
  return error;
};

const companionDirectoryCleanupError = (
  failure: ArtifactReaderFailure,
  candidate: string,
  signal: AbortSignal | undefined,
): BinaryTargetError => {
  const underlying =
    failure.cause instanceof ArtifactReaderFailure
      ? failure.cause.cause
      : failure.cause;
  let primary =
    underlying instanceof BinaryTargetError ||
    underlying instanceof AnalysisCancelledError ||
    underlying instanceof AnalysisArtifactChangedError
      ? underlying
      : undefined;
  if (
    primary instanceof BinaryTargetError ||
    primary instanceof AnalysisArtifactChangedError
  )
    retainTargetCancellation(primary, signal);
  else if (primary === undefined && signal?.aborted === true)
    primary = cancelledBy("resolve_binary_target", signal);
  return composeTargetCleanupError({
    path: failure.cleanup?.resources[0] ?? candidate,
    reason: "The debug companion directory handle could not be closed",
    cause: failure,
    primary,
    ownCleanup: failure.cleanup,
  });
};

const targetFileCleanupError = (
  failure: RetainedRegularFileCleanupFailure,
  candidate: string,
  stage: TargetFilesystemStage,
  signal: AbortSignal | undefined,
  reason = "The target file handle could not be closed",
): BinaryTargetError => {
  const cancellation = regularFileCancellation(failure);
  const completed =
    failure.outcome.kind === "completed" &&
    failure.outcome.value !== null &&
    typeof failure.outcome.value === "object" &&
    "ok" in failure.outcome.value
      ? (failure.outcome.value as TargetResolution)
      : undefined;
  const completedTarget =
    completed?.ok === true ? jsonValueSchema.parse(completed.value) : undefined;
  let primary:
    | BinaryTargetError
    | AnalysisCancelledError
    | AnalysisArtifactChangedError
    | undefined;
  if (failure.outcome.kind === "failed") {
    const rawPhysical = failure.outcome.cause;
    const physical =
      rawPhysical instanceof OwnedRegularFileOperationFailure
        ? rawPhysical.operationCause
        : rawPhysical;
    primary =
      physical instanceof BinaryTargetError ||
      physical instanceof AnalysisCancelledError ||
      physical instanceof AnalysisArtifactChangedError
        ? physical
        : physical instanceof RetainedRegularFileCleanupFailure
          ? targetFileCleanupError(
              physical,
              candidate,
              stage,
              signal,
              "The debug companion file handle could not be closed",
            )
          : physical instanceof ArtifactReaderFailure &&
              physical.cleanup !== undefined
            ? companionDirectoryCleanupError(physical, candidate, signal)
            : (classifyBinaryTargetFilesystemFailure(candidate, physical, {
                stage,
              }) ??
              new BinaryTargetError(
                failure.path,
                "Target read failed before file cleanup",
                { cause: physical },
              ));
  } else if (completed?.ok === false) primary = completed.error;
  else if (cancellation !== undefined)
    primary = cancelledBy(
      "resolve_binary_target",
      carriedReason(cancellation.reason),
      completedTarget === undefined
        ? {}
        : { diagnostics: { completed_target: completedTarget } },
    );
  else if (signal?.aborted === true)
    primary = cancelledBy(
      "resolve_binary_target",
      signal,
      completedTarget === undefined
        ? {}
        : { diagnostics: { completed_target: completedTarget } },
    );
  if (
    primary instanceof BinaryTargetError ||
    primary instanceof AnalysisArtifactChangedError
  )
    retainTargetCancellation(primary, signal);
  return composeTargetCleanupError({
    path: failure.path,
    reason,
    cause: failure,
    primary,
    ownCleanup: {
      reason: errorMessage(failure.cleanupCause),
      resources: [failure.path],
    },
    ...(completedTarget === undefined
      ? {}
      : { extraDiagnostics: { completed_target: completedTarget } }),
  });
};

const targetResolutionFailure = (
  cause: unknown,
  candidate: string,
  context: TargetFilesystemContext,
  signal?: AbortSignal,
): TargetResolution => {
  const physical =
    cause instanceof OwnedRegularFileOperationFailure
      ? cause.operationCause
      : cause;
  if (
    physical instanceof AnalysisCancelledError ||
    physical instanceof AnalysisArtifactChangedError ||
    physical instanceof BinaryTargetError
  )
    return err(retainTargetCancellation(physical, signal));
  if (cause instanceof OwnedRegularFileOperationFailure) {
    if (physical instanceof RetainedRegularFileCleanupFailure)
      return err(
        targetFileCleanupError(
          physical,
          candidate,
          "read",
          signal,
          "The debug companion file handle could not be closed",
        ),
      );
    if (
      physical instanceof ArtifactReaderFailure &&
      physical.cleanup !== undefined
    )
      return err(companionDirectoryCleanupError(physical, candidate, signal));
  }
  if (!(cause instanceof OwnedRegularFileOperationFailure)) {
    const cancellation = regularFileCancellation(cause);
    if (cancellation !== undefined)
      return err(
        cancelledBy(
          "resolve_binary_target",
          carriedReason(cancellation.reason),
        ),
      );
  }
  const failure = classifyBinaryTargetFilesystemFailure(
    candidate,
    physical,
    context,
  );
  if (failure === undefined) throw physical;
  return err(retainTargetCancellation(failure, signal));
};

const detectDatabaseEngine = async (
  path: string,
  handle: FileHandle,
  signal?: AbortSignal,
): Promise<AnalysisDatabaseEngine | null> => {
  const magic = await readHandleRange(handle, 0, 4, signal);
  if (hasIdaDatabaseSignature(magic)) return "ida";
  return path.toLowerCase().endsWith(".hop") ? "hopper" : null;
};

const zipRootFormatByContent = async (
  path: string,
  size: number,
  read: (position: number, length: number) => Promise<Uint8Array>,
) => {
  const { format, androidProbe } = zipRootPackageSelection(path);
  if (androidProbe === null) return format;
  return (await zipDeclaresAndroidPackage(size, read, androidProbe)) === true
    ? "apk"
    : format;
};

const detectArtifactFormat = async (
  selectedPath: string,
  source: StableRegularFileDescriptor,
  signal: AbortSignal | undefined,
  sourcePath: string,
): Promise<
  | Exclude<TargetFormatsOfKind<"archive" | "artifact">, "jvm-class">
  | JvmClassMetadata
  | undefined
> => {
  const { handle, initial } = source;
  throwIfTargetResolutionCancelled(signal);
  const magic = Buffer.from(
    await readHandleRange(handle, 0, ANDROID_SUPER_RECOGNITION_BYTES, signal),
  );
  const path = artifactNameForClassification(selectedPath, sourcePath, {
    prefix: magic,
    fileSize: initial.size,
  });
  const lower = path.toLowerCase();
  try {
    await assertStableRegularFileIdentity(handle, sourcePath, initial, {
      symlinks: "reject",
      ...(signal === undefined ? {} : { signal }),
    });
  } catch (cause: unknown) {
    throwIfTargetResolutionCancelled(signal);
    throw cause;
  }
  throwIfTargetResolutionCancelled(signal);
  if (
    magic.length >= 8 &&
    magic[0] === 0 &&
    magic[1] === 0x61 &&
    magic[2] === 0x73 &&
    magic[3] === 0x6d &&
    magic[4] === 1 &&
    magic[5] === 0 &&
    magic[6] === 0 &&
    magic[7] === 0
  )
    throw new BinaryTargetError(
      path,
      "WebAssembly v1 artifacts are not supported by the native opening route",
      { constraint: "wasm_requires_static_inspection" },
    );
  const pointer = parseGitLfsPointer(magic, initial.size);
  if (pointer !== undefined)
    throw new BinaryTargetError(
      path,
      `The file is a Git LFS pointer for ${pointer.oid} (${pointer.sizeBytes} bytes)`,
      {
        constraint: "file_format_rejected",
        diagnostics: {
          git_lfs: { oid: pointer.oid, size_bytes: pointer.sizeBytes },
        },
        remediationAction:
          "Select the materialized file containing the Git LFS object, then retry.",
      },
    );
  const readCachedRange = createCachedPrefixReader(
    handle,
    magic,
    initial.size,
    () => throwIfTargetResolutionCancelled(signal),
  );
  const jvmClass = await readJvmClassIdentity(
    magic,
    initial.size,
    readCachedRange,
  );
  if (jvmClass !== null) return jvmClass;
  const gzipProbeBytes = Math.min(initial.size, gzipTarProbePrefixBytes(magic));
  let recognitionPrefix =
    gzipProbeBytes > magic.length
      ? Buffer.concat([
          magic,
          await readCachedRange(magic.length, gzipProbeBytes - magic.length),
        ])
      : magic;
  let suffix: Uint8Array | undefined;
  let espFlashLayout: boolean | undefined;
  let iso9660Descriptor: Uint8Array | undefined;
  let documentFormat: ArtifactDocumentFormat | null | undefined;
  let kubernetesAuditEvent: boolean | undefined;
  const recognitionInput = () => ({
    prefix: recognitionPrefix,
    fileSize: initial.size,
    suffix,
    espFlashLayout,
    iso9660Descriptor,
    documentFormat,
    kubernetesAuditEvent,
  });
  let recognition = recognizeArtifactFormat(recognitionInput());
  while (recognition !== undefined) {
    throwIfTargetResolutionCancelled(signal);
    if (recognition.state === "recognized")
      return recognition.format === "zip"
        ? zipRootFormatByContent(lower, initial.size, (position, length) =>
            readHandleRange(handle, position, length, signal),
          )
        : recognition.format;
    if (recognition.state === "refused")
      throw new BinaryTargetError(path, recognition.reason, {
        constraint: "file_format_rejected",
      });
    if (recognition.format === "dfuse")
      suffix =
        initial.size < DFUSE_SUFFIX_BYTES
          ? new Uint8Array(0)
          : await readCachedRange(
              initial.size - DFUSE_SUFFIX_BYTES,
              DFUSE_SUFFIX_BYTES,
            );
    else if (recognition.format === "iso9660")
      iso9660Descriptor = await readHandleRange(
        handle,
        ISO9660_DESCRIPTOR_OFFSET,
        ISO9660_SIGNATURE_BYTES,
        signal,
      );
    else if (recognition.format === "amiga-hunk") {
      const before = recognitionPrefix.length;
      const limit = amigaHunkPrefixGrowth(
        before,
        recognition.neededPrefixBytes,
        initial.size,
      );
      if (limit > before) {
        const extra = await readCachedRange(before, limit - before);
        if (extra.byteLength > 0)
          recognitionPrefix = Buffer.concat([recognitionPrefix, extra]);
      }
      if (recognitionPrefix.length === before) {
        recognition = recognizeArtifactFormat(recognitionInput(), {
          ...recognition,
          index: recognition.index + 1,
        });
        continue;
      }
    } else if (
      recognition.format === "kubernetes-audit-log" ||
      recognition.format === "openapi-json" ||
      recognition.format === "maven-pom"
    ) {
      const probe =
        recognition.format === "kubernetes-audit-log"
          ? new KubernetesAuditEventProbe()
          : new ArtifactDocumentProbe(initial.size);
      probe.write(recognitionPrefix);
      let offset = recognitionPrefix.length;
      while (offset < Math.min(initial.size, probe.limit)) {
        const chunk = await readCachedRange(
          offset,
          Math.min(64 * 1024, initial.size - offset, probe.limit - offset),
        );
        if (chunk.length === 0) break;
        probe.write(chunk);
        offset += chunk.length;
      }
      await assertStableRegularFileIdentity(handle, sourcePath, initial, {
        symlinks: "reject",
        ...(signal === undefined ? {} : { signal }),
      });
      if (probe instanceof KubernetesAuditEventProbe)
        kubernetesAuditEvent = probe.finish(initial.size) ?? false;
      else documentFormat = probe.finish(initial.size);
    } else {
      const located = await locateEspFlashLayout(
        initial.size,
        readCachedRange,
        {},
        { explicit: false, ...(signal === undefined ? {} : { signal }) },
      );
      espFlashLayout = located.ok || typeof located.error !== "string";
    }
    recognition = recognizeArtifactFormat(recognitionInput(), recognition);
  }
  if (isTruncatedInesSelection(path, recognitionPrefix, initial.size))
    return "ines";
  if (isTruncatedQualcommMbnSelection(path, recognitionPrefix, initial.size))
    return "qualcomm-mbn";
  const named = namedArtifactFormat(lower);
  if (
    named !== undefined &&
    !claimsExecutableHeader(magic, initial.size) &&
    (named !== "source-map" || mayHaveSourceMapPrefix(magic))
  )
    return named;
  if (isTruncatedRiffXma2Selection(path, recognitionPrefix, initial.size))
    return "riff-xma2";
  if (lower.endsWith(".pkg") && hasXarMagic(magic)) return "pkg";
  if (lower.endsWith(".dmg")) {
    const truncation = rawDiskImageHeaderTruncation(magic, initial.size);
    if (truncation !== undefined)
      throw new BinaryTargetError(
        path,
        `truncated ${truncation.label}: ${String(truncation.availableBytes)} bytes available, at least ${String(truncation.requiredBytes)} required`,
        { constraint: "file_format_rejected" },
      );
    if (await hasDiskImageSignature(initial.size, readCachedRange))
      return "dmg";
  }
  if (
    await probeUefiFlashImage(handle, signal, {
      fileSize: initial.size,
      prefix: magic,
    })
  )
    return "uefi";
  const xmlProbe = createXmlPlistSignatureProbe();
  let xmlState = xmlProbe.write(magic);
  if (xmlState === "matched") return "plist";
  const chunk = Buffer.alloc(XML_PLIST_PROBE_CHUNK_BYTES);
  let bytesRead = magic.length;
  while (xmlState === "pending" && bytesRead < MAX_XML_PLIST_PROBE_BYTES) {
    throwIfTargetResolutionCancelled(signal);
    const read = await handle.read(
      chunk,
      0,
      Math.min(chunk.length, MAX_XML_PLIST_PROBE_BYTES - bytesRead),
      bytesRead,
    );
    throwIfTargetResolutionCancelled(signal);
    if (read.bytesRead === 0) break;
    bytesRead += read.bytesRead;
    xmlState = xmlProbe.write(chunk.subarray(0, read.bytesRead));
    if (xmlState === "matched") return "plist";
  }
  if (bytesRead === MAX_XML_PLIST_PROBE_BYTES) {
    const { size } = initial;
    throwIfTargetResolutionCancelled(signal);
    if (size > bytesRead)
      throw new BinaryTargetError(
        path,
        "XML plist prolog was not found within the 1 MiB format probe limit",
        { constraint: "file_format_rejected" },
      );
  }
  return undefined;
};

const isArchiveFormat = (
  format: TargetFormatsOfKind<"archive" | "artifact">,
): format is TargetFormatsOfKind<"archive"> =>
  BINARY_TARGET_FORMAT_KINDS[format] === "archive";

const claimsLeadingExecutableHeader = async (
  handle: FileHandle,
  size: number,
  signal?: AbortSignal,
): Promise<boolean> =>
  claimsExecutableHeader(
    Buffer.from(await readHandleRange(handle, 0, Math.min(size, 4096), signal)),
    size,
  );

const readLeadingBytes = async (
  handle: FileHandle,
  size: number,
  path: string,
  signal?: AbortSignal,
): Promise<Uint8Array> => {
  const bytes = Buffer.allocUnsafe(size);
  let position = 0;
  while (position < size) {
    throwIfTargetResolutionCancelled(signal);
    const observed = await handle.read(
      bytes,
      position,
      size - position,
      position,
    );
    if (observed.bytesRead === 0)
      throw new BinaryTargetError(path, "target changed while being read");
    position += observed.bytesRead;
  }
  return bytes;
};

const sha256Handle = async (
  source: StableRegularFileDescriptor,
  path: string,
  signal?: AbortSignal,
): Promise<string> => {
  try {
    return (
      await hashStableRegularFileDescriptor(source, path, {
        symlinks: "reject",
        ...(signal === undefined ? {} : { signal }),
      })
    ).sha256;
  } catch (cause: unknown) {
    if (cause instanceof RegularFileOperationCancelled)
      throw cancelledBy("resolve_binary_target", carriedReason(cause.reason));
    if (cause instanceof RegularFileChangedError)
      throw new BinaryTargetError(path, "target changed while being read", {
        cause,
      });
    throw cause;
  }
};

const resolveAppBundle = async (
  path: string,
  options: Pick<BinaryTargetResolverOptions, "resources" | "signal">,
): Promise<Result<ResolvedAppBundle, BinaryTargetError>> => {
  const metadata = await stat(path);
  if (!metadata.isDirectory()) return ok({ executable: path });
  if (openableAppleBundleExtension(extname(path)) !== undefined)
    return resolveAppleBundleExecutable(path, options);
  if (isUnopenedAppleBundleExtension(extname(path)))
    return err(
      new BinaryTargetError(
        path,
        `${extname(path)} bundle directories are not opened by this route; it opens ${OPENABLE_APPLE_BUNDLE_TYPES_TEXT} bundle directories`,
        { constraint: "bundle_type_unsupported" },
      ),
    );
  return err(
    new BinaryTargetError(
      path,
      "this opening route requires a file or a supported Apple bundle directory",
      {
        constraint: "directory_requires_file",
      },
    ),
  );
};
