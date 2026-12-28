import {
  recognizeArtifactDocument,
  type ArtifactDocumentFormat,
} from "./artifactDocument.js";
import { hasBamlHeader } from "./managed/baml.js";
import { hasDelphiMapHeader } from "./native/delphiMapSyntax.js";
import { hasLabviewRsrcHeader } from "./labview/labviewArtifact.js";
import type { ArtifactFormatId } from "./artifactGraph.js";
import {
  ANDROID_BOOT_MAGIC,
  hasAndroidBootImageMagic,
  hasAndroidBootImageMagicPrefix,
} from "./androidBootImageFormat.js";
import {
  hasAndroidDtboMagic,
  hasTruncatedAndroidDtboMagic,
} from "./firmware/androidDtboFormat.js";
import {
  endsInsideBinaryPlistMagic,
  hasBinaryPlistHeaderPrefix,
} from "./apple/appleArchiveFormat.js";
import { hasImage4Prefix, image4TruncatedMagicPrefix } from "./apple/image4.js";
import { hasApplePefMagic, hasTruncatedApplePefMagic } from "./apple/pef.js";
import {
  hasDfuSePrefix,
  isDfuSeFile,
  isTruncatedDfuSe,
} from "./firmware/dfuse.js";
import { ESP8266_REFUSAL, recognizeEspImage } from "./firmware/espImage.js";
import { hasFitImagesNode } from "./firmware/fitImage.js";
import {
  MCUBOOT_LEGACY_V1_MAGIC,
  MCUBOOT_MAGIC,
  MCUBOOT_V1_REFUSAL,
  recognizeMcubootPrefix,
} from "./firmware/mcuboot.js";
import {
  hasMatterOtaIdentifier,
  parseMatterOtaPrefix,
} from "./firmware/matterOta.js";
import {
  hasZigbeeOtaIdentifier,
  parseZigbeeOtaHeader,
} from "./firmware/zigbeeOta.js";
import { detectHexRecordEncoding } from "./firmware/hexRecords.js";
import { recognizeUf2 } from "./firmware/uf2.js";
import { observeGodotPckHeader } from "./godotPckFormat.js";
import { hasQtResourceMagic } from "./qtResourceFormat.js";
import { nesContainerFormat, parseInesLayout } from "./inesContainer.js";
import { type MegaDriveLayout, recognizeMegaDriveRom } from "./megaDriveRom.js";
import { hasGameBoyRomSignature } from "./gameBoyRomHeader.js";
import { gbaRomRecognition } from "./gbaRomHeader.js";
import { n64RomRecognition } from "./n64Rom.js";
import { psxExeRecognition } from "./psxExe.js";
import { hasLuaBytecodeHeader } from "./luaBytecode.js";
import { hasNdsHeader } from "./ndsRom.js";
import {
  hasIso9660Signature,
  ISO9660_DESCRIPTOR_OFFSET,
  ISO9660_RECOGNITION_BYTES,
} from "./iso9660/iso9660Structures.js";
import { recognizeAndroidOtaPayload } from "./firmware/androidOtaPayload.js";
import { hasAndroidVbmetaMagic } from "./firmware/androidVbmeta.js";
import { hasAndroidSuperGeometry } from "./firmware/androidSuperImage.js";
import { recognizeAndroidSparseImage } from "./firmware/androidSparseImage.js";
import { recognizeUbiImage } from "./firmware/ubiImage.js";
import { hasRenpyArchiveHeader } from "./renpyArchive.js";
import { hasAnvilRegionHeader } from "./anvilRegion.js";
import { hasExt4Superblock } from "./firmware/ext4Image.js";
import { hasErofsSuperblock } from "./firmware/erofsImage.js";
import { hasRomfsMagic } from "./firmware/romfs.js";
import { claimsExecutableHeader } from "./binaryTarget.js";
import { hasQualcommMbnFilename } from "./artifactNameSelection.js";
import {
  hasQualcommMbnHeader,
  inspectQualcommMbnImage,
} from "./qualcommMbnImage.js";
import { hasUImageMagic } from "./uimageFormat.js";
import { amigaHunkPrefixDecision } from "./amigaHunk.js";
import { hasBfltMagic } from "./bfltExecutable.js";
import { hasMqlProgramMagic } from "./mqlProgram.js";
import {
  hasNroMagic,
  hasNsoMagic,
  parseNroHeader,
  parseNsoHeader,
} from "./switchExecutable.js";
import { observeUnityFsHeader, unityFsBundleExtent } from "./unityfsFormat.js";
import { hasMftFileRecordHeader } from "./windows/ntfsMft.js";
import { recognizesPrefetchCapture } from "./windows/prefetchFormat.js";
import { hasSystemdJournalHeader } from "./linux/systemdJournal.js";
import { hasAuditdLogRecord } from "./linux/auditdLog.js";
import {
  hasKubernetesAuditEvent,
  kubernetesAuditNeedsMore,
} from "./linux/kubernetesAuditEventProbe.js";
import { hasWindowsShortcutHeader } from "./windows/windowsShortcutHeader.js";
import { BinaryFormatFailure } from "./binaryContainer.js";
import {
  hasDevicetreeMagic,
  hasDevicetreeMagicOnly,
  readDevicetreeHeader,
} from "./firmware/devicetreeHeader.js";
import { hasEspNvsHeader } from "./firmware/espNvsParser.js";
import { hasDotnetResourcesHeader } from "./managed/dotnetResources.js";
import { recognizeArPrefix } from "./arFormat.js";
import { hasHermesBytecodeHeader } from "./javascript/hermesBytecode.js";
import { observePythonBytecodePrefix } from "./python/pythonBytecodeIdentity.js";
import { hasEvtxHeader } from "./evtxArchive/evtxArchiveFormat.js";
import { hasWindowsMinidumpSignature } from "./native/windowsMinidumpFormat.js";
import { hasNetTraceHeader } from "./netTrace/netTraceFormat.js";
import { hasSqliteHeader } from "./sqliteFormat.js";
import {
  hasTarMarkerInShortFile,
  hasTruncatedTarHeader,
  recognizeTarPrefix,
} from "./tarFormat.js";
import {
  endsInsideDdsMagic,
  endsInsideGlbMagic,
  hasDdsHeader,
  hasGlbHeader,
  hasKtx1Identifier,
  hasKtx2Identifier,
} from "./gpuAssetFormats.js";
import {
  hasBink2Header,
  hasOggOpusHeader,
  hasRiffXma2Header,
  hasTruncatedVulkanPipelineCacheMagic,
  hasVulkanPipelineCacheHeader,
} from "./mediaAssetFormats.js";
import { jimageByteOrder } from "./jimageFormat.js";
import { hasWxapkgEncryptedMagic, hasWxapkgMagic } from "./wxapkgFormat.js";
import { swfSignature, truncatedSwfSignature } from "./swfSignature.js";
import { hasZipSignature } from "./zipPackageFormat.js";

export const STANDALONE_ARTIFACT_FORMATS = [
  "evtx",
  "nettrace",
  "windows-minidump",
  "sqlite",
  "windows-shortcut",
  "python-pyc",
  "delphi-map",
  "maven-pom",
  "openapi-json",
  "baml",
  "devicetree",
  "esp-nvs",
  "deb",
  "labview-rsrc",
] as const;

export type StandaloneArtifactFormat =
  (typeof STANDALONE_ARTIFACT_FORMATS)[number];

export const isStandaloneArtifactFormat = (
  format: string,
): format is StandaloneArtifactFormat =>
  (STANDALONE_ARTIFACT_FORMATS as readonly string[]).includes(format);

export interface ArtifactRecognitionInput {
  readonly prefix: Buffer;
  readonly fileSize: number;
  readonly suffix?: Uint8Array | undefined;
  readonly espFlashLayout?: boolean | undefined;
  /**
   * The bytes at the first ISO 9660 volume descriptor (sector 16), when the
   * route has read them and the prefix does not reach them.
   */
  readonly iso9660Descriptor?: Uint8Array | undefined;
  readonly documentFormat?: ArtifactDocumentFormat | null | undefined;
  readonly kubernetesAuditEvent?: boolean | undefined;
}

type Recognition<Format extends ArtifactFormatId> =
  | {
      readonly state: "signature";
      readonly format: Format;
    }
  | {
      readonly state: "recognized" | "needs-input";
      readonly format: Format;
    }
  | {
      readonly state: "refused";
      readonly format: Format;
      readonly reason: string;
    };

type ArtifactClaim = NonNullable<
  ReturnType<(typeof ARTIFACT_FORMAT_RECOGNIZERS)[number]>
>;

type IndexedFallback = Extract<
  ArtifactClaim,
  { state: "refused" | "signature" }
> & {
  readonly index: number;
};

interface RecognitionCursor {
  readonly index: number;
  readonly fallback?: IndexedFallback;
}

export type ArtifactFormatRecognition = Exclude<
  ArtifactClaim,
  { state: "signature" }
> &
  RecognitionCursor;

type ArtifactFormatRecognizer<Format extends ArtifactFormatId> = (
  input: ArtifactRecognitionInput,
) => Recognition<Format> | undefined;

const when =
  <Format extends ArtifactFormatId>(
    format: Format,
    claims: (prefix: Buffer) => boolean,
  ): ArtifactFormatRecognizer<Format> =>
  ({ prefix }) =>
    claims(prefix) ? { state: "recognized", format } : undefined;

const whenClaimed =
  <Format extends ArtifactFormatId>(
    format: Format,
    recognize: (
      prefix: Buffer,
      fileSize: number,
    ) =>
      | { state: "recognized" }
      | { state: "refused"; reason: string }
      | undefined,
  ): ArtifactFormatRecognizer<Format> =>
  ({ prefix, fileSize }) => {
    const claim = recognize(prefix, fileSize);
    if (claim === undefined) return undefined;
    return claim.state === "recognized"
      ? { state: "recognized", format }
      : { state: "refused", format, reason: claim.reason };
  };

const MCUBOOT_MAGIC_BYTES = 4;

const hasCutMcubootMagic = (prefix: Uint8Array, fileSize: number): boolean => {
  if (fileSize < 1 || fileSize >= MCUBOOT_MAGIC_BYTES) return false;
  if (prefix.length !== fileSize) return false;
  return [MCUBOOT_MAGIC, MCUBOOT_LEGACY_V1_MAGIC].some((magic) =>
    prefix.every((byte, index) => byte === ((magic >>> (index * 8)) & 0xff)),
  );
};

const megaDriveLayout = (
  prefix: Buffer,
  fileSize: number,
): MegaDriveLayout | undefined => {
  const layout = recognizeMegaDriveRom(prefix, fileSize);
  return layout !== undefined && !claimsExecutableHeader(prefix, fileSize)
    ? layout
    : undefined;
};

export const recognizeArchiveHeader = ({
  prefix,
  fileSize,
}: Pick<ArtifactRecognitionInput, "prefix" | "fileSize">) => {
  const tar = recognizeTarPrefix(prefix);
  if (tar?.state === "recognized" || hasTruncatedTarHeader(prefix, fileSize))
    return { state: "recognized", format: "tar" } as const;
  if (hasZipSignature(prefix))
    return { state: "recognized", format: "zip" } as const;
  if (nesContainerFormat(prefix) !== undefined) {
    const layout = parseInesLayout(prefix, fileSize);
    return layout.ok ||
      (layout.error.kind === "truncated" && layout.error.field === "header")
      ? ({ state: "recognized", format: "ines" } as const)
      : ({
          state: "refused",
          format: "ines",
          reason: layout.error.detail,
        } as const);
  }
  return tar === undefined ? undefined : ({ ...tar, format: "tar" } as const);
};

export const ARTIFACT_FORMAT_RECOGNIZERS = [
  recognizeArchiveHeader,
  whenClaimed("n64-rom", n64RomRecognition),
  whenClaimed("psx-exe", psxExeRecognition),
  ({ prefix, fileSize }) => {
    const header = observeGodotPckHeader(prefix, fileSize);
    if (header === undefined) return undefined;
    return header.state === "complete"
      ? { state: "recognized", format: "godot-pck" }
      : { state: "signature", format: "godot-pck" };
  },
  ({ prefix, fileSize }) => {
    const header = observeUnityFsHeader(prefix, fileSize);
    if (header === undefined) return undefined;
    return header.state === "complete" &&
      unityFsBundleExtent(header.facts, fileSize).ok
      ? { state: "recognized", format: "unityfs" }
      : { state: "signature", format: "unityfs" };
  },
  ({ prefix, fileSize }) =>
    hasWxapkgEncryptedMagic(prefix, fileSize) || hasWxapkgMagic(prefix)
      ? { state: "recognized", format: "wxapkg" }
      : undefined,
  ({ prefix }) =>
    jimageByteOrder(prefix) === undefined
      ? undefined
      : { state: "recognized", format: "jimage" },
  ({ prefix, fileSize }) =>
    hasImage4Prefix(prefix) ||
    image4TruncatedMagicPrefix(prefix, fileSize) !== undefined
      ? { state: "recognized", format: "apple-img4" }
      : undefined,
  ({ prefix, fileSize }) =>
    hasApplePefMagic(prefix) || hasTruncatedApplePefMagic(prefix, fileSize)
      ? { state: "recognized", format: "apple-pef" }
      : undefined,
  ({ prefix, fileSize }) =>
    hasMqlProgramMagic(prefix, fileSize)
      ? { state: "recognized", format: "mql-program" }
      : undefined,
  ({ prefix, fileSize }) =>
    hasRenpyArchiveHeader(prefix, fileSize)
      ? { state: "recognized", format: "renpy-archive" }
      : undefined,
  ({ prefix, fileSize }) =>
    hasRomfsMagic(prefix, fileSize)
      ? { state: "recognized", format: "romfs" }
      : undefined,
  ({ prefix, fileSize }) =>
    hasDdsHeader(prefix) || endsInsideDdsMagic(prefix, fileSize)
      ? { state: "recognized", format: "dds" }
      : undefined,
  ({ prefix, fileSize }) =>
    hasGlbHeader(prefix) || endsInsideGlbMagic(prefix, fileSize)
      ? { state: "recognized", format: "glb" }
      : undefined,
  ({ prefix, fileSize }) =>
    hasKtx1Identifier(prefix, fileSize)
      ? { state: "recognized", format: "ktx" }
      : undefined,
  ({ prefix, fileSize }) =>
    hasKtx2Identifier(prefix, fileSize)
      ? { state: "recognized", format: "ktx2" }
      : undefined,
  ({ prefix, fileSize }) =>
    hasOggOpusHeader(prefix, fileSize)
      ? { state: "recognized", format: "ogg-opus" }
      : undefined,
  when("riff-xma2", hasRiffXma2Header),
  when("bink2", hasBink2Header),
  ({ prefix, fileSize }) =>
    hasVulkanPipelineCacheHeader(prefix) ||
    hasTruncatedVulkanPipelineCacheMagic(prefix, fileSize)
      ? { state: "recognized", format: "vulkan-pipeline-cache" }
      : undefined,
  ({ prefix, fileSize }) =>
    hasUImageMagic(prefix, fileSize)
      ? { state: "recognized", format: "uimage" }
      : undefined,
  ({ prefix, fileSize }) => {
    const mcuboot = recognizeMcubootPrefix(prefix);
    if (mcuboot === undefined)
      return hasCutMcubootMagic(prefix, fileSize)
        ? { state: "recognized", format: "mcuboot" }
        : undefined;
    return mcuboot === "mcuboot"
      ? { state: "recognized", format: "mcuboot" }
      : { state: "refused", format: "mcuboot", reason: MCUBOOT_V1_REFUSAL };
  },
  ({ prefix, fileSize }) => {
    if (!hasZigbeeOtaIdentifier(prefix)) return undefined;
    const header = parseZigbeeOtaHeader(prefix);
    return header.ok && header.value.totalImageSize <= fileSize
      ? { state: "recognized", format: "zigbee-ota" }
      : { state: "signature", format: "zigbee-ota" };
  },
  ({ prefix, fileSize }) => {
    if (!hasMatterOtaIdentifier(prefix)) return undefined;
    const file = parseMatterOtaPrefix(prefix);
    return file.ok && file.value.totalSize <= fileSize
      ? { state: "recognized", format: "matter-ota" }
      : { state: "signature", format: "matter-ota" };
  },
  ({ prefix, fileSize }) => {
    if (!hasNsoMagic(prefix, fileSize)) return undefined;
    const header = parseNsoHeader(prefix, fileSize);
    return header.ok &&
      header.value.segments.some((segment) => segment.fileSize > 0) &&
      header.value.segments.every((segment) => !segment.truncated)
      ? { state: "recognized", format: "nso" }
      : { state: "signature", format: "nso" };
  },
  ({ prefix, fileSize }) => {
    if (!hasNroMagic(prefix, fileSize)) return undefined;
    const header = parseNroHeader(prefix, fileSize);
    return header.ok && header.value.size <= fileSize
      ? { state: "recognized", format: "nro" }
      : { state: "signature", format: "nro" };
  },
  ({ prefix, fileSize }) =>
    hasAndroidBootImageMagic(prefix) ||
    (fileSize < ANDROID_BOOT_MAGIC.length &&
      hasAndroidBootImageMagicPrefix(prefix))
      ? { state: "recognized", format: "android-boot-image" }
      : undefined,
  ({ prefix, fileSize }) =>
    hasAndroidDtboMagic(prefix) ||
    hasTruncatedAndroidDtboMagic(prefix, fileSize)
      ? { state: "recognized", format: "android-dtbo" }
      : undefined,
  ({ prefix, fileSize }) =>
    hasAndroidVbmetaMagic(prefix, fileSize)
      ? { state: "recognized", format: "android-vbmeta" }
      : undefined,
  whenClaimed("android-ota-payload", recognizeAndroidOtaPayload),
  whenClaimed("ubi-image", recognizeUbiImage),
  whenClaimed("android-sparse-image", recognizeAndroidSparseImage),
  ({ prefix }) => {
    const format = detectHexRecordEncoding(prefix);
    return format === undefined ? undefined : { state: "recognized", format };
  },
  whenClaimed("uf2", recognizeUf2),
  ({ prefix, fileSize }) => {
    const claim = amigaHunkPrefixDecision(prefix, fileSize);
    if (claim === undefined) return undefined;
    return claim.state === "recognized"
      ? { state: "recognized", format: "amiga-hunk" }
      : {
          state: "needs-input",
          format: "amiga-hunk",
          neededPrefixBytes: claim.bytes,
        };
  },
  ({ prefix, fileSize }) =>
    hasBfltMagic(prefix, fileSize)
      ? { state: "recognized", format: "bflt" }
      : undefined,
  ({ prefix, suffix, fileSize }) => {
    if (isTruncatedDfuSe(prefix, fileSize))
      return { state: "recognized", format: "dfuse" };
    if (!hasDfuSePrefix(prefix)) return undefined;
    if (suffix === undefined) return { state: "needs-input", format: "dfuse" };
    return isDfuSeFile(prefix, suffix, fileSize)
      ? { state: "recognized", format: "dfuse" }
      : undefined;
  },
  ({ prefix, fileSize, iso9660Descriptor }) => {
    if (fileSize < ISO9660_RECOGNITION_BYTES) return undefined;
    const end = ISO9660_RECOGNITION_BYTES;
    const descriptor =
      iso9660Descriptor ??
      (prefix.length >= end
        ? prefix.subarray(ISO9660_DESCRIPTOR_OFFSET, end)
        : undefined);
    if (descriptor === undefined)
      return { state: "needs-input", format: "iso9660" };
    return hasIso9660Signature(descriptor)
      ? { state: "recognized", format: "iso9660" }
      : undefined;
  },
  ({ prefix, fileSize }) =>
    megaDriveLayout(prefix, fileSize) === "smd"
      ? { state: "recognized", format: "mega-drive-rom" }
      : undefined,
  ({ espFlashLayout }) =>
    espFlashLayout === undefined
      ? { state: "needs-input", format: "esp-flash-image" }
      : espFlashLayout
        ? { state: "recognized", format: "esp-flash-image" }
        : undefined,
  ({ prefix, fileSize }) => {
    const esp = recognizeEspImage(prefix, fileSize);
    if (esp === undefined) return undefined;
    return esp === "esp-image"
      ? { state: "recognized", format: "esp-image" }
      : { state: "refused", format: "esp-image", reason: ESP8266_REFUSAL };
  },
  when("fit", hasFitImagesNode),
  ({ prefix, fileSize }) =>
    recognizesPrefetchCapture(prefix, fileSize)
      ? { state: "recognized", format: "windows-prefetch" }
      : undefined,
  ({ prefix, fileSize }) =>
    swfSignature(prefix) !== undefined ||
    truncatedSwfSignature(prefix, fileSize) !== undefined
      ? { state: "recognized", format: "swf" }
      : undefined,
  ({ prefix, fileSize }) =>
    hasMftFileRecordHeader(prefix, fileSize)
      ? { state: "recognized", format: "ntfs-mft" }
      : undefined,
  ({ prefix, fileSize }) =>
    hasSystemdJournalHeader(prefix, fileSize)
      ? { state: "recognized", format: "systemd-journal" }
      : undefined,
  ({ prefix, fileSize }) =>
    hasAuditdLogRecord(prefix, fileSize)
      ? { state: "recognized", format: "auditd-log" }
      : undefined,
  ({ prefix, fileSize, kubernetesAuditEvent }) => {
    if (
      kubernetesAuditEvent === undefined &&
      kubernetesAuditNeedsMore(prefix, fileSize)
    )
      return { state: "needs-input", format: "kubernetes-audit-log" };
    return (kubernetesAuditEvent ?? hasKubernetesAuditEvent(prefix, fileSize))
      ? { state: "recognized", format: "kubernetes-audit-log" }
      : undefined;
  },
  ({ prefix, fileSize }) =>
    hasEvtxHeader(prefix, fileSize)
      ? { state: "recognized", format: "evtx" }
      : undefined,
  when("nettrace", hasNetTraceHeader),
  when("windows-minidump", hasWindowsMinidumpSignature),
  when("sqlite", hasSqliteHeader),
  ({ prefix, fileSize }) =>
    hasHermesBytecodeHeader(prefix, fileSize)
      ? { state: "recognized", format: "hermes-bytecode" }
      : undefined,
  ({ prefix, fileSize }) =>
    hasWindowsShortcutHeader(prefix, fileSize)
      ? { state: "recognized", format: "windows-shortcut" }
      : undefined,
  ({ prefix }) => {
    const ar = recognizeArPrefix(prefix);
    if (ar === undefined) return undefined;
    return ar.hasMemberHeader
      ? { state: "recognized", format: ar.format }
      : { state: "signature", format: "ar" };
  },
  ({ prefix, fileSize }) =>
    hasDotnetResourcesHeader(prefix, fileSize)
      ? { state: "recognized", format: "dotnet-resources" }
      : undefined,
  ({ prefix, fileSize }) =>
    hasEspNvsHeader(prefix, fileSize)
      ? { state: "recognized", format: "esp-nvs" }
      : undefined,
  ({ prefix, fileSize }) =>
    hasBamlHeader(prefix, fileSize)
      ? { state: "recognized", format: "baml" }
      : undefined,
  when("lua-bytecode", hasLuaBytecodeHeader),
  when("python-pyc", (prefix) => {
    const observed = observePythonBytecodePrefix(prefix);
    return observed.state === "framed" && observed.identity !== null;
  }),
  ({ prefix, fileSize }) => {
    if (hasDevicetreeMagicOnly(prefix, fileSize))
      return { state: "recognized", format: "devicetree" };
    if (!hasDevicetreeMagic(prefix)) return undefined;
    try {
      readDevicetreeHeader(prefix);
    } catch (cause: unknown) {
      if (!(cause instanceof BinaryFormatFailure)) throw cause;
      return {
        state: "refused",
        format: "devicetree",
        reason: cause.message,
      };
    }
    return { state: "recognized", format: "devicetree" };
  },
  ({ prefix, fileSize }) =>
    hasLabviewRsrcHeader(prefix, fileSize)
      ? { state: "recognized", format: "labview-rsrc" }
      : undefined,
  ({ prefix, fileSize }) =>
    hasBinaryPlistHeaderPrefix(prefix) ||
    endsInsideBinaryPlistMagic(prefix, fileSize)
      ? { state: "recognized", format: "plist" }
      : undefined,
  ({ prefix, fileSize }) =>
    megaDriveLayout(prefix, fileSize) === "plain"
      ? { state: "recognized", format: "mega-drive-rom" }
      : undefined,
  ({ prefix, fileSize }) =>
    hasAndroidSuperGeometry(prefix, fileSize) &&
    !claimsExecutableHeader(prefix, fileSize)
      ? { state: "recognized", format: "android-super-image" }
      : undefined,
  ({ prefix, fileSize }) =>
    hasExt4Superblock(prefix, fileSize) &&
    !claimsExecutableHeader(prefix, fileSize)
      ? { state: "recognized", format: "ext4" }
      : undefined,
  ({ prefix, fileSize }) =>
    hasErofsSuperblock(prefix) && !claimsExecutableHeader(prefix, fileSize)
      ? { state: "recognized", format: "erofs" }
      : undefined,
  when("qt-rcc", hasQtResourceMagic),
  when("game-boy-rom", hasGameBoyRomSignature),
  whenClaimed("gba-rom", gbaRomRecognition),
  when("nds", hasNdsHeader),
  ({ prefix, fileSize }) =>
    hasQualcommMbnHeader(prefix, fileSize) &&
    !claimsExecutableHeader(prefix, fileSize)
      ? { state: "recognized", format: "qualcomm-mbn" }
      : undefined,
  ({ prefix, fileSize }) =>
    hasDelphiMapHeader(prefix, fileSize)
      ? { state: "recognized", format: "delphi-map" }
      : undefined,
  ({ prefix, fileSize }) =>
    hasTarMarkerInShortFile(prefix, fileSize)
      ? { state: "signature", format: "tar" }
      : undefined,
  ({ prefix, fileSize }) =>
    hasAnvilRegionHeader(prefix, fileSize) &&
    !claimsExecutableHeader(prefix, fileSize)
      ? { state: "recognized", format: "anvil-region" }
      : undefined,
  recognizeArtifactDocument,
] as const satisfies readonly ArtifactFormatRecognizer<ArtifactFormatId>[];

export type RecognizedArtifactFormat = ArtifactClaim["format"];

export const isTruncatedQualcommMbnSelection = (
  selectedPath: string,
  prefix: Buffer,
  fileSize: number,
): boolean =>
  hasQualcommMbnFilename(selectedPath) &&
  inspectQualcommMbnImage(prefix, fileSize).kind === "truncated" &&
  !claimsExecutableHeader(prefix, fileSize);

const selectArtifactFormat = (
  input: ArtifactRecognitionInput,
  mode: "resolve" | "bounded",
  cursor?: RecognitionCursor,
): ArtifactFormatRecognition | undefined => {
  let fallback = cursor?.fallback;
  for (
    let index = cursor?.index ?? 0;
    index < ARTIFACT_FORMAT_RECOGNIZERS.length;
    index++
  ) {
    const claim = ARTIFACT_FORMAT_RECOGNIZERS[index]!(input);
    if (claim === undefined) continue;
    if (claim.state === "signature") {
      if (fallback?.state !== "signature") fallback = { ...claim, index };
      continue;
    }
    if (claim.state === "refused") {
      fallback ??= { ...claim, index };
      continue;
    }
    if (
      mode === "bounded" &&
      (claim.state === "needs-input" || claim.format === "esp-flash-image")
    )
      continue;
    if (claim.state === "needs-input" && fallback !== undefined)
      return { ...claim, index, fallback };
    return { ...claim, index };
  }
  return fallback?.state === "signature"
    ? { ...fallback, state: "recognized" }
    : fallback;
};

export const recognizeArtifactFormat = (
  input: ArtifactRecognitionInput,
  cursor?: RecognitionCursor,
): ArtifactFormatRecognition | undefined =>
  selectArtifactFormat(input, "resolve", cursor);

export const recognizeBoundedArtifactFormat = (
  input: Omit<ArtifactRecognitionInput, "espFlashLayout"> & {
    readonly xmlPlistSignature: boolean;
  },
): Exclude<RecognizedArtifactFormat, "esp-flash-image"> | undefined => {
  const claim = selectArtifactFormat(input, "bounded");
  if (claim?.state === "recognized" && claim.format !== "esp-flash-image")
    return claim.format;
  return input.xmlPlistSignature ? "plist" : undefined;
};

/**
 * Whether a bounded prefix alone lets the table recognize a format. Claims
 * that need more input or refuse do not count. The whole-file firmware probe
 * asks this first, so inventory classification and binary target resolution
 * both rank the table above it: an ISO 9660 image keeps its tree even when a
 * sector-aligned file inside it is a complete UEFI firmware volume.
 */
export const recognizesArtifactPrefix = (
  prefix: Buffer,
  fileSize: number,
): boolean =>
  recognizeBoundedArtifactFormat({
    prefix,
    fileSize,
    xmlPlistSignature: false,
  }) !== undefined;
