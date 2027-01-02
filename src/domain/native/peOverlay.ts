import { z } from "zod";

import type { AnalysisParameterLimit } from "../analysisSettings.js";
import { knownCoverageStatusSchema } from "../coverage.js";
import { knownCoverage } from "../coverageAccumulator.js";
import { artifactReportSourceSchema } from "../artifactReportSource.js";
import { digestSchema } from "../digests.js";
import { absoluteLocalPathStringSchema } from "../localPath.js";
import {
  parameterBudgetLimit,
  parameterBudgetSchema,
  type ParameterBudget,
} from "../parameterBudget.js";
import { malformedInput, truncatedInput } from "../parseFailure.js";
import { peHeaderAnomaliesSchema } from "./peHeaderAnomalies.js";
import type { PeImage, PeImageSection } from "./peImage.js";
import {
  admitPeSecurityDirectory,
  PE_SECURITY_DIRECTORY_DEFECTS,
  type PeSecurityDirectoryDefect,
  type PeSecurityDirectoryEntry,
} from "../pe/peSecurityDirectory.js";

const peSecurityDirectoryDefects = Object.keys(
  PE_SECURITY_DIRECTORY_DEFECTS,
) as PeSecurityDirectoryDefect[];

const uint = z.number().int().min(0).max(0xffffffff);

export const MAX_INSPECT_PE_OVERLAY_FILE_BYTES = 536870912;

export const PE_OVERLAY_FILE_BYTES = {
  minimum: 64,
  maximum: MAX_INSPECT_PE_OVERLAY_FILE_BYTES,
  default_value: 67_108_864,
  unit: "bytes",
} as const satisfies ParameterBudget;

export const peOverlayFileLimit = (
  effectiveValue: number,
): AnalysisParameterLimit =>
  parameterBudgetLimit("max_file_bytes", PE_OVERLAY_FILE_BYTES, effectiveValue);
export const PE_OVERLAY_RAW_ALIGNMENT = 0x200 as const;
const IMAGE_SCN_CNT_CODE = 0x00000020;
const IMAGE_SCN_CNT_INITIALIZED_DATA = 0x00000040;
export const IMAGE_SCN_CNT_UNINITIALIZED_DATA = 0x00000080;
export const PE_OVERLAY_ENTROPY_WINDOW_BYTES = 4096 as const;
export const PE_OVERLAY_PREFIX_BYTES = 16 as const;
export const PE_OVERLAY_MAX_REPORTED_SECTIONS = 96 as const;

export const peOverlaySectionBudgetLimitation = (declared: number): string =>
  `The image declares ${String(declared)} sections; only the first ${String(PE_OVERLAY_MAX_REPORTED_SECTIONS)} are listed. Every declared section counts toward the image end.`;

export const PE_OVERLAY_LEADING_FORMATS = [
  "unrecognized",
  "ines",
  "game-boy-rom",
  "gba-rom",
  "nds",
  "renpy-archive",
  "anvil-region",
  "lua-bytecode",
  "mega-drive-rom",
  "n64-rom",
  "psx-exe",
  "zip",
  "godot-pck",
  "qt-rcc",
  "unityfs",
  "wxapkg",
  "jimage",
  "uimage",
  "mcuboot",
  "nso",
  "nro",
  "android-boot-image",
  "android-ota-payload",
  "android-vbmeta",
  "android-dtbo",
  "android-sparse-image",
  "android-super-image",
  "ubi-image",
  "romfs",
  "ext4",
  "erofs",
  "intel-hex",
  "srec",
  "uf2",
  "dfuse",
  "amiga-hunk",
  "bflt",
  "esp-image",
  "fit",
  "windows-prefetch",
  "swf",
  "qualcomm-mbn",
  "apple-img4",
  "apple-pef",
  "mql-program",
  "ntfs-mft",
  "plist",
  "tar",
  "ar",
  "dotnet-resources",
  "dds",
  "glb",
  "ktx",
  "ktx2",
  "ogg-opus",
  "riff-xma2",
  "bink2",
  "vulkan-pipeline-cache",
  "evtx",
  "nettrace",
  "windows-minidump",
  "sqlite",
  "windows-shortcut",
  "python-pyc",
  "delphi-map",
  "maven-pom",
  "openapi-json",
  "jvm-class",
  "baml",
  "devicetree",
  "esp-nvs",
  "deb",
  "labview-rsrc",
  "hermes-bytecode",
  "systemd-journal",
  "auditd-log",
  "kubernetes-audit-log",
] as const;
export type PeOverlayLeadingFormat =
  (typeof PE_OVERLAY_LEADING_FORMATS)[number];

export const PE_OVERLAY_LIMITATIONS = [
  "This inspection does not identify packers and does not claim that an overlay is a packed payload.",
  "This inspection does not verify Authenticode signatures, certificate chains, or digest coverage.",
  "Bytes inside the mapped image, including section slack between virtual size and raw size, are not reported as an overlay. Appended data can hide there.",
  "Matching nonzero SectionAlignment and FileAlignment below 512 bytes preserve raw pointers. Other images use 512-byte downward rounding.",
] as const;

export const PE_OVERLAY_MALFORMED_SECURITY_LIMITATIONS: Readonly<
  Record<PeSecurityDirectoryDefect, string>
> = Object.fromEntries(
  Object.entries(PE_SECURITY_DIRECTORY_DEFECTS).map(([defect, message]) => [
    defect,
    `IMAGE_DIRECTORY_ENTRY_SECURITY is malformed: ${message} No certificate table is separated; its bytes are reported as ordinary ranges.`,
  ]),
) as Record<PeSecurityDirectoryDefect, string>;

export const PE_OVERLAY_STRADDLING_SECURITY_LIMITATION =
  "IMAGE_DIRECTORY_ENTRY_SECURITY starts inside the PE image and ends in the overlay. No certificate table is separated; the overlay bytes are reported as ordinary ranges." as const;

export const inspectPeOverlayInputSchema = z.strictObject({
  path: absoluteLocalPathStringSchema.describe(
    "Absolute filesystem path to a PE image",
  ),
  max_file_bytes: parameterBudgetSchema(PE_OVERLAY_FILE_BYTES).describe(
    "Maximum stable artifact bytes to read (default 64 MiB)",
  ),
});
export type InspectPeOverlayInput = z.infer<typeof inspectPeOverlayInputSchema>;

const sectionSchema = z.strictObject({
  index: z.number().int().min(0).max(0xffff),
  name: z.string().max(8),
  pointer_to_raw_data: uint,
  rounded_pointer_to_raw_data: uint,
  size_of_raw_data: uint,
  characteristics: uint,
  raw_pointer_rounded: z.boolean(),
  extends_image: z.boolean(),
});

const entropySummarySchema = z.strictObject({
  window_bytes: z.literal(PE_OVERLAY_ENTROPY_WINDOW_BYTES),
  sampled_bytes: z.number().int().min(1).max(PE_OVERLAY_ENTROPY_WINDOW_BYTES),
  shannon_bits: z.number().min(0).max(8),
});

const certificateRangeSchema = z.strictObject({
  role: z.literal("certificate_table"),
  offset: uint,
  size: z.number().int().min(1).max(0xffffffff),
});

const otherRangeSchema = z.strictObject({
  role: z.literal("other"),
  offset: uint,
  size: z.number().int().min(1).max(0xffffffff),
  sha256: digestSchema,
  entropy: entropySummarySchema,
  prefix_hex: z.string().regex(/^(?:[0-9a-f]{2}){1,16}$/u),
  leading_format: z.enum(PE_OVERLAY_LEADING_FORMATS),
});

const rangeSchema = z.discriminatedUnion("role", [
  certificateRangeSchema,
  otherRangeSchema,
]);

const peOverlayObjectSchema = z.strictObject({
  artifact: artifactReportSourceSchema(uint),
  format: z.enum(["pe32", "pe32-plus"]),
  machine: uint,
  size_of_headers: uint,
  image_end: uint,
  file_size: uint,
  present: z.boolean(),
  raw_pointer_rounding: z.strictObject({
    alignment: z.union([z.literal(1), z.literal(PE_OVERLAY_RAW_ALIGNMENT)]),
    direction: z.literal("down"),
  }),
  sections: z.array(sectionSchema).max(PE_OVERLAY_MAX_REPORTED_SECTIONS),
  section_coverage: z.strictObject({
    status: knownCoverageStatusSchema,
    declared: z.number().int().min(0).max(0xffff),
    reported: z.number().int().min(0).max(PE_OVERLAY_MAX_REPORTED_SECTIONS),
  }),
  security_directory: z.discriminatedUnion("status", [
    z.strictObject({ status: z.literal("absent") }),
    z.strictObject({ status: z.literal("table"), offset: uint, size: uint }),
    z.strictObject({
      status: z.literal("malformed"),
      offset: uint,
      size: uint,
      defect: z.enum(peSecurityDirectoryDefects),
    }),
  ]),
  ranges: z.array(rangeSchema).max(3),
  header_anomalies: peHeaderAnomaliesSchema.optional(),
  limitations: z.array(z.string().min(1)),
});
export type PeOverlay = z.infer<typeof peOverlayObjectSchema>;

export interface PeOverlaySectionInput {
  readonly index: number;
  readonly name: string;
  readonly pointerToRawData: number;
  readonly sizeOfRawData: number;
  readonly characteristics: number;
}

export interface PeOverlayHeaderFacts {
  readonly sizeOfHeaders: number;
  readonly sectionAlignment: number;
  readonly fileAlignment: number;
  readonly sections: Iterable<PeOverlaySectionInput>;
}

export interface PeOverlayLayoutRange {
  readonly role: "certificate_table" | "other";
  readonly offset: number;
  readonly size: number;
}

export interface PeOverlayLayout {
  readonly size_of_headers: number;
  readonly raw_pointer_rounding: PeOverlay["raw_pointer_rounding"];
  readonly image_end: number;
  readonly file_size: number;
  readonly present: boolean;
  readonly sections: PeOverlay["sections"];
  readonly section_coverage: PeOverlay["section_coverage"];
  readonly security_directory: PeOverlay["security_directory"];
  readonly ranges: readonly PeOverlayLayoutRange[];
  readonly limitations: readonly string[];
}

const uint32 = (value: number): boolean =>
  Number.isSafeInteger(value) && value >= 0 && value <= 0xffffffff;

const roundPeRawPointer = (pointer: number, alignment: number): number =>
  pointer - (pointer % alignment);

const peSectionExtendsImage = (
  sizeOfRawData: number,
  characteristics: number,
): boolean =>
  sizeOfRawData > 0 &&
  ((characteristics & IMAGE_SCN_CNT_UNINITIALIZED_DATA) === 0 ||
    (characteristics &
      (IMAGE_SCN_CNT_CODE | IMAGE_SCN_CNT_INITIALIZED_DATA)) !==
      0);

const sectionDiskLayout = (
  pointer: number,
  size: number,
  characteristics: number,
  alignment: number,
) => {
  const rounded = roundPeRawPointer(pointer, alignment);
  const extendsImage = peSectionExtendsImage(size, characteristics);
  return {
    end: extendsImage ? pointer + size : 0,
    fields: {
      rounded_pointer_to_raw_data: rounded,
      raw_pointer_rounded: rounded !== pointer,
      extends_image: extendsImage,
    },
  };
};

const admitSection = (
  section: PeOverlaySectionInput,
  fileSize: number,
  end: number,
): void => {
  if (
    !uint32(section.pointerToRawData) ||
    !uint32(section.sizeOfRawData) ||
    !uint32(section.characteristics) ||
    !Number.isInteger(section.index) ||
    section.index < 0
  )
    throw malformedInput(
      "pe",
      `PE section index ${String(section.index)} has a raw field that is not a file dword.`,
      { field: `section[${String(section.index)}]` },
    );
  if (end > fileSize)
    throw truncatedInput(
      "pe",
      `PE section index ${String(section.index)} raw range ${String(section.pointerToRawData)} + ${String(section.sizeOfRawData)} leaves the artifact.`,
      {
        offset: section.pointerToRawData,
        field: `section[${String(section.index)}].PointerToRawData`,
        extent: {
          availableBytes: Math.max(0, fileSize - section.pointerToRawData),
          requiredBytes: section.sizeOfRawData,
        },
      },
    );
};

const overlayRanges = (
  imageEnd: number,
  fileSize: number,
  table: { readonly offset: number; readonly size: number } | null,
): readonly PeOverlayLayoutRange[] => {
  const whole = (): readonly PeOverlayLayoutRange[] =>
    imageEnd === fileSize
      ? []
      : [{ role: "other", offset: imageEnd, size: fileSize - imageEnd }];
  if (table === null) return whole();
  const end = table.offset + table.size;
  if (end <= imageEnd) return whole();
  const ranges: PeOverlayLayoutRange[] = [];
  if (table.offset > imageEnd)
    ranges.push({
      role: "other",
      offset: imageEnd,
      size: table.offset - imageEnd,
    });
  ranges.push({
    role: "certificate_table",
    offset: table.offset,
    size: table.size,
  });
  if (end < fileSize)
    ranges.push({ role: "other", offset: end, size: fileSize - end });
  return ranges;
};

const peOverlayDirectoryLayout = (
  securityDirectory: PeSecurityDirectoryEntry | undefined,
  sizeOfHeaders: number,
  imageEnd: number,
  fileSize: number,
) => {
  const security = admitPeSecurityDirectory(
    securityDirectory,
    sizeOfHeaders,
    fileSize,
  );
  const straddles =
    security.status === "table" &&
    security.offset < imageEnd &&
    security.offset + security.size > imageEnd;
  return {
    security_directory: security,
    ranges: overlayRanges(
      imageEnd,
      fileSize,
      security.status === "table" && !straddles ? security : null,
    ),
    straddles,
  };
};

export const computePeOverlay = (
  headers: PeOverlayHeaderFacts,
  fileSize: number,
  securityDirectory: PeSecurityDirectoryEntry | undefined,
): PeOverlayLayout => {
  if (!uint32(fileSize))
    throw malformedInput("pe", "PE file size is not a byte count.");
  if (!uint32(headers.sizeOfHeaders))
    throw malformedInput("pe", "PE SizeOfHeaders is not a file dword.", {
      field: "SizeOfHeaders",
    });
  if (headers.sizeOfHeaders > fileSize)
    throw truncatedInput("pe", "PE SizeOfHeaders leaves the artifact.", {
      offset: 0,
      field: "SizeOfHeaders",
      extent: {
        availableBytes: fileSize,
        requiredBytes: headers.sizeOfHeaders,
      },
    });
  const sections: PeOverlay["sections"][number][] = [];
  const alignment =
    headers.fileAlignment > 0 &&
    headers.fileAlignment < PE_OVERLAY_RAW_ALIGNMENT &&
    headers.sectionAlignment === headers.fileAlignment
      ? 1
      : PE_OVERLAY_RAW_ALIGNMENT;
  let imageEnd = headers.sizeOfHeaders;
  let declared = 0;
  for (const section of headers.sections) {
    declared += 1;
    const { end, fields } = sectionDiskLayout(
      section.pointerToRawData,
      section.sizeOfRawData,
      section.characteristics,
      alignment,
    );
    admitSection(section, fileSize, end);
    if (sections.length < PE_OVERLAY_MAX_REPORTED_SECTIONS)
      sections.push({
        index: section.index,
        name: section.name,
        pointer_to_raw_data: section.pointerToRawData,
        size_of_raw_data: section.sizeOfRawData,
        characteristics: section.characteristics,
        ...fields,
      });
    imageEnd = Math.max(imageEnd, end);
  }
  const partial = declared > sections.length;
  const coverage: PeOverlay["section_coverage"] = {
    status: knownCoverage(
      !partial,
      "section inventory truncated at inline row budget",
    ),
    declared,
    reported: sections.length,
  };
  const { security_directory, ranges, straddles } = peOverlayDirectoryLayout(
    securityDirectory,
    headers.sizeOfHeaders,
    imageEnd,
    fileSize,
  );
  return {
    size_of_headers: headers.sizeOfHeaders,
    raw_pointer_rounding: { alignment, direction: "down" },
    image_end: imageEnd,
    file_size: fileSize,
    present: imageEnd < fileSize,
    sections,
    section_coverage: coverage,
    security_directory,
    ranges,
    limitations: [
      ...PE_OVERLAY_LIMITATIONS,
      ...(security_directory.status === "malformed"
        ? [PE_OVERLAY_MALFORMED_SECURITY_LIMITATIONS[security_directory.defect]]
        : []),
      ...(straddles ? [PE_OVERLAY_STRADDLING_SECURITY_LIMITATION] : []),
      ...(partial ? [peOverlaySectionBudgetLimitation(declared)] : []),
    ],
  };
};

function* overlaySections(
  sections: readonly PeImageSection[],
): Generator<PeOverlaySectionInput, void, undefined> {
  for (const [index, section] of sections.entries())
    yield {
      index,
      name: section.name,
      pointerToRawData: section.raw_offset,
      sizeOfRawData: section.raw_size,
      characteristics: section.characteristics,
    };
}

export const computePeImageOverlay = (
  image: PeImage,
  fileSize: number,
): PeOverlayLayout =>
  computePeOverlay(
    {
      sizeOfHeaders: image.pe_size_of_headers,
      sectionAlignment: image.pe_section_alignment,
      fileAlignment: image.pe_file_alignment,
      sections: overlaySections(image.sections),
    },
    fileSize,
    image.pe_data_directories[4],
  );

const coverageMatches = ({ sections, section_coverage }: PeOverlay): boolean =>
  section_coverage.reported === sections.length &&
  (section_coverage.status === "complete"
    ? section_coverage.declared === sections.length
    : sections.length === PE_OVERLAY_MAX_REPORTED_SECTIONS &&
      section_coverage.declared > sections.length);

const sectionsMatch = (report: PeOverlay): boolean => {
  if (!coverageMatches(report)) return false;
  let imageEnd = report.size_of_headers;
  for (const [index, section] of report.sections.entries()) {
    const { end, fields } = sectionDiskLayout(
      section.pointer_to_raw_data,
      section.size_of_raw_data,
      section.characteristics,
      report.raw_pointer_rounding.alignment,
    );
    if (
      section.index !== index ||
      section.rounded_pointer_to_raw_data !==
        fields.rounded_pointer_to_raw_data ||
      section.raw_pointer_rounded !== fields.raw_pointer_rounded ||
      section.extends_image !== fields.extends_image
    )
      return false;
    imageEnd = Math.max(imageEnd, end);
  }
  const endMatches =
    report.section_coverage.status === "complete"
      ? imageEnd === report.image_end
      : imageEnd <= report.image_end;
  return endMatches && report.image_end >= report.size_of_headers;
};

const directoryLayoutMatches = (report: PeOverlay): boolean => {
  const directory = report.security_directory;
  const expected = peOverlayDirectoryLayout(
    directory.status === "absent"
      ? undefined
      : { address: directory.offset, size: directory.size },
    report.size_of_headers,
    report.image_end,
    report.file_size,
  );
  if (
    directory.status !== expected.security_directory.status ||
    (directory.status === "malformed" &&
      expected.security_directory.status === "malformed" &&
      directory.defect !== expected.security_directory.defect) ||
    report.ranges.length !== expected.ranges.length
  )
    return false;
  for (const [index, range] of report.ranges.entries()) {
    const span = expected.ranges[index];
    if (
      !span ||
      range.role !== span.role ||
      range.offset !== span.offset ||
      range.size !== span.size
    )
      return false;
    if (range.role === "other") {
      const sampled = Math.min(range.size, PE_OVERLAY_ENTROPY_WINDOW_BYTES);
      const prefixBytes = Math.min(range.size, PE_OVERLAY_PREFIX_BYTES);
      if (
        range.entropy.sampled_bytes !== sampled ||
        range.prefix_hex.length !== prefixBytes * 2
      )
        return false;
    }
  }
  return true;
};

export const peOverlaySchema = peOverlayObjectSchema.refine(
  (report) =>
    report.file_size === report.artifact.bytes &&
    report.size_of_headers <= report.file_size &&
    report.image_end <= report.file_size &&
    report.present === report.image_end < report.file_size &&
    sectionsMatch(report) &&
    directoryLayoutMatches(report),
  "PE overlay layout is inconsistent with its reported headers or artifact extent.",
);
