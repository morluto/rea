import { z } from "zod";

import { digestSchema } from "../digests.js";
import { absoluteLocalPathStringSchema } from "../localPath.js";
import {
  parameterBudgetLimitFor,
  parameterBudgetSchema,
  type ParameterBudget,
} from "../parameterBudget.js";

const uint = z.number().int().min(0).max(0xffffffff);
const offset = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);

export const MAX_INSPECT_V8_CODE_CACHE_FILE_BYTES = 67108864;
export const V8_CODE_CACHE_HEADER_BYTES = 32;
export const V8_CODE_CACHE_NARROW_HEADER_BYTES = 28;
export const V8_CODE_CACHE_LEGACY_HEADER_BYTES = 24;
export const V8_CODE_CACHE_SOURCE_HASH_HEADER_BYTES = 56;
export const V8_CODE_CACHE_NARROW_TRUSTED_HEADER_BYTES = 60;
export const V8_CODE_CACHE_TRUSTED_HEADER_BYTES = 64;
export const V8_CODE_CACHE_HEADER_SIZES: readonly number[] = [
  V8_CODE_CACHE_LEGACY_HEADER_BYTES,
  V8_CODE_CACHE_NARROW_HEADER_BYTES,
  V8_CODE_CACHE_HEADER_BYTES,
  V8_CODE_CACHE_SOURCE_HASH_HEADER_BYTES,
  V8_CODE_CACHE_NARROW_TRUSTED_HEADER_BYTES,
  V8_CODE_CACHE_TRUSTED_HEADER_BYTES,
];
export const V8_CODE_CACHE_MIN_HEADER_BYTES = Math.min(
  ...V8_CODE_CACHE_HEADER_SIZES,
);
export const V8_CODE_CACHE_MAX_HEADER_BYTES = Math.max(
  ...V8_CODE_CACHE_HEADER_SIZES,
);
export const V8_CODE_CACHE_MAGIC_HIGH = 0xc0de;
export const MAX_INSPECT_V8_CODE_CACHE_STRINGS = 65536;
export const MIN_INSPECT_V8_CODE_CACHE_STRING_BYTES = 4;

export const MAX_INSPECT_V8_CODE_CACHE_MIN_STRING_BYTES = 256;
export const MAX_INSPECT_V8_CODE_CACHE_STRING_BYTES = 4096;
export const V8_CODE_CACHE_COMPILE_FUNCTION_BIT = 0x20000000;

export const V8_CODE_CACHE_MODULE_BIT = 0x40000000;
export const V8_CODE_CACHE_LEGACY_MODULE_BIT = 0x80000000;
export const V8_CODE_CACHE_SOURCE_LENGTH_MASK = 0x1fffffff;

export const V8_CODE_CACHE_BUDGETS = {
  max_file_bytes: {
    minimum: 36,
    maximum: MAX_INSPECT_V8_CODE_CACHE_FILE_BYTES,
    default_value: 32 * 1024 * 1024,
    unit: "bytes",
  },
  max_strings: {
    minimum: 1,
    maximum: MAX_INSPECT_V8_CODE_CACHE_STRINGS,
    default_value: 4096,
    unit: "count",
  },
} as const satisfies Record<string, ParameterBudget>;

export const v8CodeCacheBudgetLimit = parameterBudgetLimitFor(
  V8_CODE_CACHE_BUDGETS,
);

export const inspectV8CodeCacheInputSchema = z.strictObject({
  path: absoluteLocalPathStringSchema.describe(
    "Absolute filesystem path to the selected V8 code cache (.jsc) file",
  ),
  max_file_bytes: parameterBudgetSchema(
    V8_CODE_CACHE_BUDGETS.max_file_bytes,
  ).describe(
    "Maximum stable artifact bytes to read; exceeding the budget fails without partial success",
  ),
  max_strings: parameterBudgetSchema(
    V8_CODE_CACHE_BUDGETS.max_strings,
  ).describe(
    "Maximum embedded byte-pattern observations to report; exceeding the budget fails without partial success",
  ),
  min_string_bytes: z
    .number()
    .int()
    .min(MIN_INSPECT_V8_CODE_CACHE_STRING_BYTES)
    .max(MAX_INSPECT_V8_CODE_CACHE_MIN_STRING_BYTES)
    .default(MIN_INSPECT_V8_CODE_CACHE_STRING_BYTES)
    .describe("Shortest printable run reported as one observation"),
});

export type InspectV8CodeCacheInput = z.infer<
  typeof inspectV8CodeCacheInputSchema
>;

export const V8_CODE_CACHE_FIELD_STATUSES = [
  "confirmed",
  "inferred",
  "unconfirmed",
] as const;

const headerFieldSchema = z.strictObject({
  offset: uint,
  value: uint,
  role: z.string().min(1),
  status: z.enum(V8_CODE_CACHE_FIELD_STATUSES),
});

const headerSchema = z.strictObject({
  magic: uint,
  magic_build_stable: uint,
  fields: z
    .array(headerFieldSchema)
    .min(V8_CODE_CACHE_MIN_HEADER_BYTES / 4)
    .max(V8_CODE_CACHE_MAX_HEADER_BYTES / 4),
  header_bytes: uint,
  source_length: uint.nullable(),
  producer: z.enum(["script", "compile_function", "module", "unknown"]),
});

const embeddedStringSchema = z.strictObject({
  offset,
  bytes: uint,
  retained_bytes: uint,
  truncated: z.boolean(),
  text: z.string(),
});

export const v8CodeCacheSchema = z
  .strictObject({
    artifact: z.strictObject({
      path: absoluteLocalPathStringSchema,
      sha256: digestSchema,
      bytes: offset,
    }),
    header: headerSchema,
    payload: z.strictObject({
      offset,
      bytes: offset,
      sha256: digestSchema,
      trailing_bytes: offset,
    }),
    embedded_strings: z.array(embeddedStringSchema),
    coverage: z.strictObject({
      status: z.literal("complete"),
      scanned_bytes: offset,
      strings: uint,
    }),
    limitations: z.array(z.string().min(1)).min(1),
  })
  .superRefine((report, context) => {
    if (!V8_CODE_CACHE_HEADER_SIZES.includes(report.header.header_bytes))
      context.addIssue({
        code: "custom",
        path: ["header", "header_bytes"],
        message:
          "This reader only accepts the container header sizes it admits.",
      });
    if (
      report.header.fields.length * 4 !== report.header.header_bytes ||
      report.header.fields.some(({ offset }, index) => offset !== index * 4)
    )
      context.addIssue({
        code: "custom",
        path: ["header", "fields"],
        message:
          "The reported words must cover the declared header in byte order.",
      });
    if (report.header.magic_build_stable !== V8_CODE_CACHE_MAGIC_HIGH)
      context.addIssue({
        code: "custom",
        path: ["header", "magic_build_stable"],
        message:
          "The admitted magic must carry the stable V8 code cache high half.",
      });
    if (report.payload.offset !== report.header.header_bytes)
      context.addIssue({
        code: "custom",
        path: ["payload", "offset"],
        message: "The payload must start at the end of the declared header.",
      });
    if (report.payload.offset + report.payload.bytes !== report.artifact.bytes)
      context.addIssue({
        code: "custom",
        path: ["payload", "bytes"],
        message:
          "The declared payload length must reach the end of the selected file.",
      });
    if (report.coverage.strings !== report.embedded_strings.length)
      context.addIssue({
        code: "custom",
        path: ["coverage", "strings"],
        message:
          "Observation coverage disagrees with the listed embedded strings.",
      });
    if (report.coverage.scanned_bytes !== report.payload.bytes)
      context.addIssue({
        code: "custom",
        path: ["coverage", "scanned_bytes"],
        message: "Complete coverage must examine every declared payload byte.",
      });
    report.embedded_strings.forEach((observation, index) => {
      if (observation.retained_bytes > observation.bytes)
        context.addIssue({
          code: "custom",
          path: ["embedded_strings", index, "retained_bytes"],
          message: "A retained prefix cannot exceed the observed run length.",
        });
      if (
        observation.truncated !==
        observation.retained_bytes < observation.bytes
      )
        context.addIssue({
          code: "custom",
          path: ["embedded_strings", index, "truncated"],
          message: "Truncation must agree with the retained byte count.",
        });
      if (
        observation.offset < report.payload.offset ||
        observation.offset + observation.bytes > report.artifact.bytes
      )
        context.addIssue({
          code: "custom",
          path: ["embedded_strings", index, "offset"],
          message: "An observation must lie inside the declared payload.",
        });
    });
  });

export type V8CodeCache = z.infer<typeof v8CodeCacheSchema>;
