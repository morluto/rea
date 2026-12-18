import { probeUefiFlashImage } from "../../uefi/UefiFormatProbe.js";
import {
  createCachedPrefixReader,
  readFileHandleRange,
} from "../../filesystem/readFileHandleRange.js";
import {
  artifactOperationCause,
  ArtifactReaderFailure,
  openRootArtifact,
  releaseRootArtifact,
  abortIfNeeded,
  assertArtifactSelectedSource,
  artifactFormatFailure,
  truncatedArtifact,
  unsupportedArtifact,
} from "../../resources/index.js";
import {
  resolveArtifactReaderLimits,
  type ArtifactReaderLimits,
} from "../../domain/artifactReaderLimits.js";
import type {
  ArtifactReaderAdmission,
  ArtifactFormatAdmission,
} from "../ArtifactReaderAdmission.js";
import {
  locateEspFlashLayout,
  type EspFlashSelection,
} from "../../domain/firmware/espFlashLocation.js";
import { artifactNameForClassification } from "../../domain/artifactNameSelection.js";
import {
  isTruncatedQualcommMbnSelection,
  recognizeArchiveHeader,
} from "../../domain/artifactFormatRecognition.js";
import type { AsarHeaderAdmission } from "../../config/asarHeaderAdmission.js";
import { isTruncatedRiffXma2Selection } from "../../domain/mediaAssetFormats.js";
import {
  ArtifactEmbeddedFormatProbes,
  type ArtifactEmbeddedFormatProbeFacts,
} from "../ArtifactEmbeddedFormatProbes.js";
import type { BunStandaloneProbe } from "../bun/BunModuleGraphLayout.js";
import type { NodeSeaLocation } from "../nodeSea/NodeSeaLocation.js";
import type { PyInstallerCookie } from "../pyinstaller/CArchiveLayout.js";
import type { NuitkaLocatedStructure } from "../../domain/nuitka/NuitkaStructureProbe.js";
import {
  assertStableRegularFileIdentity,
  RegularFileChangedError,
  sameRegularFileState,
} from "../../filesystem/RegularFile.js";
import type { FileHandle } from "node:fs/promises";
import type { Stats } from "node:fs";
import type { StableRegularFileDescriptor } from "../../filesystem/RegularFile.js";
import type { OwnedFileHandle } from "../../filesystem/OwnedFileHandle.js";

import { decodeNodeSeaBlob } from "../nodeSea/NodeSeaBlob.js";
import { locatesQualcommMbnHashSegment } from "../QualcommMbnLocation.js";
import { readNodeSeaBlob } from "../nodeSea/NodeSeaLocation.js";
import { classifyArtifactContent } from "./ArtifactGraphConstruction.js";
import {
  MAX_PE_OPTIONAL_HEADER_BYTES,
  PE_RECORD_HEADER_BYTES,
  claimsExecutableHeader,
} from "../../domain/binaryTarget.js";
import { createArtifactClassificationProbe } from "../ArtifactClassificationProbe.js";
import type { ArtifactOccurrence } from "../../domain/artifactGraph.js";
import {
  hasTrailingZipArchive,
  zipRootPackageFormat,
} from "../../domain/zipPackageFormat.js";
import { artifactFormatDescriptor } from "../artifactFormats.js";
import { admitEsp8266ImageHeader } from "../../domain/firmware/espImage.js";
import { espImageReaderFailure } from "../EspImageArtifactReader.js";
import { BinaryReader, hasXarMagic } from "../../domain/binaryContainer.js";
import { hasTruncatedXarMagicPrefix } from "../../domain/macosPkgFormat.js";
import {
  classifyStableRootArtifactHandle,
  type HashResult,
} from "../ArtifactHash.js";
import type {
  ArtifactInventoryOptions,
  ArtifactInventoryRootNativeFacts,
} from "./types.js";
import { readFatSliceHeaders } from "../../domain/apple/machoContainer.js";
import { readJvmClassIdentity } from "../../domain/java/jvmClassFile.js";
import type { JvmClassMetadata } from "../../domain/formatMetadata/jvmClassMetadata.js";
import {
  hasDiskImageSignature,
  rawDiskImageHeaderTruncation,
} from "../../domain/apple/diskImageFormat.js";
import {
  DFUSE_SUFFIX_BYTES,
  hasDfuSePrefix,
} from "../../domain/firmware/dfuse.js";
import {
  dosMzFixedHeaderTruncation,
  observeMzWindowsHeader,
  type MzWindowsHeaderRecordEvidence,
} from "../../domain/dosMz.js";
import type { ArtifactClassificationEvidence } from "../ArtifactClassificationProbe.js";
import {
  ISO9660_DESCRIPTOR_OFFSET,
  ISO9660_RECOGNITION_BYTES,
  ISO9660_SIGNATURE_BYTES,
} from "../../domain/iso9660/iso9660Structures.js";

interface RootClassification {
  readonly format: ArtifactOccurrence["artifact_format"];
  readonly digest: HashResult | null;
}

type RootInventoryClassification = RootClassification & {
  readonly rootSource: RootInventorySource | undefined;
  readonly readerAdmission: ArtifactReaderAdmission | undefined;
  readonly rootNativeFacts?: ArtifactInventoryRootNativeFacts | undefined;
  readonly recognitionLimitations?: readonly string[];
  readonly jvmClass?: JvmClassMetadata;
  readonly recognitionNotes?: readonly string[];
};

const asRootNativeFormat = (
  format: string,
): ArtifactInventoryRootNativeFacts["nativeFormat"] =>
  format === "elf" ||
  format === "mach-o" ||
  format === "mach-o-universal" ||
  format === "pe"
    ? format
    : null;

export interface RootInventorySource extends StableRegularFileDescriptor {
  readonly owner: OwnedFileHandle;
}

export const classifyAndHashRootForInventory = async (
  path: string,
  directory: boolean,
  expectedMetadata: Stats,
  options: Pick<
    ArtifactInventoryOptions,
    | "resourceScope"
    | "signal"
    | "asarHeaderAdmission"
    | "selectedPath"
    | "expectedRootSha256"
    | "admittedJvmClass"
    | "espFlashSelection"
    | "selectedRootFormat"
    | "readerLimits"
    | "maxRootFileBytes"
    | "retainRootSource"
  >,
  probeFacts?: ArtifactEmbeddedFormatProbeFacts,
): Promise<RootInventoryClassification> => {
  if (directory && probeFacts !== undefined) {
    abortIfNeeded(options.signal);
    throw new ArtifactReaderFailure(
      "integrity",
      `Root artifact changed before inventory: ${path}`,
      { integrityCheck: "container-identity" },
    );
  }
  if (directory && options.expectedRootSha256 !== undefined)
    throw new ArtifactReaderFailure(
      "integrity",
      `Artifact root changed after target admission: expected an admitted file at ${path}, observed a directory`,
      {
        integrityCheck: "admitted-identity",
        userMessage:
          "The opened file was replaced by a directory. Select the intended artifact and reopen it before retrying.",
      },
    );
  if (directory)
    return {
      format: "directory",
      digest: null,
      rootSource: undefined,
      readerAdmission: undefined,
    };
  if (options.expectedRootSha256 !== undefined)
    await assertArtifactSelectedSource(path, options.selectedPath);
  const source = await openRootArtifact(
    path,
    options.resourceScope,
    options.signal,
  );
  const { handle, initial } = source;
  let outcome:
    | {
        readonly kind: "completed";
        readonly value: RootInventoryClassification;
      }
    | { readonly kind: "failed"; readonly cause: unknown };
  try {
    if (!sameRegularFileState(expectedMetadata, initial))
      throw new ArtifactReaderFailure(
        "integrity",
        `Root artifact changed before inventory: ${path}`,
        { integrityCheck: "container-identity" },
      );
    if (
      options.maxRootFileBytes !== undefined &&
      initial.size > options.maxRootFileBytes
    )
      throw new ArtifactReaderFailure(
        "limit",
        `Selected artifact exceeds byte limit (${String(initial.size)} > ${String(options.maxRootFileBytes)} bytes): ${path}`,
        { boundary: "file-size", observedBytes: BigInt(initial.size) },
      );
    const probes = new ArtifactEmbeddedFormatProbes(
      path,
      source,
      options.signal,
      probeFacts,
      options.readerLimits,
    );
    const admittedDigest =
      options.expectedRootSha256 === undefined
        ? undefined
        : await classifyStableRootArtifactHandle(
            path,
            handle,
            initial,
            options.signal,
          );
    if (admittedDigest !== undefined)
      assertAdmittedRootDigest(
        path,
        options.expectedRootSha256,
        admittedDigest.sha256,
      );
    const {
      admission: classified,
      rootNativeFacts,
      jvmClass,
    } = admittedDigest !== undefined && options.admittedJvmClass !== undefined
      ? {
          admission: options.admittedJvmClass.kind,
          rootNativeFacts: NO_ROOT_NATIVE_FACTS,
          jvmClass: options.admittedJvmClass,
        }
      : await classifyRootFormat(
          path,
          source,
          probes,
          options.signal,
          options.asarHeaderAdmission,
          options.selectedPath,
          options.espFlashSelection,
          options.selectedRootFormat,
          options.readerLimits,
        );
    const format =
      typeof classified === "string" ? classified : classified.kind;
    const digest =
      admittedDigest ??
      (await classifyStableRootArtifactHandle(
        path,
        handle,
        initial,
        options.signal,
      ));
    const retainSource =
      artifactFormatDescriptor(format)?.retainClassifiedSource === true;
    const recognitionLimitations = probes.recognitionLimitations();
    const recognitionNotes = probes.recognitionNotes();
    outcome = {
      kind: "completed",
      value: {
        format,
        digest,
        rootNativeFacts,
        ...(jvmClass === undefined ? {} : { jvmClass }),
        ...(recognitionLimitations.length === 0
          ? {}
          : { recognitionLimitations }),
        ...(recognitionNotes.length === 0 ? {} : { recognitionNotes }),
        rootSource:
          retainSource || options.retainRootSource === true
            ? source
            : undefined,
        readerAdmission:
          typeof classified !== "string"
            ? classified
            : retainSource
              ? source
              : undefined,
      },
    };
  } catch (cause: unknown) {
    outcome = { kind: "failed", cause };
  }
  if (outcome.kind === "failed" || outcome.value.rootSource === undefined) {
    await releaseRootArtifact(
      path,
      source.owner,
      options.resourceScope,
      outcome.kind === "completed"
        ? { kind: "completed", digest: outcome.value.digest }
        : outcome,
      options.signal,
    );
  }
  if (outcome.kind === "failed") throw outcome.cause;
  return outcome.value;
};

type DenoPresentProbe = Extract<
  Awaited<ReturnType<ArtifactEmbeddedFormatProbes["denoStandalone"]>>,
  { readonly status: "present" }
>;

export type EmbeddedExecutablePackage =
  | { readonly format: "deno-standalone"; readonly probe: DenoPresentProbe }
  | { readonly format: "node-sea"; readonly location: NodeSeaLocation }
  | {
      readonly format: "bun-standalone";
      readonly probe: Extract<
        BunStandaloneProbe,
        { readonly status: "present" }
      >;
    }
  | { readonly format: "dotnet-bundle"; readonly headerOffset: number }
  | { readonly format: "pyinstaller"; readonly cookie: PyInstallerCookie }
  | {
      readonly format: "nuitka";
      readonly structure: NuitkaLocatedStructure;
      readonly slices?: readonly NuitkaLocatedStructure[];
    };

interface ConfirmedRangeClaim {
  readonly format: string;
  readonly offset: number;
  readonly length: number | null;
  readonly evidence: readonly string[];
}

type NuitkaPayloadLocatedStructure = Exclude<
  NuitkaLocatedStructure,
  { layout: "metadata-only" }
>;

const claimsOverlappingNuitka = (
  claims: readonly ConfirmedRangeClaim[],
  structure: NuitkaPayloadLocatedStructure,
): ConfirmedRangeClaim[] => {
  const start = structure.payloadOffset;
  const end = structure.payloadOffset + structure.payloadLength;
  return claims.filter((claim) =>
    claim.length === null
      ? claim.offset >= start && claim.offset < end
      : claim.offset < end && claim.offset + claim.length > start,
  );
};

const describeRangeClaim = (claim: ConfirmedRangeClaim): string =>
  `${claim.format} at ${claim.offset}..${
    claim.length === null ? "?" : claim.offset + claim.length
  } (${claim.evidence.join(", ")})`;

export type EmbeddedExecutablePackageProbe =
  | {
      readonly status: "present";
      readonly package: EmbeddedExecutablePackage;
    }
  | { readonly status: "absent" }
  | {
      readonly status: "unknown";
      readonly limitations: readonly string[];
    };

export const classifyEmbeddedExecutablePackage = async (
  probes: ArtifactEmbeddedFormatProbes,
  nativeFormat: string,
  signal?: AbortSignal,
): Promise<EmbeddedExecutablePackageProbe> => {
  const sea = await probes.nodeSea();
  abortIfNeeded(signal);
  if (sea !== undefined)
    return {
      status: "present",
      package: { format: "node-sea", location: sea },
    };
  const bun = await probes.bunStandalone();
  if (bun.status === "present")
    return {
      status: "present",
      package: { format: "bun-standalone", probe: bun },
    };
  const deno = await probes.denoStandalone();
  if (deno.status === "present")
    return {
      status: "present",
      package: { format: "deno-standalone", probe: deno },
    };
  const packaged = await probes.pyInstaller();
  abortIfNeeded(signal);
  const nuitka = await probes.nuitka();
  const dotnetHeader =
    nativeFormat === "mach-o-universal"
      ? undefined
      : await probes.dotnetBundle();
  if (nuitka.status === "located") {
    const { structure } = nuitka;
    if (structure.layout === "metadata-only") {
      if (packaged === undefined && dotnetHeader === undefined)
        return {
          status: "present",
          package: { format: "nuitka", structure },
        };
    } else {
      const nestedPackaged =
        packaged !== undefined &&
        (await probes.nestedInNuitkaStreamMember(
          { offset: packaged.archiveStart, length: packaged.packageLength },
          [structure, ...(nuitka.slices ?? [])],
        ));
      const claims: ConfirmedRangeClaim[] = [
        ...(packaged === undefined || nestedPackaged
          ? []
          : [
              {
                format: "pyinstaller",
                offset: packaged.archiveStart,
                length: packaged.packageLength,
                evidence: ["carchive-cookie"],
              },
            ]),
        ...(dotnetHeader === undefined
          ? []
          : [
              {
                format: "dotnet-bundle",
                offset: dotnetHeader,
                length: null,
                evidence: ["managed-bundle-header"],
              },
            ]),
      ];
      const overlapping = claimsOverlappingNuitka(claims, structure);
      if (overlapping.length > 0) {
        throw unsupportedArtifact(
          "nuitka",
          `Embedded format ranges overlap without provable nesting: nuitka (${structure.layout}, carrier ${structure.carrier}) payload at ${structure.payloadOffset}..${structure.payloadOffset + structure.payloadLength} and ${overlapping.map(describeRangeClaim).join(", ")}.`,
          {
            offset: structure.payloadOffset,
            field: "payload",
            undecodedContent: true,
          },
        );
      }
      if (claims.length === 0)
        return {
          status: "present",
          package: {
            format: "nuitka",
            structure,
            ...(nuitka.slices === undefined ? {} : { slices: nuitka.slices }),
          },
        };
    }
  }
  if (nuitka.status === "limited") {
    const expandedRefusal = probes.nuitkaExpandedBudgetFailure(nuitka);
    if (
      expandedRefusal !== undefined &&
      packaged === undefined &&
      dotnetHeader === undefined
    )
      throw expandedRefusal;
  }
  if (nativeFormat !== "mach-o-universal" && dotnetHeader !== undefined)
    return {
      status: "present",
      package: { format: "dotnet-bundle", headerOffset: dotnetHeader },
    };
  if (packaged !== undefined)
    return {
      status: "present",
      package: { format: "pyinstaller", cookie: packaged },
    };
  const limitations = probes.recognitionLimitations();
  if (limitations.length > 0) return { status: "unknown", limitations };
  return { status: "absent" };
};

export const hasEmbeddedManagedResources = async (
  probes: ArtifactEmbeddedFormatProbes,
): Promise<boolean> => {
  const managed = await probes.managedImage();
  if (managed.state === "invalid") throw artifactFormatFailure(managed.failure);
  return managed.state === "located" && managed.location.resources !== null;
};

const NO_ROOT_NATIVE_FACTS: ArtifactInventoryRootNativeFacts = {
  nativeFormat: null,
  malformedPe: false,
};

const JVM_CLASS_MAGIC = Buffer.from([0xca, 0xfe, 0xba, 0xbe]);
const JVM_CLASS_HEADER_BYTES = 8;
const hasCutJvmClassMagic = (prefix: Uint8Array, fileSize: number): boolean =>
  prefix.length > 0 &&
  prefix.length === fileSize &&
  prefix.length < JVM_CLASS_MAGIC.length &&
  JVM_CLASS_MAGIC.subarray(0, prefix.length).equals(prefix);

const readRootHeaderEvidence = async (
  handle: FileHandle,
  evidence: ArtifactClassificationEvidence,
  archiveBytes: number,
  signal?: AbortSignal,
): Promise<ArtifactClassificationEvidence> => {
  const fatEvidence = await readRootFatSliceHeaders(handle, evidence, signal);
  const mzWindowsHeaderRecord = await readRootMzWindowsHeaderRecord(
    handle,
    fatEvidence,
    archiveBytes,
    signal,
  );
  const mzWindowsHeaderSignature =
    mzWindowsHeaderRecord === undefined
      ? fatEvidence.mzWindowsHeaderSignature
      : {
          offset: mzWindowsHeaderRecord.offset,
          bytes: mzWindowsHeaderRecord.bytes.subarray(0, 4),
        };
  return {
    ...fatEvidence,
    ...(mzWindowsHeaderSignature === undefined
      ? {}
      : { mzWindowsHeaderSignature }),
    ...(mzWindowsHeaderRecord === undefined ? {} : { mzWindowsHeaderRecord }),
  };
};

const readRootSignatures = async (
  evidence: ArtifactClassificationEvidence,
  archiveBytes: number,
  read: ReturnType<typeof createCachedPrefixReader>,
): Promise<ArtifactClassificationEvidence> => {
  const suffix =
    evidence.suffix === undefined &&
    archiveBytes >= DFUSE_SUFFIX_BYTES &&
    hasDfuSePrefix(evidence.prefix)
      ? await read(archiveBytes - DFUSE_SUFFIX_BYTES, DFUSE_SUFFIX_BYTES)
      : evidence.suffix;
  const iso9660Descriptor =
    evidence.iso9660Descriptor === undefined &&
    archiveBytes >= ISO9660_RECOGNITION_BYTES
      ? await read(ISO9660_DESCRIPTOR_OFFSET, ISO9660_SIGNATURE_BYTES)
      : evidence.iso9660Descriptor;
  return {
    ...evidence,
    ...(suffix === undefined ? {} : { suffix }),
    ...(iso9660Descriptor === undefined ? {} : { iso9660Descriptor }),
  };
};

const classifyRootFormat = async (
  path: string,
  source: RootInventorySource,
  embeddedProbes: ArtifactEmbeddedFormatProbes,
  signal?: AbortSignal,
  asarHeaderAdmission?: AsarHeaderAdmission,
  selectedPath?: string,
  espFlashSelection?: EspFlashSelection,
  selectedRootFormat?: ArtifactInventoryOptions["selectedRootFormat"],
  readerLimits: ArtifactReaderLimits = resolveArtifactReaderLimits(),
): Promise<{
  readonly admission:
    | ArtifactOccurrence["artifact_format"]
    | ArtifactFormatAdmission;
  readonly rootNativeFacts: ArtifactInventoryRootNativeFacts;
  readonly jvmClass?: JvmClassMetadata;
}> => {
  const { handle } = source;
  const probe = createArtifactClassificationProbe(
    asarHeaderAdmission,
    "root",
    source.initial.size,
  );
  const chunk = Buffer.alloc(64 * 1024);
  while (probe.length < probe.limit) {
    abortIfNeeded(signal);
    const read = await handle.read(
      chunk,
      0,
      Math.min(chunk.length, probe.limit - probe.length),
      probe.length,
    );
    abortIfNeeded(signal);
    if (read.bytesRead === 0) break;
    probe.write(chunk.subarray(0, read.bytesRead));
  }
  const archiveBytes = (await handle.stat()).size;
  const evidence = probe.finish(archiveBytes);
  abortIfNeeded(signal);
  try {
    await assertStableRegularFileIdentity(handle, path, source.initial, {
      symlinks: "reject",
      ...(signal === undefined ? {} : { signal }),
    });
  } catch (cause: unknown) {
    if (cause instanceof RegularFileChangedError)
      throw new ArtifactReaderFailure(
        "integrity",
        `Root artifact changed during classification: ${path}`,
        { cause: cause.cause ?? cause, integrityCheck: "container-identity" },
      );
    throw artifactOperationCause(cause);
  }
  const read = createCachedPrefixReader(
    handle,
    evidence.prefix,
    archiveBytes,
    () => abortIfNeeded(signal),
  );
  const locateFlash = (selection: EspFlashSelection, explicit: boolean) =>
    locateEspFlashLayout(archiveBytes, read, selection, {
      explicit,
      ...(signal === undefined ? {} : { signal }),
    });
  if (espFlashSelection !== undefined) {
    const selected = await locateFlash(espFlashSelection, true);
    if (!selected.ok)
      throw typeof selected.error === "string"
        ? new ArtifactReaderFailure(
            "unavailable",
            `ESP flash image layout is not recognized: ${selected.error}`,
          )
        : artifactFormatFailure(selected.error.failure);
    return {
      admission: { kind: "esp-flash-image", source, location: selected.value },
      rootNativeFacts: NO_ROOT_NATIVE_FACTS,
    };
  }
  if (selectedRootFormat === "esp8266-image") {
    const admitted = admitEsp8266ImageHeader(evidence.prefix, archiveBytes);
    if (!admitted.ok)
      throw espImageReaderFailure(admitted.error, "esp8266-image");
    return {
      admission: "esp8266-image",
      rootNativeFacts: NO_ROOT_NATIVE_FACTS,
    };
  }
  if (hasCutJvmClassMagic(evidence.prefix, archiveBytes))
    throw truncatedArtifact(
      "jvm-class",
      `JVM class header requires ${String(JVM_CLASS_HEADER_BYTES)} bytes; the file is ${String(archiveBytes)} bytes.`,
      {
        offset: 0,
        field: "header",
        availableBytes: archiveBytes,
        requiredBytes: JVM_CLASS_HEADER_BYTES,
      },
    );
  const jvmClass =
    archiveBytes > evidence.prefix.length
      ? await readJvmClassIdentity(evidence.prefix, archiveBytes, read)
      : evidence.fatHeader.state === "not-fat"
        ? evidence.fatHeader.jvmClass
        : undefined;
  if (jvmClass != null)
    return {
      admission: jvmClass.kind,
      rootNativeFacts: NO_ROOT_NATIVE_FACTS,
      jvmClass,
    };
  const header = recognizeArchiveHeader({
    prefix: evidence.prefix,
    fileSize: archiveBytes,
  });
  if (header?.state === "recognized" && header.format !== "zip")
    return { admission: header.format, rootNativeFacts: NO_ROOT_NATIVE_FACTS };
  const mzTruncation = dosMzFixedHeaderTruncation(
    evidence.prefix,
    archiveBytes,
  );
  if (mzTruncation !== undefined)
    throw truncatedArtifact(
      "dos-mz",
      `DOS MZ fixed header requires ${String(mzTruncation.requiredBytes)} bytes, but the file is ${String(mzTruncation.availableBytes)} bytes.`,
      mzTruncation,
    );
  const classificationPath = artifactNameForClassification(
    selectedPath ?? path,
    path,
    { prefix: evidence.prefix, fileSize: archiveBytes },
  );
  const lower = classificationPath.toLowerCase();
  if (header?.format === "zip")
    return {
      admission: zipRootPackageFormat(lower),
      rootNativeFacts: NO_ROOT_NATIVE_FACTS,
    };
  if (
    lower.endsWith(".pkg") &&
    (hasXarMagic(evidence.prefix) ||
      hasTruncatedXarMagicPrefix(evidence.prefix, archiveBytes))
  )
    return { admission: "pkg", rootNativeFacts: NO_ROOT_NATIVE_FACTS };
  if (lower.endsWith(".dmg")) {
    const truncation = rawDiskImageHeaderTruncation(
      evidence.prefix,
      archiveBytes,
    );
    if (truncation !== undefined)
      throw truncatedArtifact(
        "dmg",
        `${truncation.label} requires ${String(truncation.requiredBytes)} bytes, with only ${String(truncation.availableBytes)} bytes available at offset ${String(truncation.offset)}.`,
        truncation,
      );
    if (await hasDiskImageSignature(archiveBytes, read))
      return { admission: "dmg", rootNativeFacts: NO_ROOT_NATIVE_FACTS };
  }
  if (
    await probeUefiFlashImage(handle, signal, {
      fileSize: archiveBytes,
      prefix: evidence.prefix,
    })
  )
    return { admission: "uefi", rootNativeFacts: NO_ROOT_NATIVE_FACTS };
  const pck = await embeddedProbes.godotPck(evidence.prefix);
  if (pck === undefined) {
    const flash = await locateFlash({}, false);
    if (flash.ok)
      return {
        admission: { kind: "esp-flash-image", source, location: flash.value },
        rootNativeFacts: NO_ROOT_NATIVE_FACTS,
      };
    if (typeof flash.error !== "string")
      throw artifactFormatFailure(flash.error.failure);
  }
  const headerEvidence = await readRootHeaderEvidence(
    handle,
    evidence,
    archiveBytes,
    signal,
  );
  const classificationEvidence =
    pck?.embedded === true
      ? headerEvidence
      : await readRootSignatures(headerEvidence, archiveBytes, read);
  const content = classifyArtifactContent(
    classificationPath,
    classificationEvidence,
    archiveBytes,
  );
  const format = content.format;
  const rootNativeFacts: ArtifactInventoryRootNativeFacts = {
    nativeFormat: asRootNativeFormat(format),
    malformedPe: content.malformedPe === true,
  };
  if (pck !== undefined && (pck.embedded || format === "godot-pck"))
    return {
      admission: { kind: "godot-pck", source, location: pck },
      rootNativeFacts,
    };
  if ((format === "file" || format === "unknown") && header?.format === "ines")
    return { admission: "ines", rootNativeFacts };
  if (
    format === "file" &&
    isTruncatedQualcommMbnSelection(
      classificationPath,
      evidence.prefix,
      archiveBytes,
    )
  )
    return { admission: "qualcomm-mbn", rootNativeFacts };
  if (
    (format === "file" || format === "unknown") &&
    !claimsExecutableHeader(evidence.prefix, archiveBytes) &&
    (await hasTrailingZipArchive(archiveBytes, read))
  )
    return { admission: zipRootPackageFormat(lower), rootNativeFacts };

  if (
    format === "file" &&
    isTruncatedRiffXma2Selection(
      classificationPath,
      evidence.prefix,
      archiveBytes,
    )
  )
    return { admission: "riff-xma2", rootNativeFacts };
  if (["elf", "pe", "mach-o", "mach-o-universal"].includes(format)) {
    const embeddedProbe = await classifyEmbeddedExecutablePackage(
      embeddedProbes,
      format,
      signal,
    );
    const embedded =
      embeddedProbe.status === "present" ? embeddedProbe.package : undefined;
    if (embedded?.format === "node-sea") {
      try {
        const decoded = await decodeNodeSeaBlob(
          await readNodeSeaBlob(
            source,
            embedded.location,
            signal,
            readerLimits.node_sea,
          ),
          signal,
          readerLimits.node_sea,
        );
        return {
          admission: {
            kind: "node-sea",
            source,
            location: embedded.location,
            decoded,
            limits: readerLimits.node_sea,
          },
          rootNativeFacts,
        };
      } catch (cause: unknown) {
        if (
          cause instanceof ArtifactReaderFailure &&
          (cause.reason === "malformed" ||
            cause.reason === "truncated" ||
            (cause.reason === "limit" &&
              (cause.readerLimit?.parameter ===
                "artifact_limits.node_sea.blob_bytes" ||
                cause.readerLimit === undefined)))
        ) {
          abortIfNeeded(signal);
          embeddedProbes.recordNodeSeaRecognitionFailure(cause);
          return { admission: format, rootNativeFacts };
        }
        throw cause;
      }
    }
    if (embedded?.format === "bun-standalone")
      return {
        admission: { kind: "bun-standalone", source, probe: embedded.probe },
        rootNativeFacts,
      };
    if (embedded?.format === "deno-standalone")
      return {
        admission: { kind: "deno-standalone", source, probe: embedded.probe },
        rootNativeFacts,
      };
    if (embedded?.format === "dotnet-bundle")
      return {
        admission: {
          kind: "dotnet-bundle",
          source,
          headerOffset: embedded.headerOffset,
        },
        rootNativeFacts,
      };
    if (embedded?.format === "nuitka")
      return {
        admission: {
          kind: "nuitka",
          source,
          structure: embedded.structure,
          ...(embedded.slices === undefined ? {} : { slices: embedded.slices }),
          metadataBytesUsed: embedded.structure.metadataBytesUsed,
        },
        rootNativeFacts,
      };
    if (embedded?.format === "pyinstaller")
      return {
        admission: {
          kind: "pyinstaller",
          source,
          cookie: embedded.cookie,
          carrierPathDialect: format === "pe" ? "windows" : "posix",
        },
        rootNativeFacts,
      };
    if (
      format === "elf" &&
      embedded === undefined &&
      (await locatesQualcommMbnHashSegment(read, archiveBytes))
    )
      return { admission: "qualcomm-mbn", rootNativeFacts };
    if (format === "pe" && embeddedProbe.status === "absent") {
      const managed = await embeddedProbes.managedImage();
      if (managed.state === "located" && managed.location.resources !== null)
        return {
          admission: {
            kind: "dotnet-assembly",
            source,
            location: managed.location,
          },
          rootNativeFacts,
        };
    }
    if (embedded === undefined && format !== "mach-o-universal") {
      const collections = await embeddedProbes.qtResources();
      if (collections.length > 0)
        return {
          admission: { kind: "qt-rcc", source, collections },
          rootNativeFacts,
        };
    }
  }
  if (
    format === "asar" &&
    evidence.asarHeader.state === "matched" &&
    evidence.asarHeader.extents.archiveBytes === archiveBytes
  ) {
    return {
      admission: {
        kind: "asar",
        source,
        extents: {
          archiveBytes,
          headerBytes: evidence.asarHeader.extents.headerBytes,
          jsonBytes: evidence.asarHeader.extents.jsonBytes,
        },
        headerAdmission: evidence.asarHeader.admission,
      },
      rootNativeFacts,
    };
  }
  return { admission: format, rootNativeFacts };
};

const readRootFatSliceHeaders = async (
  handle: FileHandle,
  evidence: ArtifactClassificationEvidence,
  signal?: AbortSignal,
): Promise<ArtifactClassificationEvidence> => {
  const { fatHeader } = evidence;
  if (fatHeader.state !== "parsed") return evidence;
  const { sliceHeadersByOffset } = await readFatSliceHeaders(
    fatHeader,
    async (offset, length) => {
      const thinHeader = await readFileHandleRange(handle, offset, length, () =>
        abortIfNeeded(signal),
      );
      abortIfNeeded(signal);
      return thinHeader;
    },
    { existing: evidence.fatSliceHeadersByOffset, minSliceSize: 4 },
  );
  return { ...evidence, fatSliceHeadersByOffset: sliceHeadersByOffset };
};

const readRootMzWindowsHeaderRecord = async (
  handle: FileHandle,
  evidence: ArtifactClassificationEvidence,
  fileSize: number,
  signal?: AbortSignal,
): Promise<MzWindowsHeaderRecordEvidence | undefined> => {
  const observation = observeMzWindowsHeader(evidence.prefix, fileSize);
  if (
    observation.state !== "signature-needed" &&
    !(observation.state === "declared" && observation.signature === "PE")
  )
    return evidence.mzWindowsHeaderRecord;
  const { offset } = observation;
  if (!Number.isSafeInteger(offset) || offset < 0 || offset >= fileSize)
    return evidence.mzWindowsHeaderRecord;

  const window = Buffer.alloc(
    PE_RECORD_HEADER_BYTES + MAX_PE_OPTIONAL_HEADER_BYTES,
  );
  const existing =
    evidence.mzWindowsHeaderRecord?.offset === offset
      ? evidence.mzWindowsHeaderRecord.bytes
      : undefined;
  const inline =
    offset < evidence.prefix.length
      ? evidence.prefix.subarray(
          offset,
          Math.min(
            offset + PE_RECORD_HEADER_BYTES + MAX_PE_OPTIONAL_HEADER_BYTES,
            evidence.prefix.length,
          ),
        )
      : undefined;
  const known =
    existing !== undefined &&
    (inline === undefined || existing.length > inline.length)
      ? existing
      : inline;
  known?.copy(window);
  let available = known?.length ?? 0;
  const requiredLength = (): number => {
    if (available < 2 || window[0] !== 0x50 || window[1] !== 0x45) return 2;
    if (available < 4 || window[2] !== 0 || window[3] !== 0) return 4;
    if (available < PE_RECORD_HEADER_BYTES) return PE_RECORD_HEADER_BYTES;
    const optionalHeaderSize = new BinaryReader(window, true, "pe").u16(20);
    return Math.min(
      PE_RECORD_HEADER_BYTES + optionalHeaderSize,
      PE_RECORD_HEADER_BYTES + MAX_PE_OPTIONAL_HEADER_BYTES,
    );
  };
  while (available < requiredLength() && offset + available < fileSize) {
    abortIfNeeded(signal);
    const length = Math.min(
      requiredLength() - available,
      fileSize - offset - available,
    );
    const chunk = await readFileHandleRange(
      handle,
      offset + available,
      length,
      () => abortIfNeeded(signal),
      window.subarray(available, available + length),
    );
    abortIfNeeded(signal);
    if (chunk.length === 0) break;
    available += chunk.length;
  }
  if (available === 0) return undefined;
  return { offset, bytes: window.subarray(0, available) };
};

export const assertAdmittedRootDigest = (
  path: string,
  expected: string | undefined,
  observed: string,
): void => {
  if (expected !== undefined && observed !== expected)
    throw new ArtifactReaderFailure(
      "integrity",
      `Artifact root changed after target admission at ${path}: expected ${expected}, observed ${observed}`,
      {
        integrityCheck: "admitted-identity",
        userMessage:
          "The artifact changed after it was opened. Reopen the selected artifact, then retry.",
      },
    );
};
