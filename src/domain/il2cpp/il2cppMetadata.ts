import { z } from "zod";
import { requirePresence } from "../schemaConstraints.js";
import { digestSchema } from "../digests.js";
import {
  absoluteLocalPathStringSchema,
  localPathStringSchema,
} from "../localPath.js";
import { canonicalBase64Schema } from "../stringPatterns.js";
import type { MachoSliceArchitecture } from "../apple/machoTargetSelection.js";
import type { AnalysisParameterLimit } from "../analysisSettings.js";
import { maxStructureBytesSchema } from "../native/nativeStructureBudget.js";
import { firstDeclaringTypeCycle } from "./il2cppDeclaringTypes.js";

const IL2CPP_BINARY_ARCHITECTURES = ["arm64", "amd64"] as const;

export const IL2CPP_SLICE_SELECTORS = {
  arm64: "arm64",
  amd64: "x86_64",
} as const satisfies Record<
  (typeof IL2CPP_BINARY_ARCHITECTURES)[number],
  MachoSliceArchitecture
>;
export type Il2cppBinaryArchitecture = keyof typeof IL2CPP_SLICE_SELECTORS;

export const DEFAULT_IL2CPP_NATIVE_INDEX_BYTES = 1024 * 1024 * 1024;
export const DEFAULT_IL2CPP_FILE_BYTES = 256 * 1024 * 1024;
export const DEFAULT_IL2CPP_OUTPUT_BYTES = 64 * 1024 * 1024;
export const DEFAULT_IL2CPP_BINARY_BYTES = 1024 * 1024 * 1024;
export const DEFAULT_IL2CPP_NATIVE_TYPE_TEXT_BYTES = 64 * 1024 * 1024;
export const DEFAULT_IL2CPP_NATIVE_CANDIDATES = 65_536;
export const DEFAULT_IL2CPP_MODULE_ARRAY_CANDIDATES = 64;

const IL2CPP_METADATA_BUDGETS = {
  max_file_bytes: {
    minimum: 1,
    maximum: DEFAULT_IL2CPP_FILE_BYTES,
    default_value: DEFAULT_IL2CPP_FILE_BYTES,
    unit: "bytes",
  },
  max_output_bytes: {
    minimum: 1,
    maximum: DEFAULT_IL2CPP_OUTPUT_BYTES,
    default_value: DEFAULT_IL2CPP_OUTPUT_BYTES,
    unit: "bytes",
  },
  max_binary_bytes: {
    minimum: 1,
    maximum: DEFAULT_IL2CPP_BINARY_BYTES,
    default_value: DEFAULT_IL2CPP_BINARY_BYTES,
    unit: "bytes",
  },
  max_native_type_text_bytes: {
    minimum: 1,
    maximum: DEFAULT_IL2CPP_NATIVE_TYPE_TEXT_BYTES,
    default_value: DEFAULT_IL2CPP_NATIVE_TYPE_TEXT_BYTES,
    unit: "bytes",
  },
  max_native_candidates: {
    minimum: 1,
    maximum: DEFAULT_IL2CPP_NATIVE_CANDIDATES,
    default_value: DEFAULT_IL2CPP_NATIVE_CANDIDATES,
    unit: "count",
  },
  max_module_array_candidates: {
    minimum: 1,
    maximum: 4_096,
    default_value: DEFAULT_IL2CPP_MODULE_ARRAY_CANDIDATES,
    unit: "count",
  },
} as const;

type Il2cppMetadataBudgetParameter = keyof typeof IL2CPP_METADATA_BUDGETS;

export const il2cppBudgetLimit = (
  parameter: Il2cppMetadataBudgetParameter,
  effectiveValue: number,
): AnalysisParameterLimit => ({
  control_kind: "parameter",
  parameter,
  effective_value: effectiveValue,
  ...IL2CPP_METADATA_BUDGETS[parameter],
  applies_at: "next_call",
});

export const il2cppNativeIndexLimit = (
  effectiveBytes: number,
): AnalysisParameterLimit => ({
  control_kind: "parameter",
  parameter: "max_native_index_bytes",
  effective_value: effectiveBytes,
  unit: "bytes",
  minimum: 1,
  maximum: Number.MAX_SAFE_INTEGER,
  default_value: DEFAULT_IL2CPP_NATIVE_INDEX_BYTES,
  applies_at: "next_call",
});

export const IL2CPP_METADATA_MAGIC = 0xfab11baf;

export const IL2CPP_METADATA_SECTION_NAMES = [
  "stringLiterals",
  "stringLiteralData",
  "strings",
  "events",
  "properties",
  "methods",
  "parameterDefaultValues",
  "fieldDefaultValues",
  "fieldAndParameterDefaultValueData",
  "fieldMarshaledSizes",
  "parameters",
  "fields",
  "genericParameters",
  "genericParameterConstraints",
  "genericContainers",
  "nestedTypes",
  "interfaces",
  "vtableMethods",
  "interfaceOffsets",
  "typeDefinitions",
  "images",
  "assemblies",
  "fieldRefs",
  "referencedAssemblies",
  "attributeData",
  "attributeDataRanges",
  "unresolvedIndirectCallParameterTypes",
  "unresolvedIndirectCallParameterRanges",
  "windowsRuntimeTypeNames",
  "windowsRuntimeStrings",
  "exportedTypeDefinitions",
] as const;

const LEGACY_ATTRIBUTE_AND_CALL_SECTIONS = [
  "attributesInfo",
  "attributeTypes",
  "unresolvedVirtualCallParameterTypes",
  "unresolvedVirtualCallParameterRanges",
] as const;

export const IL2CPP_METADATA_V27_SECTION_NAMES = [
  ...IL2CPP_METADATA_SECTION_NAMES.slice(0, 24),
  ...LEGACY_ATTRIBUTE_AND_CALL_SECTIONS,
  ...IL2CPP_METADATA_SECTION_NAMES.slice(28),
] as const;

export const IL2CPP_METADATA_V24_SECTION_NAMES = [
  ...IL2CPP_METADATA_SECTION_NAMES.slice(0, 22),
  "metadataUsageLists",
  "metadataUsagePairs",
  "fieldRefs",
  "referencedAssemblies",
  ...LEGACY_ATTRIBUTE_AND_CALL_SECTIONS,
  "windowsRuntimeTypeNames",
  "exportedTypeDefinitions",
] as const;

const IL2CPP_METADATA_EARLY_V24_SECTION_NAMES = [
  ...IL2CPP_METADATA_V24_SECTION_NAMES.slice(0, 20),
  "rgctxEntries",
  ...IL2CPP_METADATA_V24_SECTION_NAMES.slice(20),
] as const;

export const IL2CPP_METADATA_VERSIONS = [24, 27, 29, 31, 39] as const;
export type Il2cppMetadataVersion = (typeof IL2CPP_METADATA_VERSIONS)[number];
export const IL2CPP_EARLY_V24_LAYOUTS = ["24.0", "24.1"] as const;
export type Il2cppEarlyV24Layout = (typeof IL2CPP_EARLY_V24_LAYOUTS)[number];

export const il2cppMetadataSectionNames = (
  layout: Il2cppMetadataVersion | Il2cppEarlyV24Layout,
): readonly IL2cppMetadataSectionName[] =>
  typeof layout === "string"
    ? IL2CPP_METADATA_EARLY_V24_SECTION_NAMES
    : layout === 24
      ? IL2CPP_METADATA_V24_SECTION_NAMES
      : layout === 27
        ? IL2CPP_METADATA_V27_SECTION_NAMES
        : IL2CPP_METADATA_SECTION_NAMES;

const count = z.number().int().nonnegative();
const optionalIndex = z.number().int().min(-1);
const indexWidth = z.union([z.literal(1), z.literal(2), z.literal(4)]);

export const inspectIl2cppMetadataInputSchema = requirePresence(
  z.strictObject({
    path: absoluteLocalPathStringSchema.describe(
      "Absolute filesystem path to a Unity IL2CPP global-metadata.dat file",
    ),
    detail: z
      .enum(["complete", "summary"])
      .default("summary")
      .describe(
        "summary (default) retains complete Evidence and returns identity and collection counts; complete returns every image, type, method, member, parameter and string-literal row inline",
      ),
    binary_path: absoluteLocalPathStringSchema
      .optional()
      .describe(
        "Absolute path to the caller-selected matching 64-bit IL2CPP binary (Mach-O GameAssembly.dylib, PE GameAssembly.dll or ELF libil2cpp.so); static reading, never executed",
      ),
    binary_architecture: z
      .enum(IL2CPP_BINARY_ARCHITECTURES)
      .optional()
      .describe(
        "Slice to read from a universal Mach-O binary_path; required for universal binaries and rejected otherwise",
      ),
    generic_instances: z
      .boolean()
      .optional()
      .describe(
        "Also link generic method instances (genericMethodTable rows) to code addresses with Il2CppDumper-style Type<Args>$$Method<Args> names; needs binary_path",
      ),
    max_file_bytes: z
      .number()
      .int()
      .min(IL2CPP_METADATA_BUDGETS.max_file_bytes.minimum)
      .max(IL2CPP_METADATA_BUDGETS.max_file_bytes.maximum)
      .optional()
      .describe(
        `Maximum bytes read from global-metadata.dat (default ${String(DEFAULT_IL2CPP_FILE_BYTES)}, up to ${String(IL2CPP_METADATA_BUDGETS.max_file_bytes.maximum)})`,
      ),
    max_output_bytes: z
      .number()
      .int()
      .min(IL2CPP_METADATA_BUDGETS.max_output_bytes.minimum)
      .max(IL2CPP_METADATA_BUDGETS.max_output_bytes.maximum)
      .optional()
      .describe(
        `Maximum encoded UTF-8 bytes admitted for the retained complete IL2CPP metadata report (default ${String(DEFAULT_IL2CPP_OUTPUT_BYTES)}, up to ${String(IL2CPP_METADATA_BUDGETS.max_output_bytes.maximum)})`,
      ),
    max_binary_bytes: z
      .number()
      .int()
      .min(IL2CPP_METADATA_BUDGETS.max_binary_bytes.minimum)
      .max(IL2CPP_METADATA_BUDGETS.max_binary_bytes.maximum)
      .optional()
      .describe(
        `Maximum bytes read from binary_path (default ${String(DEFAULT_IL2CPP_BINARY_BYTES)}, up to ${String(IL2CPP_METADATA_BUDGETS.max_binary_bytes.maximum)}); needs binary_path`,
      ),
    max_structure_bytes: maxStructureBytesSchema.describe(
      "Maximum bytes of one native header, section or load-command table decoded from binary_path, and of its decoded section names (default 16 MiB); needs binary_path",
    ),
    max_native_index_bytes: z
      .int()
      .positive()
      .max(Number.MAX_SAFE_INTEGER)
      .optional()
      .describe(
        `Estimated bytes admitted for an ELF binary_path's relocated-pointer index, charged per distinct relocated address; omitted means ${String(DEFAULT_IL2CPP_NATIVE_INDEX_BYTES)} (1 GiB). Raise it on the next call when linking stops at this allowance; no restart. Host memory and the binary file allowance stay independent. Needs binary_path`,
      ),
    max_native_type_text_bytes: z
      .number()
      .int()
      .min(IL2CPP_METADATA_BUDGETS.max_native_type_text_bytes.minimum)
      .max(IL2CPP_METADATA_BUDGETS.max_native_type_text_bytes.maximum)
      .optional()
      .describe(
        `Maximum UTF-8 bytes retained in the native type-name rendering cache workspace (default ${String(DEFAULT_IL2CPP_NATIVE_TYPE_TEXT_BYTES)}, up to ${String(IL2CPP_METADATA_BUDGETS.max_native_type_text_bytes.maximum)}); needs binary_path`,
      ),
    max_native_candidates: z
      .number()
      .int()
      .min(IL2CPP_METADATA_BUDGETS.max_native_candidates.minimum)
      .max(IL2CPP_METADATA_BUDGETS.max_native_candidates.maximum)
      .optional()
      .describe(
        `Maximum entries retained in the native module-name trie and name-address index (default ${String(DEFAULT_IL2CPP_NATIVE_CANDIDATES)}, up to ${String(IL2CPP_METADATA_BUDGETS.max_native_candidates.maximum)}); needs binary_path`,
      ),
    max_module_array_candidates: z
      .number()
      .int()
      .min(IL2CPP_METADATA_BUDGETS.max_module_array_candidates.minimum)
      .max(IL2CPP_METADATA_BUDGETS.max_module_array_candidates.maximum)
      .optional()
      .describe(
        `Maximum candidate module pointer arrays retained during the executable-reference fallback search (default ${String(DEFAULT_IL2CPP_MODULE_ARRAY_CANDIDATES)}, up to ${String(IL2CPP_METADATA_BUDGETS.max_module_array_candidates.maximum)}); needs binary_path`,
      ),
  }),
  [
    {
      when: "binary_architecture",
      requires: "binary_path",
      message: "binary_architecture selects a slice of binary_path.",
    },
    {
      when: "generic_instances",
      equals: true,
      requires: "binary_path",
      message: "generic_instances links generic methods in binary_path.",
    },
    {
      when: "max_binary_bytes",
      requires: "binary_path",
      message: "max_binary_bytes bounds reading binary_path.",
    },
    {
      when: "max_structure_bytes",
      requires: "binary_path",
      message:
        "max_structure_bytes bounds decoding container tables of binary_path.",
    },
    {
      when: "max_native_index_bytes",
      requires: "binary_path",
      message:
        "max_native_index_bytes bounds the pointer index of binary_path.",
    },
    {
      when: "max_native_type_text_bytes",
      requires: "binary_path",
      message:
        "max_native_type_text_bytes bounds native type-name rendering from binary_path.",
    },
    {
      when: "max_native_candidates",
      requires: "binary_path",
      message:
        "max_native_candidates bounds module-name indexing of binary_path.",
    },
    {
      when: "max_module_array_candidates",
      requires: "binary_path",
      message:
        "max_module_array_candidates bounds module-array fallback search in binary_path.",
    },
  ],
);

export type IL2cppMetadataSectionName = z.infer<
  typeof il2cppMetadataSectionSchema
>["name"];

export const il2cppMetadataSectionSchema = z.strictObject({
  name: z.enum([
    ...IL2CPP_METADATA_SECTION_NAMES,
    ...LEGACY_ATTRIBUTE_AND_CALL_SECTIONS,
    "metadataUsageLists",
    "metadataUsagePairs",
    "rgctxEntries",
  ]),
  offset: count,
  size: count,
  count: count.nullable(),
});

export const il2cppMetadataImageSchema = z.strictObject({
  name: z.string(),
  type_start: optionalIndex,
  type_count: count,
});

export const il2cppMetadataTypeSchema = z.strictObject({
  name: z.string(),
  namespace: z.string(),
  method_start: optionalIndex,
  method_count: count,
  nested_type_start: optionalIndex,
  nested_type_count: count,
  declaring_type: optionalIndex.describe(
    "Enclosing TypeDefinitionIndex derived from nestedTypes; -1 means no enclosing metadata type was recorded",
  ),
});

export const il2cppMetadataMethodSchema = z.strictObject({
  name: z.string(),
  declaring_type: optionalIndex.describe(
    "Declared TypeDefinitionIndex from this MethodDefinition; -1 is an absent reference",
  ),
});

export const il2cppMetadataMemberSchema = z.strictObject({
  name: z.string(),
  declaring_type: optionalIndex,
});

export const il2cppMetadataParameterSchema = z.strictObject({
  name: z.string(),
  method: optionalIndex,
});

export const il2cppMetadataStringLiteralSchema = z.strictObject({
  value: z.string().nullable(),
  value_base64: canonicalBase64Schema.nullable(),
});

const addressPattern = /^0x[0-9a-f]{1,16}$/u;
export const il2cppAddressSchema = z.string().regex(addressPattern);

export const IL2CPP_METHOD_ADDRESS_STATES = [
  "code",
  "no-body",
  "unknown",
] as const;

export const il2cppMethodAddressSchema = z.strictObject({
  state: z.enum(IL2CPP_METHOD_ADDRESS_STATES),
  address: il2cppAddressSchema.nullable(),
  rva: il2cppAddressSchema.nullable(),
});

export const il2cppTypeReferenceSchema = z.strictObject({
  type: optionalIndex,
  name: z.string().nullable(),
});

export const il2cppCodeGenModuleSchema = z.strictObject({
  image: count,
  address: il2cppAddressSchema,
  method_pointer_count: count,
});

export const il2cppGenericMethodIssueSchema = z.strictObject({
  row: count,
  address: il2cppAddressSchema,
  message: z.string(),
});

export const il2cppGenericMethodLinkSchema = z.strictObject({
  generic_method_pointers_field: il2cppAddressSchema.nullable(),
  generic_method_pointers_count: count.nullable(),
  generic_method_table: il2cppAddressSchema,
  generic_method_table_count: count,
  generic_method_table_stride: z
    .union([z.literal(12), z.literal(16)])
    .nullable(),
  method_specs_count: count,
  generic_insts_count: count,
  issues: z.array(il2cppGenericMethodIssueSchema),
});

export const il2cppGenericMethodInstanceSchema =
  il2cppMethodAddressSchema.extend({
    method_spec: count,
    method: z.number().int().nullable(),
    name: z.string().nullable(),
  });

export const il2cppBinaryLinkSchema = z.strictObject({
  artifact: z.strictObject({
    path: localPathStringSchema,
    sha256: digestSchema,
    bytes: count,
  }),
  format: z.enum(["elf", "macho", "pe"]),
  architecture: z.string(),
  image_base: il2cppAddressSchema,
  code_gen_modules_field: il2cppAddressSchema.nullable(),
  code_gen_modules_array: il2cppAddressSchema,
  code_gen_modules: z.array(il2cppCodeGenModuleSchema),
  types_field: il2cppAddressSchema.nullable(),
  types_count: count,
  generic_methods: il2cppGenericMethodLinkSchema.nullable(),
});

export const il2cppMetadataObjectSchema = z.strictObject({
  artifact: z.strictObject({
    path: localPathStringSchema,
    sha256: digestSchema,
    bytes: count,
  }),
  magic: z.literal(IL2CPP_METADATA_MAGIC),
  metadata_version: z.union(
    IL2CPP_METADATA_VERSIONS.map((version) => z.literal(version)),
  ),
  version_layout: z
    .enum(IL2CPP_EARLY_V24_LAYOUTS)
    .describe(
      "Record layout of a version 24 file with the older 272-byte header; absent for every other file",
    )
    .exactOptional(),
  index_widths: z.strictObject({
    type_definition: indexWidth,
    generic_container: indexWidth,
    parameter: indexWidth,
    type: indexWidth,
    type_width_source: z.enum([
      "interface-offsets-record",
      "type-definition-record",
      "fixed-width-version",
    ]),
  }),
  sections: z.array(il2cppMetadataSectionSchema),
  images: z.array(il2cppMetadataImageSchema),
  types: z.array(il2cppMetadataTypeSchema),
  methods: z.array(il2cppMetadataMethodSchema),
  fields: z.array(il2cppMetadataMemberSchema),
  properties: z.array(il2cppMetadataMemberSchema),
  events: z.array(il2cppMetadataMemberSchema),
  parameters: z.array(il2cppMetadataParameterSchema),
  string_literals: z.array(il2cppMetadataStringLiteralSchema),
  binary: il2cppBinaryLinkSchema.nullable(),
  method_addresses: z.array(il2cppMethodAddressSchema),
  return_types: z.array(il2cppTypeReferenceSchema),
  field_types: z.array(il2cppTypeReferenceSchema),
  parameter_types: z.array(il2cppTypeReferenceSchema),
  generic_method_instances: z
    .array(il2cppGenericMethodInstanceSchema)
    .nullable(),
  limitations: z.array(z.string()),
});

export const il2cppMetadataMemberCollections = [
  "fields",
  "properties",
  "events",
  "parameters",
  "string_literals",
] as const;

export const il2cppMetadataBinaryCollections = [
  "method_addresses",
  "return_types",
  "field_types",
  "parameter_types",
] as const;

const il2cppMetadataParentObjectSchema = il2cppMetadataObjectSchema
  .partial({
    fields: true,
    properties: true,
    events: true,
    parameters: true,
    string_literals: true,
    binary: true,
    method_addresses: true,
    return_types: true,
    field_types: true,
    parameter_types: true,
    generic_method_instances: true,
  })
  .extend({
    binary: il2cppBinaryLinkSchema
      .partial({ generic_methods: true })
      .nullable()
      .optional(),
  });

const codeRowContradicts = (
  row: { state: string; address: string | null; rva: string | null },
  imageBase: string | undefined,
) =>
  row.state === "code"
    ? row.address === null ||
      row.rva === null ||
      imageBase === undefined ||
      (addressPattern.test(row.address) &&
        addressPattern.test(row.rva) &&
        addressPattern.test(imageBase) &&
        BigInt(row.address) !== BigInt(imageBase) + BigInt(row.rva))
    : row.address !== null || row.rva !== null;

const validateMetadataFacts = (
  report: z.infer<typeof il2cppMetadataParentObjectSchema>,
  context: z.RefinementCtx,
): void => {
  const issue = (path: (string | number)[], message: string): void =>
    context.addIssue({ code: "custom", path, message });

  if (report.version_layout !== undefined && report.metadata_version !== 24)
    issue(["version_layout"], "Only version 24 files have an older layout.");
  const names = il2cppMetadataSectionNames(
    report.version_layout ?? report.metadata_version,
  );
  if (report.sections.length !== names.length)
    issue(
      ["sections"],
      `Version ${report.metadata_version} headers have ${names.length} sections.`,
    );
  report.sections.forEach((section, index) => {
    if (section.name !== names[index])
      issue(["sections", index, "name"], "Sections must follow header order.");
    if (section.offset + section.size > report.artifact.bytes)
      issue(
        ["sections", index],
        "Section range is outside the selected artifact.",
      );
  });
  if (report.binary != null)
    for (const collection of [
      "return_types",
      "field_types",
      "parameter_types",
    ] as const)
      report[collection]?.forEach((row, index) => {
        if (
          row.type >= report.binary!.types_count ||
          (row.type === -1 && row.name !== null)
        )
          issue(
            [collection, index],
            "Type reference is outside the linked type table or names an unavailable type.",
          );
      });
  report.binary?.code_gen_modules.forEach((row, index) => {
    if (row.image >= report.images.length)
      issue(
        ["binary", "code_gen_modules", index, "image"],
        "Code-generation module image is outside the retained images.",
      );
  });
  report.method_addresses?.forEach((row, index) => {
    if (codeRowContradicts(row, report.binary?.image_base))
      issue(
        ["method_addresses", index],
        "Only a code row carries an address and RVA; both are then present.",
      );
  });
  report.types.forEach((row, index) => {
    if (row.declaring_type >= report.types.length)
      issue(
        ["types", index, "declaring_type"],
        "Enclosing type is outside the retained type definitions.",
      );
  });
  const cycleWalk = firstDeclaringTypeCycle(report.types);
  let cycle = cycleWalk.next();
  while (!cycle.done) cycle = cycleWalk.next();
  if (cycle.value !== null)
    issue(
      ["types", cycle.value, "declaring_type"],
      "Enclosing type relationships contain a cycle.",
    );
  for (const collection of [
    "methods",
    "fields",
    "properties",
    "events",
  ] as const)
    report[collection]?.forEach((row, index) => {
      if (row.declaring_type >= report.types.length)
        issue(
          [collection, index, "declaring_type"],
          "Member owner is outside the retained type definitions.",
        );
    });
  report.parameters?.forEach((row, index) => {
    if (row.method >= report.methods.length)
      issue(
        ["parameters", index, "method"],
        "Parameter owner is outside the retained method definitions.",
      );
  });
  const linkedRows = {
    method_addresses: report.methods,
    return_types: report.methods,
    field_types: report.fields,
    parameter_types: report.parameters,
  };
  for (const collection of il2cppMetadataBinaryCollections) {
    const rows = report[collection];
    if ((report.binary === undefined) !== (rows === undefined)) {
      issue(
        [collection],
        `${collection} is retained exactly when the binary link field is.`,
      );
      continue;
    }
    const owners = linkedRows[collection];
    if (rows === undefined) continue;
    const expected = report.binary === null ? 0 : owners?.length;
    if (expected === undefined || rows.length !== expected)
      issue(
        [collection],
        `A linked binary needs one ${collection} row per metadata row; none without one.`,
      );
  }
  if (report.generic_method_instances !== undefined) {
    const generic = report.binary?.generic_methods ?? null;
    if (
      (generic === null) !== (report.generic_method_instances === null) ||
      (generic !== null &&
        report.generic_method_instances!.length !==
          generic.generic_method_table_count)
    )
      issue(
        ["generic_method_instances"],
        "Generic method instances need one row per genericMethodTable entry and its registration facts; neither without the other.",
      );
    if (
      generic !== null &&
      [
        generic.generic_method_pointers_field,
        generic.generic_method_pointers_count,
        generic.generic_method_table_stride,
      ].some(
        (value) =>
          (value === null) !== (generic.generic_method_table_count === 0),
      )
    )
      issue(
        ["binary", "generic_methods"],
        "Only an empty genericMethodTable leaves the pointer field, pointer count and stride unselected; a nonempty one selects all three.",
      );
  } else if (report.binary?.generic_methods != null)
    issue(
      ["generic_method_instances"],
      "Generic registration facts need their instance rows.",
    );
  const issued = new Set(
    report.binary?.generic_methods?.issues.map((issue) => issue.row),
  );
  const unmatched = new Set(issued);
  report.generic_method_instances?.forEach((row, index) => {
    unmatched.delete(index);
    if (codeRowContradicts(row, report.binary?.image_base))
      issue(
        ["generic_method_instances", index],
        "Only a code row carries an address and RVA; both are then present.",
      );
    if (
      (row.state === "unknown") !== issued.has(index) ||
      (row.name === null && row.state !== "unknown")
    )
      issue(
        ["generic_method_instances", index, "state"],
        "A row is unknown exactly when an issue names it, and only then may its name be null.",
      );
    if (
      row.name !== null &&
      (row.method === null ||
        row.method < 0 ||
        row.method >= report.methods.length)
    )
      issue(
        ["generic_method_instances", index, "method"],
        "A named generic instance needs a definition inside the retained methods.",
      );
  });
  if (unmatched.size > 0)
    issue(
      ["binary", "generic_methods", "issues"],
      "Every generic method issue names an existing instance row.",
    );
  report.string_literals?.forEach((row, index) => {
    if ((row.value === null) === (row.value_base64 === null))
      issue(
        ["string_literals", index],
        "A literal must retain exactly one UTF-8 or byte-exact base64 representation.",
      );
  });
};

export const il2cppMetadataSchema = il2cppMetadataObjectSchema.superRefine(
  validateMetadataFacts,
);
export const il2cppMetadataParentSchema =
  il2cppMetadataParentObjectSchema.superRefine(validateMetadataFacts);

export type InspectIl2cppMetadataInput = z.infer<
  typeof inspectIl2cppMetadataInputSchema
>;
export type Il2cppMetadataProviderInput = Omit<
  InspectIl2cppMetadataInput,
  "detail"
>;
export type Il2cppMetadataSection = z.infer<typeof il2cppMetadataSectionSchema>;
export type Il2cppMetadata = z.infer<typeof il2cppMetadataSchema>;

export type Il2cppMethodAddress = z.infer<typeof il2cppMethodAddressSchema>;
export type Il2cppGenericMethodInstance = z.infer<
  typeof il2cppGenericMethodInstanceSchema
>;
