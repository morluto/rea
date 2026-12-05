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
  malformedArtifact,
  unsupportedArtifact,
} from "../../resources/index.js";
import { nesContainerFormat } from "../../domain/inesContainer.js";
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
import type { AsarHeaderAdmission } from "../../config/asarHeaderAdmission.js";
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
  hasZipSignature,
  hasTrailingZipArchive,
  zipRootPackageFormat,
} from "../../domain/zipPackageFormat.js";
import { artifactFormatDescriptor } from "../artifactFormats.js";
import { admitEsp8266ImageHeader } from "../../domain/firmware/espImage.js";
import { espImageReaderFailure } from "../EspImageArtifactReader.js";
import { BinaryReader, hasXarMagic } from "../../domain/binaryContainer.js";
import {
  classifyStableRootArtifactHandle,
  type HashResult,
} from "../ArtifactHash.js";
import type { ArtifactInventoryOptions } from "./types.js";
import { readFatSliceHeaders } from "../../domain/apple/machoContainer.js";
import { hasDiskImageSignature } from "../../domain/apple/diskImageFormat.js";
import {
  DFUSE_SUFFIX_BYTES,
  hasDfuSePrefix,
} from "../../domain/firmware/dfuse.js";
import {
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
  readonly recognitionLimitations?: readonly string[];
  /** Disclosed recognition gaps that leave coverage alone, such as a Nuitka
   * verdict the file size alone produced (`recognitionNotes`). */
  readonly recognitionNotes?: readonly string[];
};

/** The admitted descriptor and the single owner that can confirm its close. */
export interface RootInventorySource extends StableRegularFileDescriptor {
  readonly owner: OwnedFileHandle;
}

/** Classify a root and retain its admitted source and format facts for child inventory. */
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
    | "espFlashSelection"
    | "selectedRootFormat"
    | "readerLimits"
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
    // Prior probe state can prove replacement without interpreting any bytes.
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
    const classified = await classifyRootFormat(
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
        ...(recognitionLimitations.length === 0
          ? {}
          : { recognitionLimitations }),
        ...(recognitionNotes.length === 0 ? {} : { recognitionNotes }),
        rootSource: retainSource ? source : undefined,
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
      /** Independent fat-slice structures, when the container carries more
       * than one self-consistent Nuitka carrier. */
      readonly slices?: readonly NuitkaLocatedStructure[];
    };

/** One confirmed format claim over a byte range, for conflict checking. */
interface ConfirmedRangeClaim {
  readonly format: string;
  readonly offset: number;
  /** `null` keeps an unknown extent; overlap is then point containment. */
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

/** A claim's range for a detail message; `..?` keeps an unknown extent. */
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

/**
 * Executable-branch package order for a native image.
 * Root classification and release-exposure probing both use this decision.
 */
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
    // A metadata-only module/accelerated structure owns no byte range: it
    // takes the root only when no other payload claim exists;
    // otherwise the confirmed payload claim keeps the existing priority.
    if (structure.layout === "metadata-only") {
      if (packaged === undefined && dotnetHeader === undefined)
        return {
          status: "present",
          package: { format: "nuitka", structure },
        };
    } else {
      // A packaged claim fully inside one KAX/KAY member's stored data span
      // is that member's nested format (annotated by the member annotator),
      // not a same-level overlap; unprovable nesting stays a conflict. Every
      // admitted slice is checked, so a universal executable whose later
      // Nuitka slice stores the archive still keeps its Nuitka inventories.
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
        // Overlapping confirmed ranges whose nesting no member boundary proves
        // are outside what this reader decodes; recognition never picks one by
        // priority.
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
      // Non-overlapping claims keep the existing priority below; with no
      // other confirmed payload claim the located Nuitka structure owns
      // the root.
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
    // A structure whose decompression the `expanded_bytes` budget stopped
    // refuses the root when no other confirmed format claims it; with a
    // confirmed PyInstaller or .NET package the choice stays with that
    // package. A scan-budget stop stays a limited observation instead.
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

/**
 * Whether a PE's CLI header declares a Resources directory. A directory that
 * cannot be located is refused with its reason, so extraction explains it.
 */
export const hasEmbeddedManagedResources = async (
  probes: ArtifactEmbeddedFormatProbes,
): Promise<boolean> => {
  const managed = await probes.managedImage();
  if (managed.state === "malformed")
    throw malformedArtifact("dotnet-assembly", managed.reason, {
      field: "cli-header",
    });
  return managed.state === "located" && managed.location.resources !== null;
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
): Promise<ArtifactOccurrence["artifact_format"] | ArtifactFormatAdmission> => {
  const { handle } = source;
  const probe = createArtifactClassificationProbe(asarHeaderAdmission);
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
  // Fill each range: a short result is end of file, not a partial host read.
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
  // The caller's format selection decides before any other signature.
  if (espFlashSelection !== undefined) {
    const selected = await locateFlash(espFlashSelection, true);
    if (!selected.ok)
      throw new ArtifactReaderFailure(
        "unavailable",
        `ESP flash image layout is not recognized: ${selected.error}`,
      );
    return { kind: "esp-flash-image", source, location: selected.value };
  }
  if (selectedRootFormat === "esp8266-image") {
    const admitted = admitEsp8266ImageHeader(evidence.prefix, archiveBytes);
    if (!admitted.ok)
      throw espImageReaderFailure(admitted.error, "esp8266-image");
    return "esp8266-image";
  }
  if (nesContainerFormat(evidence.prefix) !== undefined) return "ines";
  const classificationPath = artifactNameForClassification(
    selectedPath ?? path,
    path,
  );
  const lower = classificationPath.toLowerCase();
  if (hasZipSignature(evidence.prefix)) return zipRootPackageFormat(lower);
  if (lower.endsWith(".pkg") && hasXarMagic(evidence.prefix)) return "pkg";
  if (
    lower.endsWith(".dmg") &&
    (await hasDiskImageSignature(archiveBytes, read))
  )
    return "dmg";
  if (
    await probeUefiFlashImage(handle, signal, {
      fileSize: archiveBytes,
      prefix: evidence.prefix,
    })
  )
    return "uefi";
  const pck = await embeddedProbes.godotPck(evidence.prefix);
  if (pck !== undefined) return { kind: "godot-pck", source, location: pck };
  // A C3 or S3 dump begins with its bootloader, so the layout is located
  // before the bytes are read as one ESP image.
  const flash = await locateFlash({}, false);
  if (flash.ok)
    return { kind: "esp-flash-image", source, location: flash.value };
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
  // The probe stops at its bounded prefix, so a DfuSe trailer is read from
  // the file's own end unless the probe already observed every byte.
  const suffix =
    fatEvidence.suffix === undefined &&
    archiveBytes >= DFUSE_SUFFIX_BYTES &&
    hasDfuSePrefix(evidence.prefix)
      ? await read(archiveBytes - DFUSE_SUFFIX_BYTES, DFUSE_SUFFIX_BYTES)
      : fatEvidence.suffix;
  // Likewise the ISO 9660 descriptor signature lies past the bounded prefix.
  const iso9660Descriptor =
    fatEvidence.iso9660Descriptor === undefined &&
    archiveBytes >= ISO9660_RECOGNITION_BYTES
      ? await read(ISO9660_DESCRIPTOR_OFFSET, ISO9660_SIGNATURE_BYTES)
      : fatEvidence.iso9660Descriptor;
  const classificationEvidence = {
    ...fatEvidence,
    ...(suffix === undefined ? {} : { suffix }),
    ...(iso9660Descriptor === undefined ? {} : { iso9660Descriptor }),
    ...(mzWindowsHeaderSignature === undefined
      ? {}
      : { mzWindowsHeaderSignature }),
    ...(mzWindowsHeaderRecord === undefined ? {} : { mzWindowsHeaderRecord }),
  };
  const format = classifyArtifactContent(
    classificationPath,
    classificationEvidence,
    archiveBytes,
  ).format;
  // Only bytes no other format claims may lead a located ZIP, so an
  // executable with an appended archive keeps its executable classification.
  if (
    (format === "file" || format === "unknown") &&
    !claimsExecutableHeader(evidence.prefix, archiveBytes) &&
    (await hasTrailingZipArchive(archiveBytes, read))
  )
    return zipRootPackageFormat(lower);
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
          kind: "node-sea",
          source,
          location: embedded.location,
          decoded,
          limits: readerLimits.node_sea,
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
          return format;
        }
        throw cause;
      }
    }
    if (embedded?.format === "bun-standalone")
      return { kind: "bun-standalone", source, probe: embedded.probe };
    if (embedded?.format === "deno-standalone")
      return { kind: "deno-standalone", source, probe: embedded.probe };
    if (embedded?.format === "dotnet-bundle")
      return {
        kind: "dotnet-bundle",
        source,
        headerOffset: embedded.headerOffset,
      };
    if (embedded?.format === "nuitka")
      return {
        kind: "nuitka",
        source,
        structure: embedded.structure,
        ...(embedded.slices === undefined ? {} : { slices: embedded.slices }),
        metadataBytesUsed: embedded.structure.metadataBytesUsed,
      };
    // A valid cookie also proves enough bytes for a thin Mach-O identity;
    // PE and universal Mach-O classification already require stronger proof.
    if (embedded?.format === "pyinstaller")
      return {
        kind: "pyinstaller",
        source,
        cookie: embedded.cookie,
        carrierPathDialect: format === "pe" ? "windows" : "posix",
      };
    if (
      format === "elf" &&
      embedded === undefined &&
      (await locatesQualcommMbnHashSegment(read, archiveBytes))
    )
      return "qualcomm-mbn";
    // An assembly that embeds manifest resources lists them; a carried
    // package or an unresolved recognition keeps its own classification.
    if (format === "pe" && embeddedProbe.status === "absent") {
      // A damaged CLI directory leaves the PE root; managed inspection, which
      // leads its probes, reports the CLI header.
      const managed = await embeddedProbes.managedImage();
      if (managed.state === "located" && managed.location.resources !== null)
        return { kind: "dotnet-assembly", source, location: managed.location };
    }
  }
  if (
    format === "asar" &&
    evidence.asarHeader.state === "matched" &&
    evidence.asarHeader.extents.archiveBytes === archiveBytes
  ) {
    return {
      kind: "asar",
      source,
      extents: {
        archiveBytes,
        headerBytes: evidence.asarHeader.extents.headerBytes,
        jsonBytes: evidence.asarHeader.extents.jsonBytes,
      },
      headerAdmission: evidence.asarHeader.admission,
    };
  }
  return format;
};

/** Read exact FAT header windows missed by the bounded prefix probe. */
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

/** Read the missing PE record bytes requested by bounded MZ classification. */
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

/** Compare physically completed bytes before interpreting an admitted file root. */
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
