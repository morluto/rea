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
import { dfmFormSchema, dfmResourceKeySchema } from "./delphiDfm.js";
import { DELPHI_VMT_LAYOUT_IDS, delphiClassSchema } from "./delphiVmt.js";
import { decodeUtf8PreservingBomOrNull } from "../strictUtf8.js";

export const PACKAGEINFO_RESOURCE_NAME = "PACKAGEINFO";
export const DVCLAL_RESOURCE_NAME = "DVCLAL";
export const PACKER_SECTION_NAMES = [
  "UPX0",
  "UPX1",
  "UPX2",
  ".MPRESS1",
  ".MPRESS2",
] as const;

export const DELPHI_CLASS_BUDGET = {
  minimum: 1,
  maximum: 262_144,
  default_value: 16_384,
  unit: "count",
} as const satisfies ParameterBudget;
export const DELPHI_FORM_OBJECT_BUDGET = {
  minimum: 1,
  maximum: 1_048_576,
  default_value: 16_384,
  unit: "count",
} as const satisfies ParameterBudget;
export const DELPHI_FORM_PROPERTY_BUDGET = {
  minimum: 1,
  maximum: 4_194_304,
  default_value: 131_072,
  unit: "count",
} as const satisfies ParameterBudget;

export const DELPHI_PACKAGE_ENTRY_BUDGET = {
  minimum: 1,
  maximum: 4_194_304,
  default_value: 65_536,
  unit: "count",
} as const satisfies ParameterBudget;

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
});
export type InspectDelphiBinaryInput = z.infer<
  typeof inspectDelphiBinaryInputSchema
>;

const uint = z.number().int().min(0).max(0xffffffff);

export const PACKAGE_MODULE_TYPES = [
  "package",
  "unknown",
  "library",
  "executable",
] as const;
const PACKAGE_MODULE_TYPES_BY_FLAG = [
  "executable",
  "package",
  "library",
  "executable",
] as const;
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
  requires: z.array(z.string()),
  units: z.array(z.strictObject({ name: z.string(), flags: uint })),
};

const packageInfoSchema = z.discriminatedUnion("status", [
  z.strictObject({
    status: z.literal("decoded"),
    ...packageHeaderFields,
    dcp_name: z.string().nullable(),
  }),
  z.strictObject({
    status: z.literal("stopped"),
    ...packageHeaderFields,
    stop_reason: z.literal("max_package_entries"),
  }),
  z.strictObject({
    status: z.literal("malformed"),
    offset: uint,
    bytes: uint,
    flags: uint.nullable(),
    module_type: z.enum(PACKAGE_MODULE_TYPES).nullable(),
    producer: z.enum(PACKAGE_PRODUCERS).nullable(),
    requires: z.array(z.string()),
    units: z.array(z.strictObject({ name: z.string(), flags: uint })),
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

const coverageStop = z
  .enum(["max_classes", "max_published_members", "inspection_failed"])
  .nullable();

export const delphiBinaryFieldsSchema = z.strictObject({
  artifact: z.strictObject({
    path: localPathStringSchema,
    sha256: digestSchema,
    bytes: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
  }),
  format: z.enum(["pe32", "pe32-plus"]),
  architecture: z.enum(BINARY_ARCHITECTURES).nullable(),
  image_base: z.string().regex(/^0x[0-9a-f]+$/),
  verdict: z.strictObject({
    status: z.enum(["identified", "unknown"]),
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
    layouts: z.array(z.enum(DELPHI_VMT_LAYOUT_IDS)),
    classes: z.array(delphiClassSchema),
    coverage: z.strictObject({
      status: knownCoverageStatusSchema,
      stop_reason: coverageStop,
      sections: z.array(z.string()),
      candidates: z.int().nonnegative(),
      rejected: z.int().nonnegative(),
    }),
  }),
  forms: z.strictObject({
    resources: z.array(dfmResourceKeySchema),
    items: z.array(dfmFormSchema),
    coverage: z.strictObject({
      status: knownCoverageStatusSchema,
      located: z.int().nonnegative(),
      decoded: z.int().nonnegative(),
      objects: z.int().nonnegative(),
      properties: z.int().nonnegative(),
    }),
  }),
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
    for (const [index, form] of report.forms.items.entries())
      if (form.resource_index >= report.forms.resources.length)
        context.addIssue({
          code: "custom",
          path: ["forms", "items", index, "resource_index"],
          message: "A form's resource index names a listed resource",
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

export const decodePackageInfo = (
  bytes: Buffer,
  range: { readonly offset: number; readonly bytes: number },
  maxEntries: number,
): DelphiPackageInfo => {
  let at = 0;
  let remaining = maxEntries;
  const count = (label: string): number | string => {
    if (at + 4 > bytes.length) return `${label} count is truncated.`;
    const value = new BinaryReader(bytes, true, "pe").i32(at);
    at += 4;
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
  if (bytes.length < 4)
    return {
      status: "malformed",
      ...range,
      flags: null,
      module_type: null,
      producer: null,
      requires: [],
      units: [],
      reason: "Flags are truncated.",
    };
  const flags = new BinaryReader(bytes, true, "pe").u32(0);
  const header = {
    ...range,
    flags,
    module_type:
      PACKAGE_MODULE_TYPES_BY_FLAG[(flags >>> PF_MODULE_TYPE_SHIFT) & 3] ??
      "unknown",
    producer:
      PACKAGE_PRODUCERS[(flags >>> PF_PRODUCER_SHIFT) & 3] ?? "undefined",
  } as const;
  const requires: string[] = [];
  const units: { name: string; flags: number }[] = [];
  const fail = (reason: string): DelphiPackageInfo => ({
    status: "malformed",
    ...header,
    requires,
    units,
    reason,
  });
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
    at += 1;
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
    at += 2;
    const value = name("Unit");
    if (value === undefined)
      return fail(`Unit ${String(index)} name is unreadable.`);
    units.push({ name: value, flags: unitFlags });
  }
  let dcpName: string | null = null;
  if ((flags & PF_MODULE_TYPE_MASK) === 0x40000000 && at < bytes.length) {
    at += 1;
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
