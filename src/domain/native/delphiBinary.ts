import { z } from "zod";
import { knownCoverageStatusSchema } from "../coverage.js";
import {
  MAX_INSPECT_PE_FILE_BYTES,
  PE_RESOURCE_ENTRY_BUDGET,
} from "./peResources.js";
import {
  parameterBudgetSchema,
  type ParameterBudget,
} from "../parameterBudget.js";
import { BINARY_ARCHITECTURES } from "../binaryTargetTypes.js";
import { BinaryReader } from "../binaryContainer.js";
import { digestSchema } from "../digests.js";
import { DEFAULT_STATIC_READ_BYTES } from "../artifactReadBudget.js";
import {
  absoluteLocalPathStringSchema,
  localPathStringSchema,
} from "../localPath.js";
import { dfmFormSchema } from "./delphiDfm.js";
import { DELPHI_VMT_LAYOUT_IDS, delphiClassSchema } from "./delphiVmt.js";
import { decodeUtf8PreservingBomOrNull } from "../strictUtf8.js";

/** `PACKAGEINFO`, the RT_RCDATA resource the Delphi linker writes. */
export const PACKAGEINFO_RESOURCE_NAME = "PACKAGEINFO";
/** `DVCLAL`, the RT_RCDATA license resource the Delphi linker writes. */
export const DVCLAL_RESOURCE_NAME = "DVCLAL";
/** Section names the UPX and MPRESS packers leave in a packed image. */
export const PACKER_SECTION_NAMES = [
  "UPX0",
  "UPX1",
  "UPX2",
  ".MPRESS1",
  ".MPRESS2",
] as const;

/** `max_classes`: validated VMTs reported before the scan stops. */
export const DELPHI_CLASS_BUDGET = {
  minimum: 1,
  maximum: 262_144,
  default_value: 16_384,
  unit: "count",
} as const satisfies ParameterBudget;
/** `max_form_objects`: DFM objects decoded across all forms. */
export const DELPHI_FORM_OBJECT_BUDGET = {
  minimum: 1,
  maximum: 1_048_576,
  default_value: 16_384,
  unit: "count",
} as const satisfies ParameterBudget;
/** `max_form_properties`: DFM properties decoded across all forms. */
export const DELPHI_FORM_PROPERTY_BUDGET = {
  minimum: 1,
  maximum: 4_194_304,
  default_value: 131_072,
  unit: "count",
} as const satisfies ParameterBudget;

/**
 * `max_handler_lookups`: class checks spent binding form event handlers
 * across all forms. Each parent-chain step and each declaring class a handler
 * name's lookup inspects costs one unit; a name no class declares, or one the
 * form already looked up, costs nothing.
 */
export const DELPHI_HANDLER_LOOKUP_BUDGET = {
  minimum: 1,
  maximum: 67_108_864,
  default_value: 4_194_304,
  unit: "count",
} as const satisfies ParameterBudget;

/**
 * `max_package_entries`: PACKAGEINFO required-package and unit rows decoded.
 * The counts are signed 32-bit, so the resource alone does not bound them.
 */
export const DELPHI_PACKAGE_ENTRY_BUDGET = {
  minimum: 1,
  maximum: 4_194_304,
  default_value: 65_536,
  unit: "count",
} as const satisfies ParameterBudget;

/**
 * `max_published_members`: published method and field entries decoded across
 * all classes. Classes may share one table, so the rows a report holds are
 * bounded here rather than by `max_classes` or the table bytes.
 */
export const DELPHI_PUBLISHED_MEMBER_BUDGET = {
  minimum: 1,
  maximum: 4_194_304,
  default_value: 262_144,
  unit: "count",
} as const satisfies ParameterBudget;

export const inspectDelphiBinaryInputSchema = z.strictObject({
  path: absoluteLocalPathStringSchema.describe(
    "Absolute filesystem path to a PE executable or DLL",
  ),
  max_file_bytes: z
    .number()
    .int()
    .min(64)
    .max(MAX_INSPECT_PE_FILE_BYTES)
    .default(DEFAULT_STATIC_READ_BYTES)
    .describe(
      "Maximum bytes this reader reads from the artifact: the headers, every file-backed section outside the resource section (the VMT scan reads them whole), the resource directory and the RT_RCDATA resources it decodes (default 64 MiB). The file may be larger; its one hashing pass is not counted",
    ),
  max_entries: parameterBudgetSchema(PE_RESOURCE_ENTRY_BUDGET).describe(
    "Maximum resource directory entries to examine; exceeding the budget fails without partial success",
  ),
  max_classes: parameterBudgetSchema(DELPHI_CLASS_BUDGET).describe(
    "Maximum validated classes to report; the VMT scan stops at the budget and reports coverage as stopped",
  ),
  max_published_members: parameterBudgetSchema(
    DELPHI_PUBLISHED_MEMBER_BUDGET,
  ).describe(
    "Maximum published method and field entries to decode across all classes; decoding stops at the budget, marks the class tables it did not finish as stopped and reports coverage as partial",
  ),
  max_package_entries: parameterBudgetSchema(
    DELPHI_PACKAGE_ENTRY_BUDGET,
  ).describe(
    "Maximum PACKAGEINFO required-package and unit entries to decode; decoding stops at the budget and reports PACKAGEINFO as stopped with the entries read before it",
  ),
  max_form_objects: parameterBudgetSchema(DELPHI_FORM_OBJECT_BUDGET).describe(
    "Maximum DFM objects to decode across all forms; decoding stops at the budget and reports the form as stopped",
  ),
  max_form_properties: parameterBudgetSchema(
    DELPHI_FORM_PROPERTY_BUDGET,
  ).describe(
    "Maximum DFM properties to decode across all forms, each list element, set element and collection item included; decoding stops at the budget and reports the form as stopped",
  ),
  max_handler_lookups: parameterBudgetSchema(
    DELPHI_HANDLER_LOOKUP_BUDGET,
  ).describe(
    "Maximum class checks to spend binding event handlers across all forms: each parent-chain step and each class that declares a looked-up handler name counts once. Binding stops at the budget, keeps the handlers bound before it and reports the form as stopped",
  ),
});
export type InspectDelphiBinaryInput = z.infer<
  typeof inspectDelphiBinaryInputSchema
>;

const uint = z.number().int().min(0).max(0xffffffff);

/**
 * Module type from the PACKAGEINFO flags, indexed by `pfModuleTypeMask`
 * ($C0000000) shifted down: pfPackageModule $00000000, pfLibraryModule
 * $80000000 and pfExeModule $C0000000; $40000000 is not defined.
 */
export const PACKAGE_MODULE_TYPES = [
  "package",
  "unknown",
  "library",
  "executable",
] as const;
/**
 * Producer from the PACKAGEINFO flags, indexed by `pfProducerMask`
 * ($0C000000) shifted down: pfV3Produced, pfProducerUndefined,
 * pfBCB4Produced and pfDelphi4Produced.
 */
export const PACKAGE_PRODUCERS = [
  "pre-delphi-4",
  "undefined",
  "c++builder",
  "delphi",
] as const;

const packageHeaderFields = {
  offset: uint,
  bytes: uint,
  flags: uint,
  module_type: z.enum(PACKAGE_MODULE_TYPES),
  producer: z.enum(PACKAGE_PRODUCERS),
  /** Runtime packages this module requires. */
  requires: z.array(z.string()),
  /** Units compiled into this module, in PACKAGEINFO order. */
  units: z.array(z.strictObject({ name: z.string(), flags: uint })),
};

const packageInfoSchema = z.discriminatedUnion("status", [
  z.strictObject({
    status: z.literal("decoded"),
    ...packageHeaderFields,
    /** The DCP/BPI name a package records; null for other modules. */
    dcp_name: z.string().nullable(),
  }),
  /**
   * `max_package_entries` ran out: the flags are complete, and `requires`
   * and `units` hold the entries read before the stop.
   */
  z.strictObject({
    status: z.literal("stopped"),
    ...packageHeaderFields,
    stop_reason: z.literal("max_package_entries"),
  }),
  z.strictObject({
    status: z.literal("malformed"),
    offset: uint,
    bytes: uint,
    reason: z.string().min(1),
  }),
]);
export type DelphiPackageInfo = z.infer<typeof packageInfoSchema>;

export const DELPHI_MARKERS = [
  "packageinfo",
  "dvclal",
  "tpf0_forms",
  "vmt_tobject",
  "vmt_hierarchy",
] as const;
export type DelphiMarker = (typeof DELPHI_MARKERS)[number];

export const DELPHI_UNKNOWN_REASONS = [
  "no_markers",
  "packed",
  "insufficient_markers",
] as const;

/**
 * `inspection_failed`: the report is the partial observation of a failed
 * inspection, and the VMT scan had not finished when it failed.
 */
const coverageStop = z
  .enum(["max_classes", "max_published_members", "inspection_failed"])
  .nullable();

/** Report fields without the cross-field checks, for projections that pick them. */
export const delphiBinaryFieldsSchema = z.strictObject({
  artifact: z.strictObject({
    path: localPathStringSchema,
    sha256: digestSchema,
    bytes: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
  }),
  format: z.enum(["pe32", "pe32-plus"]),
  architecture: z.enum(BINARY_ARCHITECTURES).nullable(),
  /** Optional-header ImageBase as lowercase hex; RVAs are relative to it. */
  image_base: z.string().regex(/^0x[0-9a-f]+$/),
  verdict: z.strictObject({
    status: z.enum(["identified", "unknown"]),
    /** Producer recorded in PACKAGEINFO; null without a decoded PACKAGEINFO or a Delphi/C++Builder producer. */
    producer: z.enum(["delphi", "c++builder"]).nullable(),
    unknown_reason: z.enum(DELPHI_UNKNOWN_REASONS).nullable(),
    markers: z.array(z.enum(DELPHI_MARKERS)),
    basis: z.string().min(1),
  }),
  package_info: packageInfoSchema.nullable(),
  dvclal: z
    .strictObject({ offset: uint, bytes: uint, sha256: digestSchema })
    .nullable(),
  vmt: z.strictObject({
    /** Layouts at least one class validated with. */
    layouts: z.array(z.enum(DELPHI_VMT_LAYOUT_IDS)),
    classes: z.array(delphiClassSchema),
    coverage: z.strictObject({
      /** `partial` when `stop_reason` names what stopped the scan. */
      status: knownCoverageStatusSchema,
      stop_reason: coverageStop,
      /** Sections whose bytes were scanned for self-pointers. */
      sections: z.array(z.string()),
      /** Self-pointer candidates found. */
      candidates: z.int().nonnegative(),
      /** Candidates whose layout did not validate. */
      rejected: z.int().nonnegative(),
    }),
  }),
  forms: z.strictObject({
    items: z.array(dfmFormSchema),
    coverage: z.strictObject({
      /** `partial` when a form budget stopped decoding or a failed inspection left forms unread. */
      status: knownCoverageStatusSchema,
      /** RT_RCDATA resources that start with `TPF0`. */
      located: z.int().nonnegative(),
      decoded: z.int().nonnegative(),
      objects: z.int().nonnegative(),
      properties: z.int().nonnegative(),
    }),
  }),
  /** UPX or MPRESS section names; a packed image's code and resources are compressed. */
  packer_sections: z.array(z.string().min(1)),
  limitations: z.array(z.string().min(1)).min(1),
});

export type DelphiBinaryReport = z.infer<typeof delphiBinaryFieldsSchema>;
export type DelphiVerdict = DelphiBinaryReport["verdict"];

export const delphiBinarySchema = delphiBinaryFieldsSchema.superRefine(
  (report, context) => {
    const expected = classifyDelphiBinary(report);
    const actual = report.verdict;
    if (
      expected.status !== actual.status ||
      expected.producer !== actual.producer ||
      expected.unknown_reason !== actual.unknown_reason ||
      expected.basis !== actual.basis ||
      expected.markers.join() !== actual.markers.join()
    )
      context.addIssue({
        code: "custom",
        path: ["verdict"],
        message: "Verdict does not follow from the reported markers",
      });
    if (
      (report.vmt.coverage.status === "partial") !==
      (report.vmt.coverage.stop_reason !== null)
    )
      context.addIssue({
        code: "custom",
        path: ["vmt", "coverage"],
        message: "A stopped VMT scan names its stop reason",
      });
  },
);

/** The structural markers a report carries, in DELPHI_MARKERS order. */
export const delphiMarkers = (
  report: Pick<DelphiBinaryReport, "package_info" | "dvclal" | "vmt" | "forms">,
): DelphiMarker[] => {
  const classes = report.vmt.classes;
  const present: Record<DelphiMarker, boolean> = {
    packageinfo:
      report.package_info !== null &&
      report.package_info.status !== "malformed",
    dvclal: report.dvclal !== null,
    tpf0_forms: report.forms.items.some((form) => form.status === "decoded"),
    vmt_tobject: classes.some(
      (entry) => entry.name === "TObject" && entry.parent.status === "none",
    ),
    vmt_hierarchy: classes.some((entry) => entry.parent.status === "resolved"),
  };
  return DELPHI_MARKERS.filter((marker) => present[marker]);
};

/**
 * The verdict follows from the markers alone. PACKAGEINFO and validated VMTs
 * are Delphi/C++Builder linker and compiler structures; TPF0 forms and
 * DVCLAL support them but Free Pascal/Lazarus also writes TPF0 form streams,
 * so they cannot identify the toolchain alone.
 */
export const classifyDelphiBinary = (
  report: Pick<
    DelphiBinaryReport,
    "package_info" | "dvclal" | "vmt" | "forms" | "packer_sections"
  >,
): DelphiVerdict => {
  const markers = delphiMarkers(report);
  const info = report.package_info;
  const producer =
    info !== null &&
    info.status !== "malformed" &&
    (info.producer === "delphi" || info.producer === "c++builder")
      ? info.producer
      : null;
  const structural = markers.filter(
    (marker) => marker !== "dvclal" && marker !== "tpf0_forms",
  );
  if (structural.length > 0)
    return {
      status: "identified",
      producer,
      unknown_reason: null,
      markers,
      basis: `Delphi/C++Builder structures found: ${markers.join(", ")}.${producer === null ? " The producer is not recorded." : ` PACKAGEINFO records ${producer} as the producer.`}`,
    };
  if (markers.length > 0)
    return {
      status: "unknown",
      producer: null,
      unknown_reason: "insufficient_markers",
      markers,
      basis: `Only ${markers.join(", ")} found; Free Pascal/Lazarus also writes TPF0 form streams, and neither marker establishes the toolchain without PACKAGEINFO or a validated VMT.`,
    };
  return report.packer_sections.length > 0
    ? {
        status: "unknown",
        producer: null,
        unknown_reason: "packed",
        markers,
        basis: `No Delphi structure was found, and the image has packer sections (${report.packer_sections.join(", ")}) that compress code and resources; unpack it and inspect again.`,
      }
    : {
        status: "unknown",
        producer: null,
        unknown_reason: "no_markers",
        markers,
        basis:
          "No PACKAGEINFO, DVCLAL, TPF0 form or validated Delphi VMT was found.",
      };
};

const PF_MODULE_TYPE_SHIFT = 30;
const PF_PRODUCER_SHIFT = 26;
const PF_MODULE_TYPE_MASK = 0xc0000000;

/**
 * Decode a PACKAGEINFO payload as SysUtils.GetPackageInfo reads it:
 * `Flags: Cardinal; RequiresCount: Integer`, then each required package
 * (`HashCode: Byte`, NUL-terminated name), `ContainsCount: Integer`, each
 * unit (`Flags: Byte`, `HashCode: Byte`, NUL-terminated name), and for a
 * package its DCP name. Names are UTF-8 in Unicode Delphi and ASCII before.
 */
export const decodePackageInfo = (
  bytes: Buffer,
  range: { readonly offset: number; readonly bytes: number },
  maxEntries: number,
): DelphiPackageInfo => {
  let at = 0;
  let remaining = maxEntries;
  const fail = (reason: string): DelphiPackageInfo => ({
    status: "malformed",
    ...range,
    reason,
  });
  const count = (label: string): number | string => {
    if (at + 4 > bytes.length) return `${label} count is truncated.`;
    const value = new BinaryReader(bytes, true, "pe").i32(at);
    at += 4;
    // Each entry needs at least two bytes.
    if (value < 0 || value > (bytes.length - at) / 2)
      return `${label} count ${String(value)} does not fit the resource.`;
    return value;
  };
  const name = (label: string): string | undefined => {
    const end = bytes.indexOf(0, at);
    if (end < 0) return undefined;
    const text = decodeUtf8PreservingBomOrNull(bytes.subarray(at, end));
    at = end + 1;
    return text === null || text.length === 0 ? undefined : text;
  };
  if (bytes.length < 4) return fail("Flags are truncated.");
  const flags = new BinaryReader(bytes, true, "pe").u32(0);
  const header = {
    ...range,
    flags,
    module_type:
      PACKAGE_MODULE_TYPES[(flags >>> PF_MODULE_TYPE_SHIFT) & 3] ?? "unknown",
    producer:
      PACKAGE_PRODUCERS[(flags >>> PF_PRODUCER_SHIFT) & 3] ?? "undefined",
  } as const;
  const requires: string[] = [];
  const units: { name: string; flags: number }[] = [];
  // Each row is charged before it is allocated.
  const stopped = (): DelphiPackageInfo => ({
    status: "stopped",
    ...header,
    requires,
    units,
    stop_reason: "max_package_entries",
  });
  at = 4;
  const requiresCount = count("Requires");
  if (typeof requiresCount === "string") return fail(requiresCount);
  for (let index = 0; index < requiresCount; index += 1) {
    if (remaining === 0) return stopped();
    remaining -= 1;
    at += 1; // HashCode
    const value = name("Required package");
    if (value === undefined)
      return fail(`Required package ${String(index)} name is unreadable.`);
    requires.push(value);
  }
  const containsCount = count("Contains");
  if (typeof containsCount === "string") return fail(containsCount);
  for (let index = 0; index < containsCount; index += 1) {
    if (remaining === 0) return stopped();
    remaining -= 1;
    if (at + 2 > bytes.length)
      return fail(`Unit ${String(index)} is truncated.`);
    const unitFlags = bytes[at] ?? 0;
    at += 2; // Flags, HashCode
    const value = name("Unit");
    if (value === undefined)
      return fail(`Unit ${String(index)} name is unreadable.`);
    units.push({ name: value, flags: unitFlags });
  }
  let dcpName: string | null = null;
  // pfPackageModule is zero: a package's DCP name follows its units.
  if ((flags & PF_MODULE_TYPE_MASK) === 0 && at < bytes.length) {
    at += 1; // HashCode
    const value = name("DCP");
    if (value === undefined) return fail("DCP name is unreadable.");
    dcpName = value;
  }
  return {
    status: "decoded",
    ...header,
    requires,
    units,
    dcp_name: dcpName,
  };
};
