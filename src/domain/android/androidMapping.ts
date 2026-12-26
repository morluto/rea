import { z } from "zod";
import { artifactReportSourceSchema } from "../artifactReportSource.js";
import { jsonStringByteLength } from "../jsonStringByteLength.js";
import {
  parameterBudgetLimitFor,
  type ParameterBudget,
} from "../parameterBudget.js";
import { dexDescriptorSchema, dexTypeSchema } from "./dexTypes.js";
import {
  PROGUARD_MAPPING_LIMITS,
  proguardResolutionBytes,
  type ProguardMapping,
  resolveProguardClass,
  resolveProguardField,
  resolveProguardMethod,
} from "./proguardMapping.js";

const ANDROID_MAPPING_BUDGETS = {
  "mapping_limits.file_bytes": {
    minimum: 1,
    maximum: 256 * 1024 * 1024,
    default_value: 64 * 1024 * 1024,
    unit: "bytes",
  },
  "mapping_limits.index_bytes": {
    minimum: 1,
    maximum: 1024 * 1024 * 1024,
    default_value: PROGUARD_MAPPING_LIMITS.indexBytes,
    unit: "bytes",
  },
  "mapping_limits.projection_bytes": {
    minimum: 1,
    maximum: 64 * 1024 * 1024,
    default_value: PROGUARD_MAPPING_LIMITS.projectionBytes,
    unit: "bytes",
  },
} as const satisfies Record<string, ParameterBudget>;

const mappingLimitSchema = ({ minimum, maximum }: ParameterBudget) =>
  z.int().min(minimum).max(maximum).exactOptional();

export const androidMappingLimitsSchema = z
  .strictObject({
    file_bytes: mappingLimitSchema(
      ANDROID_MAPPING_BUDGETS["mapping_limits.file_bytes"],
    ),
    index_bytes: mappingLimitSchema(
      ANDROID_MAPPING_BUDGETS["mapping_limits.index_bytes"],
    ),
    projection_bytes: mappingLimitSchema(
      ANDROID_MAPPING_BUDGETS["mapping_limits.projection_bytes"],
    ),
  })
  .describe(
    "Mapping admission for this call; requires mapping_path. file_bytes bounds the mapping file (default 64 MiB, maximum 256 MiB), index_bytes its retained record index (default 128 MiB, maximum 1 GiB), and projection_bytes both one class's mapped records and the mapped names in this report (default 8 MiB, maximum 64 MiB).",
  );

export type AndroidMappingLimits = Readonly<
  Required<z.output<typeof androidMappingLimitsSchema>>
>;

export const resolveAndroidMappingLimits = (
  selected?: z.output<typeof androidMappingLimitsSchema>,
): AndroidMappingLimits => ({
  file_bytes:
    ANDROID_MAPPING_BUDGETS["mapping_limits.file_bytes"].default_value,
  index_bytes:
    ANDROID_MAPPING_BUDGETS["mapping_limits.index_bytes"].default_value,
  projection_bytes:
    ANDROID_MAPPING_BUDGETS["mapping_limits.projection_bytes"].default_value,
  ...selected,
});

export const androidMappingLimit = parameterBudgetLimitFor(
  ANDROID_MAPPING_BUDGETS,
);

const ANDROID_MAPPING_LIMITATIONS = [
  "Mapped names come from the caller-selected mapping file, not from the APK.",
  "REA does not verify that the mapping belongs to this APK build; pg_map_id is reported, not checked.",
  "Mapping lookups use raw DEX names and types from the bridge, not JADX display aliases.",
  "unmapped means no valid mapping record matched the observed raw identity; it does not establish that the symbol was not obfuscated.",
  "No original source files or line numbers are recovered from the mapping.",
] as const;

const ANDROID_MAPPING_MALFORMED_LIMITATION =
  "The mapping contains malformed records; an unmapped symbol might be described by one of them.";

const mappedClass = z.strictObject({ name: z.string() });
const mappedField = z.strictObject({
  class: z.string(),
  name: z.string(),
  type: z.string(),
});
const mappedMethod = z.strictObject({
  class: z.string(),
  name: z.string(),
  return_type: z.string(),
  parameter_types: z.array(z.string()),
});

const resolution = <
  Mapped extends z.ZodType,
  const Verifier extends readonly [string, ...string[]],
>(
  mapped: Mapped,
  verifiedBy: Verifier,
) =>
  z.discriminatedUnion("status", [
    z.strictObject({
      status: z.literal("mapped"),
      mapped,
      verified_by: z.enum(verifiedBy),
    }),
    z.strictObject({
      status: z.literal("ambiguous"),
      reason: z.enum([
        "multiple-records",
        "descriptor-mismatch",
        "type-mismatch",
        "ambiguous-class",
        "residual-signature-conflict",
      ]),
      candidate_count: z.int().positive(),
      candidates: z.array(mapped),
    }),
    z.strictObject({ status: z.literal("unmapped") }),
    z.strictObject({
      status: z.literal("unknown"),
      reason: z.literal("projection-budget"),
    }),
  ]);

const classSymbol = {
  kind: z.literal("class"),
  name: z.string(),
  raw_name: z.string(),
};
const fieldSymbol = {
  kind: z.literal("field"),
  class_raw_name: z.string(),
  name: z.string(),
  raw_name: z.string(),
  dex_type: dexTypeSchema,
};
const methodSymbol = {
  kind: z.literal("method"),
  class_raw_name: z.string(),
  name: z.string(),
  overload_index: z.int().nonnegative(),
  raw_name: z.string(),
  dex_descriptor: dexDescriptorSchema,
};
const count = z.int().nonnegative();

export const androidMappingReportSchema = z.strictObject({
  association: z.literal("caller-selected"),
  file: artifactReportSourceSchema(count),
  reported: z.strictObject({
    compiler: z.string().nullable(),
    compiler_version: z.string().nullable(),
    min_api: z.string().nullable(),
    map_version: z.string().nullable(),
    pg_map_id: z.string().nullable(),
    pg_map_hash: z.string().nullable(),
  }),
  records: z.strictObject({
    classes: count,
    fields: count,
    methods: count,
    malformed: count,
  }),
  malformed: z.array(
    z.strictObject({
      line: z.int().positive(),
      reason: z.enum([
        "class-line",
        "member-line",
        "member-without-class",
        "metadata",
      ]),
    }),
  ),
  symbols: z.array(
    z.discriminatedUnion("kind", [
      z.strictObject({
        ...classSymbol,
        resolution: resolution(mappedClass, ["class"]),
      }),
      z.strictObject({
        ...fieldSymbol,
        resolution: resolution(mappedField, ["type"]),
      }),
      z.strictObject({
        ...methodSymbol,
        resolution: resolution(mappedMethod, ["descriptor"]),
      }),
    ]),
  ),
  coverage: z.strictObject({
    symbols: count,
    mapped: count,
    ambiguous: count,
    unmapped: count,
    unknown: count.exactOptional(),
  }),
});

export type AndroidMappingQuery =
  | z.infer<z.ZodObject<typeof classSymbol>>
  | z.infer<z.ZodObject<typeof fieldSymbol>>
  | z.infer<z.ZodObject<typeof methodSymbol>>;

export interface AndroidMappingSource {
  readonly file: {
    readonly path: string;
    readonly sha256: string;
    readonly bytes: number;
  };
  readonly mapping: ProguardMapping;
  readonly limits: AndroidMappingLimits;
}

const resolve = (mapping: ProguardMapping, query: AndroidMappingQuery) => {
  switch (query.kind) {
    case "class":
      return resolveProguardClass(mapping, query.raw_name);
    case "field":
      return resolveProguardField(mapping, {
        className: query.class_raw_name,
        name: query.raw_name,
        type: query.dex_type,
      });
    case "method":
      return resolveProguardMethod(mapping, {
        className: query.class_raw_name,
        name: query.raw_name,
        descriptor: query.dex_descriptor,
      });
  }
};

export const projectAndroidMapping = (
  source: AndroidMappingSource,
  queries: readonly AndroidMappingQuery[],
): z.infer<typeof androidMappingReportSchema> => {
  const coverage = {
    symbols: queries.length,
    mapped: 0,
    ambiguous: 0,
    unmapped: 0,
  };
  let unknown = 0;
  let bytes = 256 + jsonStringByteLength(source.file.path);
  for (const value of Object.values(source.mapping.reported))
    bytes += value === null ? 4 : jsonStringByteLength(value);
  const symbols = queries.map((query) => {
    const resolution = resolve(source.mapping, query);
    const size = proguardResolutionBytes(resolution);
    if (
      resolution.status !== "unmapped" &&
      bytes + size > source.limits.projection_bytes
    ) {
      unknown++;
      return {
        ...query,
        resolution: { status: "unknown", reason: "projection-budget" } as const,
      };
    }
    bytes += size;
    coverage[resolution.status] += 1;
    return { ...query, resolution };
  });
  return androidMappingReportSchema.parse({
    association: "caller-selected",
    file: source.file,
    reported: source.mapping.reported,
    records: source.mapping.records,
    malformed: source.mapping.malformed,
    symbols,
    coverage: { ...coverage, ...(unknown === 0 ? {} : { unknown }) },
  });
};

export const androidMappingLimitations = (
  source: AndroidMappingSource | undefined,
): readonly string[] => {
  if (source === undefined) return [];
  return source.mapping.records.malformed === 0
    ? ANDROID_MAPPING_LIMITATIONS
    : [...ANDROID_MAPPING_LIMITATIONS, ANDROID_MAPPING_MALFORMED_LIMITATION];
};
