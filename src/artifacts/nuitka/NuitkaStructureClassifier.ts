import type { FileHandle } from "node:fs/promises";

import { abortIfNeeded } from "../../resources/index.js";
import { DEFAULT_NUITKA_READER_LIMITS } from "../../domain/artifactReaderLimits.js";
import { BinaryReader } from "../../domain/binaryContainer.js";
import {
  readElfHeaderFacts,
  type ElfHeaderFacts,
} from "../../domain/elfFixedHeader.js";
import {
  elfProgramHeaderWidth,
  PT_INTERP,
  readElfProgramHeader,
} from "../../domain/elfProgramHeader.js";
import type { ParseFailure } from "../../domain/parseFailure.js";
import {
  disambiguateKaxKayDialect,
  NUITKA_EXPANDED_BYTES_LIMIT_NAME,
  NUITKA_MEMBER_BYTES_LIMIT_NAME,
  NUITKA_MEMBER_COUNT_LIMIT_NAME,
  probeKaxKayStreamFirstRecord,
  type NuitkaStreamProbeResult,
} from "../../domain/nuitka/NuitkaKaxKayStreamParser.js";
import type { NuitkaNameDialect } from "../../domain/nuitka/NuitkaWireFormat.js";
import type { NuitkaFormatClaim } from "../../domain/nuitka/nuitkaFacts.js";
import { withTypedCancellation } from "./NuitkaTypedCancellation.js";
import type {
  NuitkaLocatedStructure,
  NuitkaStructureProbe,
  NuitkaLocatedMetadataStructure,
} from "../../domain/nuitka/NuitkaStructureProbe.js";
import {
  locateNuitkaCarriers,
  type NuitkaCarrierCandidate,
} from "./NuitkaCarrierLocator.js";
import { locateNuitkaConstantsBlob } from "./NuitkaConstantsBlobLocator.js";
import type { NuitkaConstantsBlobLocation } from "./NuitkaConstantsBlobProbe.js";
import { nativeContainerOf } from "./NuitkaContainerSpans.js";

const NAME_DIALECTS: readonly NuitkaNameDialect[] = ["posix", "windows"];

const PE_IMAGE_DOS_HEADER_AT = 60;
const PE_COFF_CHARACTERISTICS_DLL = 0x2000;
const ELF_ET_EXEC = 2;
const ELF_ET_DYN = 3;
const ELF_PHOFF_AT = { 32: 28, 64: 32 } as const;
const ELF_PHENTSIZE_AT = { 32: 42, 64: 54 } as const;
const ELF_PHNUM_AT = { 32: 44, 64: 56 } as const;
const MACHO_FILETYPE_AT = 12;
const MACHO_FILETYPE_EXECUTE = 2;
const MACHO_FILETYPE_DYLIB = 6;
const MACHO_FILETYPE_BUNDLE = 8;

export interface NuitkaStructureClassificationOptions {
  readonly metadataReadBytes?: number;
  readonly expandedBytes?: number;
  readonly memberCount?: number;
  readonly memberBytes?: number;
}

const carrierClaim = (
  candidate: NuitkaCarrierCandidate,
  evidence: readonly string[],
): NuitkaFormatClaim => ({
  format: "nuitka",
  layout: candidate.layout,
  offset: candidate.payloadOffset,
  length: candidate.payloadLength,
  evidence: [...evidence],
});

const carrierEvidenceLabel = (candidate: NuitkaCarrierCandidate): string =>
  candidate.carrier === "pe-resource"
    ? `pe-resource ${candidate.resourceId}`
    : candidate.carrier;

const candidateEvidence = (candidate: NuitkaCarrierCandidate): string[] =>
  candidate.layout === "toc"
    ? [
        candidate.toc?.debugPrefix === true
          ? "KAYKAY! debug TOC marker at the payload start"
          : "TOC head sizes confirmed by structural probing",
        `entry layout ${candidate.toc?.entryLayout ?? "unknown"}`,
        "TOC entries exhaust the declared table with the body accounting holding",
        carrierEvidenceLabel(candidate),
      ]
    : [
        `${candidate.magic} magic at offset ${candidate.payloadOffset}`,
        carrierEvidenceLabel(candidate),
        "payload parses self-consistently from the magic",
      ];

const readImage = async (
  handle: FileHandle,
  fileSize: number,
  signal?: AbortSignal,
): Promise<Buffer | undefined> => {
  const image = Buffer.alloc(fileSize);
  let filled = 0;
  while (filled < fileSize) {
    abortIfNeeded(signal);
    const read = await handle.read(image, filled, fileSize - filled, filled);
    if (read.bytesRead === 0) break;
    filled += read.bytesRead;
  }
  return filled === fileSize ? image : undefined;
};

type LocatedReading = {
  readonly dialect: NuitkaNameDialect;
  readonly probe: Extract<NuitkaStreamProbeResult, { status: "located" }>;
};

type HeadVerdict = {
  readonly readings: readonly LocatedReading[];
  readonly expandedBytesUsed: number;
  readonly budgetStop: ParseFailure | null;
};

const headReadings = async (
  payload: Buffer,
  candidate: NuitkaCarrierCandidate,
  expandedBytesRemaining: number | undefined,
  memberBytes: number | undefined,
  signal?: AbortSignal,
): Promise<HeadVerdict> => {
  const readings: LocatedReading[] = [];
  let expandedBytesUsed = 0;
  let budgetStop: ParseFailure | null = null;
  let remaining = expandedBytesRemaining;
  for (const dialect of NAME_DIALECTS) {
    const probe = await probeKaxKayStreamFirstRecord(
      {
        payload,
        dialect,
        closedCarrier: candidate.carrier === "pe-resource",
        carrierLength: candidate.payloadLength,
        ...(remaining === undefined
          ? {}
          : { expandedBytesRemaining: remaining }),
        ...(memberBytes === undefined ? {} : { maxMemberBytes: memberBytes }),
      },
      signal,
    );
    if (probe.status === "located") {
      readings.push({ dialect, probe });
      expandedBytesUsed += probe.expandedBytesUsed;
      if (remaining !== undefined) remaining -= probe.expandedBytesUsed;
    } else if (probe.status === "format-error") {
      const { failure } = probe;
      if (
        failure.kind === "limit" &&
        (failure.limit.name === NUITKA_EXPANDED_BYTES_LIMIT_NAME ||
          failure.limit.name === NUITKA_MEMBER_BYTES_LIMIT_NAME) &&
        budgetStop === null
      )
        budgetStop = failure;
    }
  }
  return { readings, expandedBytesUsed, budgetStop };
};

const uniqueDialectReadings = async (
  verdict: HeadVerdict,
  payload: Buffer,
  candidate: NuitkaCarrierCandidate,
  expandedBytesRemaining: number | undefined,
  maxRecords: number | undefined,
  maxMemberBytes: number | undefined,
): Promise<HeadVerdict> => {
  const { readings } = verdict;
  if (
    verdict.budgetStop !== null ||
    readings.length !== 2 ||
    readings.some((reading) => reading.probe.archiveMode === "single-stream")
  )
    return verdict;
  const disambiguation = disambiguateKaxKayDialect({
    payload,
    dialect: "posix",
    closedCarrier: candidate.carrier === "pe-resource",
    carrierLength: candidate.payloadLength,
    ...(expandedBytesRemaining === undefined ? {} : { expandedBytesRemaining }),
    ...(maxRecords === undefined ? {} : { maxRecords }),
    ...(maxMemberBytes === undefined ? {} : { maxMemberBytes }),
  });
  const expandedBytesUsed =
    verdict.expandedBytesUsed + disambiguation.decompressedBytes;
  if (disambiguation.budgetStop !== null)
    return {
      ...verdict,
      expandedBytesUsed,
      budgetStop: disambiguation.budgetStop,
    };
  const { dialect } = disambiguation;
  return {
    ...verdict,
    readings:
      dialect === null
        ? readings
        : readings.filter((reading) => reading.dialect === dialect),
    expandedBytesUsed,
  };
};

const streamStructure = (
  candidate: NuitkaCarrierCandidate,
  reading: LocatedReading,
  metadataBytesUsed: number,
  expandedBytesUsed: number,
  carrierLimitations: readonly string[],
): Extract<NuitkaLocatedStructure, { layout: "kax-kay-stream" }> => ({
  layout: "kax-kay-stream",
  carrier: candidate.carrier,
  resourceId: candidate.resourceId,
  magic: reading.probe.magic,
  payloadOffset: candidate.payloadOffset,
  payloadLength: candidate.payloadLength,
  certificateTableOffset: candidate.certificateTableOffset,
  machine: candidate.machine,
  dialect: reading.dialect,
  archiveMode: reading.probe.archiveMode,
  checksumLayout: reading.probe.checksumLayout,
  firstRecord: reading.probe.firstRecord,
  sliceName: candidate.sliceName ?? null,
  metadataBytesUsed,
  carrierLimitations,
  expandedBytesUsed,
});

export type NuitkaStreamCandidateConfirmation =
  | {
      readonly status: "located";
      readonly structure: Extract<
        NuitkaLocatedStructure,
        { layout: "kax-kay-stream" }
      >;
      readonly expandedBytesUsed: number;
    }
  | {
      readonly status: "unsupported";
      readonly detail: string;
      readonly expandedBytesUsed: number;
    }
  | {
      readonly status: "limited";
      readonly limit:
        | "artifact_limits.nuitka.member_count"
        | "artifact_limits.nuitka.member_bytes"
        | "artifact_limits.nuitka.expanded_bytes";
      readonly expandedBytesUsed: number;
    };

export interface NuitkaStreamCandidateConfirmationOptions {
  readonly expandedBytesRemaining?: number;
  readonly memberCount?: number;
  readonly memberBytes?: number;
  readonly readBytes?: number;
  readonly carrierLimitations?: readonly string[];
  readonly signal?: AbortSignal;
}

export const confirmNuitkaStreamCandidate = async (
  image: Buffer,
  candidate: NuitkaCarrierCandidate,
  options: NuitkaStreamCandidateConfirmationOptions = {},
): Promise<NuitkaStreamCandidateConfirmation> => {
  const payload = image.subarray(
    candidate.payloadOffset,
    candidate.payloadOffset + candidate.payloadLength,
  );
  const head = await headReadings(
    payload,
    candidate,
    options.expandedBytesRemaining,
    options.memberBytes,
    options.signal,
  );
  const verdict = await uniqueDialectReadings(
    head,
    payload,
    candidate,
    options.expandedBytesRemaining === undefined
      ? undefined
      : options.expandedBytesRemaining - head.expandedBytesUsed,
    options.memberCount === undefined ? undefined : options.memberCount + 1,
    options.memberBytes,
  );
  if (verdict.budgetStop !== null) {
    if (verdict.budgetStop.kind !== "limit")
      return {
        status: "unsupported",
        detail: "the bounded head interpretation stopped on a malformed record",
        expandedBytesUsed: verdict.expandedBytesUsed,
      };
    const name = verdict.budgetStop.limit.name;
    return {
      status: "limited",
      limit:
        name === NUITKA_MEMBER_COUNT_LIMIT_NAME
          ? "artifact_limits.nuitka.member_count"
          : name === NUITKA_MEMBER_BYTES_LIMIT_NAME
            ? "artifact_limits.nuitka.member_bytes"
            : "artifact_limits.nuitka.expanded_bytes",
      expandedBytesUsed: verdict.expandedBytesUsed,
    };
  }
  if (verdict.readings.length !== 1)
    return {
      status: "unsupported",
      detail:
        verdict.readings.length === 0
          ? "no dialect reads a first member record"
          : "both the POSIX and Windows name interpretations read a first member record",
      expandedBytesUsed: verdict.expandedBytesUsed,
    };
  return {
    status: "located",
    structure: streamStructure(
      candidate,
      verdict.readings[0]!,
      options.readBytes ?? 0,
      verdict.expandedBytesUsed,
      options.carrierLimitations ?? [],
    ),
    expandedBytesUsed: verdict.expandedBytesUsed,
  };
};

const tocStructure = (
  candidate: NuitkaCarrierCandidate,
  metadataBytesUsed: number,
  expandedBytesUsed: number,
  carrierLimitations: readonly string[],
): NuitkaLocatedStructure => {
  const toc = candidate.toc!;
  return {
    layout: "toc",
    carrier: candidate.carrier,
    resourceId: candidate.resourceId,
    payloadOffset: candidate.payloadOffset,
    payloadLength: candidate.payloadLength,
    certificateTableOffset: candidate.certificateTableOffset,
    machine: candidate.machine,
    sliceName: candidate.sliceName ?? null,
    tocOffset: toc.tocOffset,
    tocSize: toc.tocSize,
    bodyOffset: toc.bodyOffset,
    bodySize: toc.bodySize,
    storedBodySize: toc.storedBodySize,
    entryLayout: toc.entryLayout,
    compression: toc.compression,
    debugPrefix: toc.debugPrefix,
    entries: toc.entries,
    metadataBytesUsed,
    carrierLimitations,
    expandedBytesUsed,
  };
};

type NativeImageFormat = "elf" | "pe" | "mach-o";

const nativeFormatOf = (image: Buffer): NativeImageFormat | null => {
  switch (nativeContainerOf(image).kind) {
    case "pe":
      return "pe";
    case "elf":
      return "elf";
    case "macho":
    case "fat-macho":
      return "mach-o";
    default:
      return null;
  }
};

const elfHasInterpSegment = (
  image: Buffer,
  header: ElfHeaderFacts,
): boolean => {
  const { elfClass, byteOrder } = header;
  const little = byteOrder === "little";
  const elf = new BinaryReader(image, little, "elf");
  const phoff = Number(elf.word(ELF_PHOFF_AT[elfClass], elfClass));
  const phentsize = elf.u16(ELF_PHENTSIZE_AT[elfClass]);
  const phnum = elf.u16(ELF_PHNUM_AT[elfClass]);
  if (phoff <= 0 || phentsize < elfProgramHeaderWidth(elfClass) || phnum === 0)
    return false;
  for (let index = 0; index < phnum; index += 1) {
    const at = phoff + index * phentsize;
    if (at + phentsize > image.length) break;
    const program = readElfProgramHeader(
      image.subarray(at, at + phentsize),
      elfClass,
      little,
    );
    if (program.ok && program.value.type === PT_INTERP) return true;
  }
  return false;
};

const moduleShapeOf = (
  image: Buffer,
  nativeFormat: NativeImageFormat,
): {
  readonly shape: NuitkaLocatedMetadataStructure["moduleShape"];
  readonly evidence: readonly string[];
} => {
  const fields = new BinaryReader(image, true, "nuitka");
  if (nativeFormat === "pe" && image.length >= 26) {
    const peAt = fields.u32(PE_IMAGE_DOS_HEADER_AT);
    const characteristicsAt = peAt + 4 + 18;
    if (
      peAt > 0 &&
      characteristicsAt + 2 <= image.length &&
      (fields.u16(characteristicsAt) & PE_COFF_CHARACTERISTICS_DLL) !== 0
    )
      return {
        shape: "shared-library",
        evidence: ["PE COFF characteristics declare IMAGE_FILE_DLL"],
      };
    return {
      shape: "executable",
      evidence: ["PE COFF characteristics do not declare IMAGE_FILE_DLL"],
    };
  }
  if (nativeFormat === "elf") {
    const header = readElfHeaderFacts(image);
    if (header.ok) {
      const { type: eType } = header.value;
      if (eType === ELF_ET_EXEC)
        return {
          shape: "executable",
          evidence: ["ELF e_type is ET_EXEC"],
        };
      if (eType === ELF_ET_DYN)
        return elfHasInterpSegment(image, header.value)
          ? {
              shape: "executable",
              evidence: ["ELF e_type is ET_DYN with a PT_INTERP segment"],
            }
          : {
              shape: "shared-library",
              evidence: ["ELF e_type is ET_DYN without a PT_INTERP segment"],
            };
    }
  }
  if (nativeFormat === "mach-o" && image.length >= 16) {
    const filetype = fields.u32(MACHO_FILETYPE_AT);
    if (filetype === MACHO_FILETYPE_EXECUTE)
      return {
        shape: "executable",
        evidence: ["Mach-O filetype is MH_EXECUTE"],
      };
    if (filetype === MACHO_FILETYPE_DYLIB || filetype === MACHO_FILETYPE_BUNDLE)
      return {
        shape: "shared-library",
        evidence: [
          `Mach-O filetype ${filetype} declares a dylib/bundle module`,
        ],
      };
  }
  return {
    shape: "unknown",
    evidence: ["The native module shape is not declared by the image header"],
  };
};

const moduleShapeAtBlob = (
  image: Buffer,
  nativeFormat: NativeImageFormat,
  blobOffset: number,
): ReturnType<typeof moduleShapeOf> => {
  const container = nativeContainerOf(image);
  if (container.kind !== "fat-macho") return moduleShapeOf(image, nativeFormat);
  const owner = container.slices.find(
    (slice) =>
      blobOffset >= slice.offset && blobOffset < slice.offset + slice.size,
  );
  if (owner === undefined)
    return {
      shape: "unknown",
      evidence: [
        "No fat Mach-O slice owns the located constants blob, so no thin header declares the module shape",
      ],
    };
  return moduleShapeOf(
    image.subarray(owner.offset, owner.offset + owner.size),
    "mach-o",
  );
};

const metadataOnlyVerdict = (
  image: Buffer,
  nativeFormat: NativeImageFormat,
  blob: Extract<NuitkaConstantsBlobLocation, { kind: "located" }>,
): Extract<NuitkaStructureProbe, { status: "located" }> => {
  const shape = moduleShapeAtBlob(image, nativeFormat, blob.blobOffset);
  const compileMode: NuitkaLocatedMetadataStructure["compileMode"] =
    shape.shape === "shared-library"
      ? "module"
      : shape.shape === "executable"
        ? "accelerated"
        : "unknown";
  const evidence = [
    `constants blob ${blob.source} at offset ${blob.blobOffset}`,
    "no onefile payload carrier exists in the image",
    ...shape.evidence,
  ];
  return {
    status: "located",
    structure: {
      layout: "metadata-only",
      nativeFormat,
      moduleShape: shape.shape,
      compileMode,
      constantsBlobSource: blob.source,
      constantsBlobOffset: blob.blobOffset,
      constantsBlobSize: blob.blobEnd - blob.blobOffset,
      protection: blob.protection,
      limitations: [...blob.limitations],
      metadataBytesUsed: image.length,
      expandedBytesUsed: 0,
    },
    claim: {
      format: "nuitka",
      layout: "metadata-only",
      offset: blob.blobOffset,
      length: blob.blobEnd - blob.blobOffset,
      evidence,
    },
  };
};

const expandedBudgetStop = (
  claim: NuitkaFormatClaim,
  readBytes: number,
  maximum: number,
): NuitkaStructureProbe => ({
  status: "limited",
  limit: "artifact_limits.nuitka.expanded_bytes",
  message: `Nuitka structure recognition stopped at the ${maximum}-byte expanded budget before the head interpretation was decided; the layout remains unknown. Raise artifact_limits.nuitka.expanded_bytes to examine it.`,
  readBytes,
  claims: [claim],
});

export const classifyNuitkaMetadataOnly = async (
  image: Buffer,
  metadataReadBytes: number,
): Promise<NuitkaStructureProbe> => {
  const nativeFormat = nativeFormatOf(image);
  if (nativeFormat === null) return { status: "absent" };
  const blob = await locateNuitkaConstantsBlob(image, { metadataReadBytes });
  if (blob.kind === "located")
    return metadataOnlyVerdict(image, nativeFormat, blob);
  if (blob.kind === "unknown")
    return {
      status: "limited",
      limit: "artifact_limits.nuitka.metadata_read_bytes",
      message:
        "The metadata-only constants blob identification stopped at the metadata read budget; module facts remain unknown.",
      readBytes: 0,
      claims: [],
    };
  return { status: "absent" };
};

export const classifyNuitkaStructure = async (
  handle: FileHandle,
  fileSize: number,
  signal?: AbortSignal,
  options?: NuitkaStructureClassificationOptions,
): Promise<NuitkaStructureProbe> =>
  withTypedCancellation(signal, () =>
    classifyUncancelled(handle, fileSize, signal, options),
  );

const classifyUncancelled = async (
  handle: FileHandle,
  fileSize: number,
  signal?: AbortSignal,
  options?: NuitkaStructureClassificationOptions,
): Promise<NuitkaStructureProbe> => {
  const metadataReadBytes =
    options?.metadataReadBytes ??
    DEFAULT_NUITKA_READER_LIMITS.metadata_read_bytes;
  const expandedBytes = options?.expandedBytes;
  const memberCount = options?.memberCount;
  const memberBytes = options?.memberBytes;
  abortIfNeeded(signal);
  if (fileSize > metadataReadBytes)
    return {
      status: "limited",
      limit: "artifact_limits.nuitka.metadata_read_bytes",
      message: `Nuitka carrier recognition reads the whole ${fileSize}-byte image, beyond the ${metadataReadBytes}-byte metadata read budget; the Nuitka layout of this image stays unknown. Raise artifact_limits.nuitka.metadata_read_bytes to examine it.`,
      readBytes: 0,
      claims: [],
      sizeGated: true,
    };
  const image = await readImage(handle, fileSize, signal);
  if (image === undefined)
    return {
      status: "limited",
      limit: "artifact_limits.nuitka.metadata_read_bytes",
      message: `Nuitka carrier recognition could only read part of the ${fileSize}-byte image; layout remains unknown.`,
      readBytes: 0,
      claims: [],
    };
  const located = await locateNuitkaCarriers(
    image,
    {
      metadataReadBytes,
      ...(expandedBytes === undefined ? {} : { expandedBytes }),
      ...(memberCount === undefined ? {} : { memberCount }),
    },
    signal,
  );
  switch (located.status) {
    case "absent":
      return classifyNuitkaMetadataOnly(image, metadataReadBytes);
    case "limited":
      return {
        status: "limited",
        limit: located.parameter,
        message:
          located.parameter === "artifact_limits.nuitka.expanded_bytes"
            ? `Nuitka carrier recognition reached the ${expandedBytes}-byte expanded budget while decompressing a candidate; layout remains unknown. Raise artifact_limits.nuitka.expanded_bytes to examine it.`
            : located.parameter === "artifact_limits.nuitka.member_count"
              ? `Nuitka carrier recognition reached the ${memberCount}-member limit while admitting a TOC candidate; layout remains unknown. Raise artifact_limits.nuitka.member_count to examine it.`
              : `Nuitka carrier scan stopped at the metadata read budget after ${located.readBytes} bytes; layout remains unknown.`,
        readBytes: located.readBytes,
        claims: [],
      };
    case "conflict":
      return {
        status: "conflict",
        message: located.stoppedEarly
          ? "At least 2 self-consistent Nuitka carrier candidates were found; admission stopped at the second and later magic sites were not examined. Recognition does not choose between candidates by score."
          : `${located.candidates.length} self-consistent Nuitka carrier candidates were found; recognition does not choose between them by score.`,
        candidates: located.candidates.map((candidate) =>
          carrierClaim(candidate, candidateEvidence(candidate)),
        ),
      };
    case "located": {
      const first = located.candidates[0]!;
      const claim = carrierClaim(first, candidateEvidence(first));
      const recognitionRemaining =
        expandedBytes === undefined
          ? undefined
          : Math.max(0, expandedBytes - located.expandedBytesUsed);
      if (
        new Set(located.candidates.map((candidate) => candidate.layout)).size >
        1
      )
        return {
          status: "unsupported",
          message:
            "The fat Nuitka container mixes TOC and KAX/KAY stream slices; no single reader inventories both layout families.",
          claims: located.candidates.map((candidate) =>
            carrierClaim(candidate, candidateEvidence(candidate)),
          ),
        };
      if (first.layout === "toc") {
        const slices = located.candidates.map((candidate) =>
          tocStructure(
            candidate,
            located.readBytes,
            0,
            located.limitations ?? [],
          ),
        );
        const structure = {
          ...slices[0]!,
          expandedBytesUsed: located.expandedBytesUsed,
        };
        return slices.length === 1
          ? { status: "located", structure, claim }
          : { status: "located", structure, slices, claim };
      }
      const structures: NuitkaLocatedStructure[] = [];
      const sliceLimitations: string[] = [];
      let probeExpandedBytes = 0;
      for (const candidate of located.candidates) {
        const headRemaining =
          recognitionRemaining === undefined
            ? undefined
            : recognitionRemaining - probeExpandedBytes;
        const confirmation = await confirmNuitkaStreamCandidate(
          image,
          candidate,
          {
            ...(headRemaining === undefined
              ? {}
              : { expandedBytesRemaining: headRemaining }),
            ...(memberCount === undefined ? {} : { memberCount }),
            ...(memberBytes === undefined ? {} : { memberBytes }),
            readBytes: located.readBytes,
            carrierLimitations: [
              ...(located.limitations ?? []),
              ...sliceLimitations,
            ],
            ...(signal === undefined ? {} : { signal }),
          },
        );
        probeExpandedBytes += confirmation.expandedBytesUsed;
        if (confirmation.status === "limited") {
          if (confirmation.limit === "artifact_limits.nuitka.member_count")
            return {
              status: "limited",
              limit: confirmation.limit,
              message: `The confirmed member stream holds more records than artifact_limits.nuitka.member_count admits before its terminator; the layout stays unknown. Raise artifact_limits.nuitka.member_count to examine it.`,
              readBytes: located.readBytes,
              claims: [claim],
            };
          if (confirmation.limit === "artifact_limits.nuitka.member_bytes")
            return {
              status: "limited",
              limit: confirmation.limit,
              message: `The confirmed member stream declares a per-file member beyond artifact_limits.nuitka.member_bytes before the head interpretation was decided; the layout stays unknown. Raise artifact_limits.nuitka.member_bytes to examine it.`,
              readBytes: located.readBytes,
              claims: [claim],
            };
          return expandedBudgetStop(
            claim,
            located.readBytes,
            expandedBytes ?? 0,
          );
        }
        if (confirmation.status === "unsupported") {
          if (candidate.sliceName === undefined)
            return {
              status: "unsupported",
              message: `The confirmed Nuitka carrier has no unique self-consistent bounded head interpretation (${confirmation.detail}).`,
              claims: [claim],
            };
          sliceLimitations.push(
            `The fat slice ${candidate.sliceName} has no unique self-consistent bounded head interpretation (${confirmation.detail}); its members stay uninspected.`,
          );
          continue;
        }
        structures.push(confirmation.structure);
      }
      if (structures.length === 0)
        return {
          status: "unsupported",
          message:
            "No slice of the fat Nuitka container has a unique self-consistent bounded head interpretation.",
          claims: [claim],
        };
      const limitations = [...(located.limitations ?? []), ...sliceLimitations];
      const complete =
        limitations.length === 0
          ? structures
          : structures.map((structure) => ({
              ...structure,
              carrierLimitations: limitations,
            }));
      if (
        expandedBytes !== undefined &&
        probeExpandedBytes >
          Math.max(0, expandedBytes - located.expandedBytesUsed)
      )
        return expandedBudgetStop(claim, located.readBytes, expandedBytes);
      if (complete.length === 1)
        return {
          status: "located",
          structure: {
            ...complete[0]!,
            expandedBytesUsed: located.expandedBytesUsed + probeExpandedBytes,
          },
          claim,
        };
      return {
        status: "located",
        structure: {
          ...complete[0]!,
          expandedBytesUsed: located.expandedBytesUsed + probeExpandedBytes,
        },
        slices: complete.map((structure, index) =>
          index === 0 ? { ...structure, expandedBytesUsed: 0 } : structure,
        ),
        claim,
      };
    }
  }
};
