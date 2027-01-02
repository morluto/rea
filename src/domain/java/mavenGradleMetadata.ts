import { z } from "zod";
import type { AnalysisParameterLimit } from "../analysisSettings.js";

import { artifactReportSourceSchema } from "../artifactReportSource.js";
import { absoluteLocalPathStringSchema } from "../localPath.js";
import {
  parameterBudgetDefaultsFor,
  parameterBudgetLimit,
} from "../parameterBudget.js";

const uint = z.number().int().min(0).max(0xffffffff);

export const MAX_INSPECT_MAVEN_GRADLE_METADATA_FILE_BYTES = 16 * 1024 * 1024;

export const MAVEN_GRADLE_REPORT_LIMIT_BOUNDS = {
  dependency_rows: { default_value: 65_536, unit: "count" },
  variants: { default_value: 4_096, unit: "count" },
  rejected_versions: { default_value: 65_536, unit: "count" },
  exclusions: { default_value: 65_536, unit: "count" },
  capabilities: { default_value: 65_536, unit: "count" },
  unresolved_records: { default_value: 65_536, unit: "count" },
  xml_nodes: { default_value: 1_048_576, unit: "count" },
  repeated_variant_name_chars: {
    default_value: 4 * 1024 * 1024,
    unit: "count",
  },
} as const;
const MAVEN_GRADLE_REPORT_LIMIT_MAXIMUM = 0x7fffffff;
export type MavenGradleReportLimitField =
  keyof typeof MAVEN_GRADLE_REPORT_LIMIT_BOUNDS;
export type MavenGradleReportLimits = Readonly<
  Record<MavenGradleReportLimitField, number>
>;

const reportLimitField = (field: MavenGradleReportLimitField) =>
  z
    .int()
    .min(1)
    .max(MAVEN_GRADLE_REPORT_LIMIT_MAXIMUM)
    .optional()
    .describe(
      `Default ${String(MAVEN_GRADLE_REPORT_LIMIT_BOUNDS[field].default_value)}`,
    );
export const mavenGradleReportLimitsSchema = z.strictObject({
  dependency_rows: reportLimitField("dependency_rows"),
  variants: reportLimitField("variants"),
  rejected_versions: reportLimitField("rejected_versions"),
  exclusions: reportLimitField("exclusions"),
  capabilities: reportLimitField("capabilities"),
  unresolved_records: reportLimitField("unresolved_records"),
  xml_nodes: reportLimitField("xml_nodes"),
  repeated_variant_name_chars: reportLimitField("repeated_variant_name_chars"),
});

export const mavenGradleReportLimits = parameterBudgetDefaultsFor(
  MAVEN_GRADLE_REPORT_LIMIT_BOUNDS,
);

export const mavenGradleReportLimit = (
  field: MavenGradleReportLimitField,
  effectiveValue: number,
): AnalysisParameterLimit =>
  parameterBudgetLimit(
    `report_limits.${field}`,
    {
      ...MAVEN_GRADLE_REPORT_LIMIT_BOUNDS[field],
      minimum: 1,
      maximum: MAVEN_GRADLE_REPORT_LIMIT_MAXIMUM,
    },
    effectiveValue,
  );

export const MAVEN_GRADLE_FILE_BYTES = {
  minimum: 1,
  maximum: MAX_INSPECT_MAVEN_GRADLE_METADATA_FILE_BYTES,
  default_value: 1024 * 1024,
} as const;

export const mavenGradleFileBytesLimit = (
  effectiveValue: number,
): AnalysisParameterLimit =>
  parameterBudgetLimit(
    "max_file_bytes",
    { ...MAVEN_GRADLE_FILE_BYTES, unit: "bytes" },
    effectiveValue,
  );

const nullableText = z.string().min(1).nullable();

export function* mavenPropertyOccurrences(
  value: string | null,
): Generator<string, void> {
  if (value === null) return;
  let start = value.indexOf("${");
  while (start >= 0) {
    const close = value.indexOf("}", start + 2);
    if (close < 0) break;
    if (close > start + 2) yield value.slice(start, close + 1);
    start = value.indexOf("${", close > start + 2 ? close + 1 : start + 2);
  }
}

export const REQUESTED_VERSION_KINDS = [
  "literal",
  "range",
  "dynamic",
  "property",
  "missing",
] as const;
export type RequestedVersionKind = (typeof REQUESTED_VERSION_KINDS)[number];

const GRADLE_RANGE_WHITESPACE = String.raw` \t\n\x0b\f\r`;
const GRADLE_RANGE_SPACE = `[${GRADLE_RANGE_WHITESPACE}]*`;
const GRADLE_RANGE_BOUND = String.raw`[^${GRADLE_RANGE_WHITESPACE},\[\]()]+`;
const GRADLE_RANGE_OPEN = String.raw`[\[\](]`;
const GRADLE_RANGE_CLOSE = String.raw`[\[\])]`;
const GRADLE_RANGE_SEPARATOR = `${GRADLE_RANGE_SPACE},${GRADLE_RANGE_SPACE}`;
const GRADLE_RANGE = new RegExp(
  `^(?:${[
    `${GRADLE_RANGE_OPEN}${GRADLE_RANGE_SPACE}${GRADLE_RANGE_BOUND}${GRADLE_RANGE_SEPARATOR}${GRADLE_RANGE_BOUND}${GRADLE_RANGE_SPACE}${GRADLE_RANGE_CLOSE}`,
    String.raw`\(${GRADLE_RANGE_SEPARATOR}${GRADLE_RANGE_BOUND}${GRADLE_RANGE_SPACE}${GRADLE_RANGE_CLOSE}`,
    String.raw`${GRADLE_RANGE_OPEN}${GRADLE_RANGE_SPACE}${GRADLE_RANGE_BOUND}${GRADLE_RANGE_SEPARATOR}\)`,
    String.raw`\[${GRADLE_RANGE_SPACE}${GRADLE_RANGE_BOUND}\]`,
  ].join("|")})$`,
  "u",
);

export const requestedVersionKind = (
  value: string | null,
  format: MavenGradleMetadataFormat,
): RequestedVersionKind => {
  if (value === null) return "missing";
  if (!mavenPropertyOccurrences(value).next().done) return "property";
  if (format === "gradle-module") {
    if (GRADLE_RANGE.test(value)) return "range";
    if (value.endsWith("+") || value.startsWith("latest.")) return "dynamic";
  } else {
    if (value === "LATEST" || value === "RELEASE") return "dynamic";
    if (value.startsWith("[") || value.startsWith("(")) return "range";
  }
  return "literal";
};

export const inspectMavenGradleMetadataInputSchema = z.strictObject({
  path: absoluteLocalPathStringSchema.describe(
    "Absolute filesystem path to a Maven pom.xml or Gradle .module metadata file",
  ),
  max_file_bytes: z
    .number()
    .int()
    .min(MAVEN_GRADLE_FILE_BYTES.minimum)
    .max(MAVEN_GRADLE_FILE_BYTES.maximum)
    .default(MAVEN_GRADLE_FILE_BYTES.default_value)
    .describe(
      "Maximum stable artifact bytes to read; exceeding the budget fails without partial success",
    ),
  report_limits: mavenGradleReportLimitsSchema
    .optional()
    .describe(
      "Report expansion allowances for this call (positive counts): dependency_rows (dependency plus constraint rows), variants (Gradle variants), exclusions, capabilities (Gradle variant capabilities plus dependency capability requests), rejected_versions (Gradle rich-version rejection entries), unresolved_records (property-reference and coordinate-gap records), xml_nodes (POM XML nodes), repeated_variant_name_chars (variant-name characters repeated across rows). A refusal reports the field in details.limit.",
    ),
});

const coordinateIdentityFields = {
  group_id: nullableText,
  artifact_id: nullableText,
};
const coordinateFields = { ...coordinateIdentityFields, version: nullableText };

const coordinateSchema = z.strictObject({
  ...coordinateFields,
  packaging: nullableText,
});

const exclusionSchema = z.strictObject(coordinateIdentityFields);

const gradleCapabilitySchema = z.strictObject({
  group: nullableText,
  name: nullableText,
  version: nullableText,
});

const gradleVersionSchema = z.strictObject({
  requires: nullableText,
  prefers: nullableText,
  strictly: nullableText,
  rejects: z.array(z.string().min(1)),
});

const dependencySchema = z.strictObject({
  ...coordinateFields,
  version_kind: z.enum(REQUESTED_VERSION_KINDS),
  gradle_version: gradleVersionSchema.nullable(),
  scope: nullableText,
  type: nullableText,
  optional: z.boolean().nullable(),
  optional_spelling: nullableText,
  classifier: nullableText,
  exclusions: z.array(exclusionSchema),
  variant: nullableText,
  bom_import: z.boolean(),
  platform: z.boolean(),
  requested_category: z.string().min(1).optional(),
  requested_capabilities: z.array(gradleCapabilitySchema).exactOptional(),
});

type DependencyOrigin =
  | "dependencies"
  | "dependencyManagement"
  | "variant-dependencies"
  | "variant-constraints";

const dependencyFrom = <Origin extends DependencyOrigin>(origin: Origin) =>
  dependencySchema.extend({ origin: z.literal(origin) });

const unresolvedSchema = z.strictObject({
  kind: z.enum(["property", "parent-coordinate", "missing-coordinate"]),
  reference: z.string().min(1),
  field: z.enum([
    "group_id",
    "artifact_id",
    "version",
    "packaging",
    "scope",
    "type",
    "classifier",
    "optional",
  ]),
  owner: z.enum([
    "project",
    "parent",
    "dependency",
    "dependency_management",
    "variant",
  ]),
  index: z.number().int().nonnegative().nullable(),
});

const gradleVariantSchema = z.strictObject({
  name: nullableText,
  category: nullableText,
  usage: nullableText,
  capabilities: z.array(gradleCapabilitySchema).exactOptional(),
  available_at: z
    .strictObject({
      ...coordinateFields,
      url: nullableText,
      url_credentials_redacted: z.boolean(),
    })
    .nullable(),
  dependency_count: uint,
  constraint_count: uint,
});

const metadataFacts = z.strictObject({
  artifact: artifactReportSourceSchema(uint),
  coordinates: coordinateSchema,
  properties: z.array(
    z.strictObject({
      name: z.string().min(1),
      value: nullableText,
      value_credentials_redacted: z.boolean(),
    }),
  ),
  unresolved: z.array(unresolvedSchema),
  coverage: z.strictObject({
    status: z.literal("complete"),
    examined_bytes: uint,
  }),
  limitations: z.array(z.string().min(1)).min(1),
});

export const mavenGradleMetadataSchema = z.discriminatedUnion("format", [
  metadataFacts.extend({
    format: z.literal("maven-pom"),
    parent: coordinateSchema
      .extend({
        relative_path: nullableText,
        relative_path_declared: z.boolean(),
      })
      .nullable(),
    dependencies: z.array(dependencyFrom("dependencies")),
    dependency_management: z.array(dependencyFrom("dependencyManagement")),
    gradle: z.null(),
  }),
  metadataFacts.extend({
    format: z.literal("gradle-module"),
    parent: z.null(),
    dependencies: z.array(dependencyFrom("variant-dependencies")),
    dependency_management: z.array(dependencyFrom("variant-constraints")),
    gradle: z.strictObject({
      format_version: z.string().min(1),
      component_metadata: z
        .strictObject({
          url: z.string().nullable(),
          url_credentials_redacted: z.boolean(),
        })
        .nullable()
        .exactOptional(),
      created_by_gradle: nullableText,
      variants: z.array(gradleVariantSchema),
    }),
  }),
]);

export type MavenGradleMetadata = z.infer<typeof mavenGradleMetadataSchema>;
export type MavenGradleMetadataFormat = MavenGradleMetadata["format"];
export type InspectMavenGradleMetadataInput = z.infer<
  typeof inspectMavenGradleMetadataInputSchema
>;
export type MavenGradleDependency<
  Origin extends DependencyOrigin = DependencyOrigin,
> = z.infer<typeof dependencySchema> & { origin: Origin };
export type MavenGradleUnresolved = MavenGradleMetadata["unresolved"][number];
