import { z } from "zod";
import { knownCoverageStatusSchema } from "../coverage.js";
import { isUtf8 } from "node:buffer";

import { absoluteLocalPathStringSchema } from "../localPath.js";
import { canonicalBase64Schema } from "../stringPatterns.js";
import { peHeaderAnomaliesSchema } from "./peHeaderAnomalies.js";
import { peImageBaseSchema } from "./peAddressSpace.js";
import {
  parameterBudgetLimitFor,
  parameterBudgetSchema,
  type ParameterBudget,
} from "../parameterBudget.js";
import { maxStructureBytesSchema } from "./nativeStructureBudget.js";

export const decodeElfExportName = (bytes: Buffer) => {
  const utf8 = isUtf8(bytes);
  return {
    name: bytes.toString(utf8 ? "utf8" : "latin1"),
    name_bytes_base64: bytes.some((byte) => byte >= 0x80)
      ? bytes.toString("base64")
      : null,
    name_utf8_decodable: utf8,
  };
};

const uint = z.number().int().min(0).max(0xffffffff);
const address = z.string().regex(/^0x[0-9a-f]+$/u);
const MAX_PE_EXPORT_ORDINAL = 0xffffffff + 0xfffffffe;

export const MAX_INSPECT_NATIVE_EXPORTS_FILE_BYTES = 536870912;
export const DEFAULT_NATIVE_EXPORTS_READ_BYTES = 268435456;
export const DEFAULT_NATIVE_EXPORT_ROWS = 262144;
export const DEFAULT_NATIVE_EXPORT_TEXT_BYTES = 16 * 1024 * 1024;

export const NATIVE_EXPORT_BUDGETS = {
  max_entries: {
    minimum: 1,
    maximum: 4_194_304,
    default_value: DEFAULT_NATIVE_EXPORT_ROWS,
    unit: "count",
  },
  max_text_bytes: {
    minimum: 1,
    maximum: 256 * 1024 * 1024,
    default_value: DEFAULT_NATIVE_EXPORT_TEXT_BYTES,
    unit: "bytes",
  },
} as const satisfies Record<string, ParameterBudget>;
export type NativeExportBudget = keyof typeof NATIVE_EXPORT_BUDGETS;

export const nativeExportBudgetLimit =
  parameterBudgetLimitFor<NativeExportBudget>(NATIVE_EXPORT_BUDGETS);

export const inspectNativeExportsInputSchema = z.strictObject({
  path: absoluteLocalPathStringSchema.describe(
    "Absolute filesystem path to a PE or ELF image",
  ),
  max_structure_bytes: maxStructureBytesSchema,
  max_entries: parameterBudgetSchema(
    NATIVE_EXPORT_BUDGETS.max_entries,
  ).describe(
    "Maximum export rows, and declared dynamic symbols, to decode (default 262144); exceeding it fails without partial success",
  ),
  max_text_bytes: parameterBudgetSchema(
    NATIVE_EXPORT_BUDGETS.max_text_bytes,
  ).describe(
    "Maximum export name and version text retained across rows (default 16 MiB)",
  ),
  max_file_bytes: z
    .number()
    .int()
    .min(64)
    .max(MAX_INSPECT_NATIVE_EXPORTS_FILE_BYTES)
    .default(DEFAULT_NATIVE_EXPORTS_READ_BYTES)
    .describe(
      "Maximum bytes this reader reads from the artifact: headers, tables and the ranges they reference (default 256 MiB). The file may be larger; its one hashing pass is not counted",
    ),
});
export type InspectNativeExportsInput = z.infer<
  typeof inspectNativeExportsInputSchema
>;

const peExportSchema = z.strictObject({
  name: z.string().min(1).nullable(),
  ordinal: z.number().int().min(0).max(MAX_PE_EXPORT_ORDINAL),
  rva: z
    .number()
    .int()
    .min(1)
    .max(0xffffffff)
    .optional()
    .describe(
      "Export-address-table RVA as stored; address is the image base plus this RVA, and a forwarder's RVA locates its forwarder string. The parser always records it; Evidence saved before this field existed omits it.",
    ),
  address: address.nullable(),
  forwarder: z.string().min(1).nullable(),
});

const elfExportSchema = z.strictObject({
  name: z.string().min(1),
  name_bytes_base64: canonicalBase64Schema.nullable(),
  name_utf8_decodable: z.boolean(),
  value: address,
  size: z.string().regex(/^[0-9]+$/u),
  type: z.enum(["function", "ifunc", "object", "tls", "other"]),
  binding: z.enum(["global", "weak", "unique"]),
  visibility: z.enum(["default", "protected"]),
  version: z.union([
    z.null(),
    z.literal("unknown"),
    z.strictObject({
      index: z.number().int().min(2).max(0x7fff),
      name: z.string().min(1).nullable(),
      name_bytes_base64: canonicalBase64Schema.nullable(),
      name_utf8_decodable: z.boolean().nullable(),
      hidden: z.boolean(),
    }),
  ]),
});

const nativeExportIssueSchema = z.strictObject({
  code: z.enum([
    "malformed_entry",
    "name_unreadable",
    "version_unresolved",
    "table_unavailable",
  ]),
  location: z.string().min(1).nullable(),
  message: z.string().min(1),
});

const artifactSchema = z.strictObject({
  path: z.string().min(1),
  sha256: z.string().regex(/^[a-f0-9]{64}$/u),
  bytes: uint,
});

const coverageSchema = z.strictObject({
  status: z.enum([...knownCoverageStatusSchema.options, "unsupported"]),
  reason: z.string().min(1).nullable(),
  examined_entries: uint,
  exports: uint,
});

export const peNativeExportsSchema = z.strictObject({
  artifact: artifactSchema,
  format: z.literal("pe"),
  architecture: z.string().min(1),
  bits: z.union([z.literal(32), z.literal(64)]),
  image_base: peImageBaseSchema,
  export_directory: z
    .strictObject({
      rva: uint,
      size: uint,
      dll_name: z.string().nullable(),
      ordinal_base: uint,
      timestamp: uint,
    })
    .nullable(),
  exports: z
    .array(peExportSchema)
    .max(NATIVE_EXPORT_BUDGETS.max_entries.maximum),
  coverage: coverageSchema,
  issues: z.array(nativeExportIssueSchema),
  header_anomalies: peHeaderAnomaliesSchema.optional(),
  limitations: z.array(z.string().min(1)),
});

export const elfNativeExportsSchema = z.strictObject({
  artifact: artifactSchema,
  format: z.literal("elf"),
  architecture: z.string().min(1),
  bits: z.union([z.literal(32), z.literal(64)]),
  byte_order: z.enum(["little", "big"]),
  exports: z
    .array(elfExportSchema)
    .max(NATIVE_EXPORT_BUDGETS.max_entries.maximum),
  coverage: coverageSchema,
  issues: z.array(nativeExportIssueSchema),
  limitations: z.array(z.string().min(1)),
});

export const nativeExportsSchema = z
  .discriminatedUnion("format", [peNativeExportsSchema, elfNativeExportsSchema])
  .superRefine((value, context) => {
    if (value.coverage.exports !== value.exports.length)
      context.addIssue({
        code: "custom",
        path: ["coverage", "exports"],
        message:
          "Export coverage count must equal the retained export row count.",
      });
    if (value.format !== "elf") return;
    const checkName = (
      row: {
        name: string | null;
        name_bytes_base64: string | null;
        name_utf8_decodable: boolean | null;
      },
      path: (string | number)[],
    ) => {
      const expected =
        row.name === null
          ? { name: null, name_bytes_base64: null, name_utf8_decodable: null }
          : row.name_bytes_base64 === null
            ? /^[\x00-\x7f]*$/u.test(row.name)
              ? {
                  name: row.name,
                  name_bytes_base64: null,
                  name_utf8_decodable: true,
                }
              : undefined
            : decodeElfExportName(Buffer.from(row.name_bytes_base64, "base64"));
      if (
        expected === undefined ||
        expected.name !== row.name ||
        expected.name_bytes_base64 !== row.name_bytes_base64 ||
        expected.name_utf8_decodable !== row.name_utf8_decodable
      )
        context.addIssue({
          code: "custom",
          path,
          message:
            "ELF name text and encoding must agree with retained source bytes",
        });
    };
    value.exports.forEach((row, index) => {
      checkName(row, ["exports", index]);
      if (row.version !== null && typeof row.version === "object")
        checkName(row.version, ["exports", index, "version"]);
    });
  });
export type NativeExports = z.infer<typeof nativeExportsSchema>;
export type PeExport = z.infer<typeof peExportSchema>;
export type ElfExport = z.infer<typeof elfExportSchema>;
export type NativeExportIssue = z.infer<typeof nativeExportIssueSchema>;
