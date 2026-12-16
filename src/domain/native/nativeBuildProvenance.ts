import { constants as bufferConstants } from "node:buffer";
import { z } from "zod";
import { CoverageAccumulator } from "../coverageAccumulator.js";
import { analysisParameterLimitSchema } from "../analysisSettingDefinitions.js";

import {
  BINARY_ARCHITECTURES,
  RAW_ONLY_ARCHITECTURES,
} from "../binaryTargetTypes.js";
import { knownCoverageStatusSchema } from "../coverage.js";
import { digestSchema } from "../digests.js";
import { absoluteLocalPathStringSchema } from "../localPath.js";
import { maxStructureBytesSchema } from "./nativeStructureBudget.js";
import {
  parameterBudgetLimit,
  parameterBudgetSchema,
  type ParameterBudget,
} from "../parameterBudget.js";

/** Whole-file Latin-1 conversion must fit the active runtime's string representation. */
export const MAX_INSPECT_NATIVE_BUILD_PROVENANCE_FILE_BYTES =
  bufferConstants.MAX_STRING_LENGTH;
/** `max_file_bytes` of `inspect_native_build_provenance`. */
export const NATIVE_BUILD_PROVENANCE_FILE_BYTES = {
  minimum: 64,
  maximum: MAX_INSPECT_NATIVE_BUILD_PROVENANCE_FILE_BYTES,
  default_value: 67108864,
  unit: "bytes",
} as const satisfies ParameterBudget;
/** The `max_file_bytes` control that refused an image. */
export const nativeBuildProvenanceFileLimit = (effectiveValue: number) =>
  parameterBudgetLimit(
    "max_file_bytes",
    NATIVE_BUILD_PROVENANCE_FILE_BYTES,
    effectiveValue,
  );
/**
 * The caller chooses retention; the safe-integer maximum protects count precision.
 * The default remains bounded. Raising it explicitly trades memory for recovery;
 * an arbitrary operational ceiling would make later findings unrecoverable again.
 */
export const NATIVE_BUILD_PROVENANCE_FINDINGS = {
  minimum: 1,
  maximum: Number.MAX_SAFE_INTEGER,
  default_value: 16_384,
  unit: "count",
} as const satisfies ParameterBudget;

export const nativeBuildProvenanceFindingLimit = (effectiveValue: number) =>
  parameterBudgetLimit(
    "max_findings",
    NATIVE_BUILD_PROVENANCE_FINDINGS,
    effectiveValue,
  );

/** Default number of findings returned in one page. */
const DEFAULT_NATIVE_BUILD_PROVENANCE_PAGE = 512;
/** Upper bound on one returned page. */
export const MAX_NATIVE_BUILD_PROVENANCE_PAGE = 4096;
/** Characters of observed text kept for one finding. */
export const MAX_NATIVE_BUILD_PROVENANCE_VALUE_CHARS = 256;

/** Explicit-file build provenance inspection of one ELF, PE, or Mach-O image. */
export const inspectNativeBuildProvenanceInputSchema = z.strictObject({
  path: absoluteLocalPathStringSchema.describe(
    "Absolute filesystem path to an ELF, PE, or Mach-O image",
  ),
  max_file_bytes: parameterBudgetSchema(
    NATIVE_BUILD_PROVENANCE_FILE_BYTES,
  ).describe("Maximum stable artifact bytes to read (default 64 MiB)"),
  max_structure_bytes: maxStructureBytesSchema,
  max_findings: parameterBudgetSchema(
    NATIVE_BUILD_PROVENANCE_FINDINGS,
  ).describe(
    "Maximum distinct findings to retain before paging (default 16384); raise and repeat inspection to recover omitted findings",
  ),
  offset: z
    .number()
    .int()
    .min(0)
    .max(Number.MAX_SAFE_INTEGER)
    .default(0)
    .describe("Zero-based index of the first returned finding"),
  limit: z
    .number()
    .int()
    .min(1)
    .max(MAX_NATIVE_BUILD_PROVENANCE_PAGE)
    .default(DEFAULT_NATIVE_BUILD_PROVENANCE_PAGE)
    .describe("Maximum findings to return (default 512, max 4096)"),
});
export type InspectNativeBuildProvenanceInput = z.infer<
  typeof inspectNativeBuildProvenanceInputSchema
>;

export const NATIVE_BUILD_PROVENANCE_FORMATS = ["elf", "pe", "mach-o"] as const;

/**
 * compiler: a compiler identification string or record.
 * linker: a linker identification or the linker version a header declares.
 * target_attribute: a declared code-generation attribute (CPU, ISA, ABI, platform).
 * toolchain_record: a raw per-object toolchain record (PE Rich header entry).
 * library: a version string of a library that may be linked into the image.
 */
export const NATIVE_BUILD_PROVENANCE_KINDS = [
  "compiler",
  "linker",
  "target_attribute",
  "toolchain_record",
  "library",
] as const;

/** Structured sources examined, in report order. */
export const NATIVE_BUILD_PROVENANCE_SOURCES = [
  "elf_comment",
  "arm_attributes",
  "pe_linker_version",
  "pe_rich_header",
  "macho_build_version",
  "version_strings",
] as const;
export type NativeBuildProvenanceSource =
  (typeof NATIVE_BUILD_PROVENANCE_SOURCES)[number];

const uint = z.number().int().min(0).max(0xffffffff);
const locationSchema = z.strictObject({ offset: uint, bytes: uint.min(1) });

const findingSchema = z.strictObject({
  kind: z.enum(NATIVE_BUILD_PROVENANCE_KINDS),
  source: z.enum(NATIVE_BUILD_PROVENANCE_SOURCES),
  /** Toolchain, attribute, or library name. */
  name: z.string().min(1),
  /** Version text taken from the observed value, when the format carries one. */
  version: z.string().min(1).nullable(),
  /** Observed text or decoded field value, truncated to the value budget. */
  value: z.string().max(MAX_NATIVE_BUILD_PROVENANCE_VALUE_CHARS),
  /** Fixed-table reading of a numeric attribute value. */
  meaning: z.string().min(1).nullable(),
  /**
   * observed: the field or text is present as reported.
   * derived: the row also claims what the text implies (for example, that a
   * library is linked), which the text alone does not establish.
   */
  confidence: z.enum(["observed", "derived"]),
  basis: z.string().min(1),
  /** First file range; null when the value is decoded from a wider record. */
  location: locationSchema.nullable(),
  /** Times this exact value occurs in the examined source. */
  occurrences: z.number().int().min(1),
});
export type NativeBuildProvenanceFinding = z.infer<typeof findingSchema>;

const sourceStatusSchema = z.strictObject({
  source: z.enum(NATIVE_BUILD_PROVENANCE_SOURCES),
  /**
   * read: examined, findings (if any) are listed.
   * absent: the format supports it, the image does not carry it.
   * malformed: present but not decodable past `note`; earlier findings are kept.
   * not_applicable: the format does not define it.
   * not_examined: applicable but outside what this release reads (see note).
   */
  status: z.enum([
    "read",
    "absent",
    "malformed",
    "not_applicable",
    "not_examined",
  ]),
  note: z.string().min(1).nullable(),
});
export type NativeBuildProvenanceSourceStatus = z.infer<
  typeof sourceStatusSchema
>;

/** Coverage includes every applicable source, even when no finding was retained. */
export const nativeBuildProvenanceCoverage = (
  sources: readonly NativeBuildProvenanceSourceStatus[],
  omittedFindings: number,
): "complete" | "partial" => {
  const coverage = new CoverageAccumulator().recordComplete();
  for (const source of sources) {
    if (source.status === "malformed" || source.status === "not_examined")
      coverage.recordOmission(source.note ?? source.source);
  }
  if (omittedFindings > 0)
    coverage.recordOmission("Finding collection was incomplete.");
  return coverage.finalizeKnown();
};

/**
 * Facts this inspection does not establish. Absence of a string is never
 * evidence that a toolchain or library was not used.
 */
const NATIVE_BUILD_PROVENANCE_LIMITATIONS = [
  "This inspection reads headers, the ELF .comment and .ARM.attributes sections, the PE Rich header and linker version, Mach-O build-version load commands, and a fixed catalog of version-string formats. It does not execute or disassemble the image.",
  "Compiler identification names the toolchains that built some objects. An image may combine objects from several compilers, versions, or prebuilt libraries.",
  "A library row is an inference from embedded version text. The text may be copied as data, patched, or belong to an unused object; absence of catalog text does not establish that a library is absent.",
  "Optimization level, preprocessor configuration, and library build options are not inferred.",
  "PE Rich header product ids and build numbers are reported raw and are not mapped to tool releases; the Rich header checksum is not validated.",
] as const;

/** Fixed caveats plus recovery owned by the collection that omitted findings. */
export const nativeBuildProvenanceLimitations = (
  maxFindings: number,
  omittedFindings: number,
): string[] => [
  ...NATIVE_BUILD_PROVENANCE_LIMITATIONS,
  ...(omittedFindings === 0
    ? []
    : [
        "The max_findings allowance (" +
          String(maxFindings) +
          ") omitted " +
          String(omittedFindings) +
          " finding occurrence(s). Raise max_findings and repeat inspection, then page with offset and limit.",
      ]),
];

const artifactSchema = z.strictObject({
  path: absoluteLocalPathStringSchema,
  sha256: digestSchema,
  bytes: z
    .number()
    .int()
    .min(0)
    .max(MAX_INSPECT_NATIVE_BUILD_PROVENANCE_FILE_BYTES),
});

const coverageSchema = z.strictObject({
  /** Partial when a source or finding could not be fully examined or retained. */
  status: knownCoverageStatusSchema,
  /** Distinct findings collected; pages index into this list. */
  total_findings: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
  returned_findings: z
    .number()
    .int()
    .min(0)
    .max(MAX_NATIVE_BUILD_PROVENANCE_PAGE),
  offset: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
  limit: z.number().int().min(1).max(MAX_NATIVE_BUILD_PROVENANCE_PAGE),
  omission_limits: z
    .array(analysisParameterLimitSchema)
    .length(1)
    .exactOptional(),
});

/** One file, its examined sources, and the toolchain facts they carry. */
export const nativeBuildProvenanceSchema = z.strictObject({
  artifact: artifactSchema,
  format: z.enum(NATIVE_BUILD_PROVENANCE_FORMATS),
  /** CPU family from the container header; null when it is not a recognized family. */
  architecture: z
    .enum(BINARY_ARCHITECTURES)
    .exclude([...RAW_ONLY_ARCHITECTURES])
    .nullable(),
  sources: z
    .array(sourceStatusSchema)
    .length(NATIVE_BUILD_PROVENANCE_SOURCES.length),
  /** The requested page of distinct findings, in source order. */
  findings: z.array(findingSchema).max(MAX_NATIVE_BUILD_PROVENANCE_PAGE),
  coverage: coverageSchema,
  /** Findings past the collection bound, repeats included, counted but not kept. */
  omitted_findings: z.number().int().min(0),
  limitations: z.array(z.string().min(1)),
});
export type NativeBuildProvenance = z.infer<typeof nativeBuildProvenanceSchema>;
