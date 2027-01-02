import { digestSchema } from "../digests.js";
import { z } from "zod";
import { absoluteLocalPathStringSchema } from "../localPath.js";
import {
  parameterBudgetDefaultsFor,
  parameterBudgetLimitFor,
  parameterBudgetSchema,
  type ParameterBudget,
} from "../parameterBudget.js";
import {
  apkSignerSchema,
  apkSignerV3Schema,
  apkSignatureResultSchema,
} from "./apkSignatureReport.js";
import {
  APK_SCHEME_MAX_ELEMENTS,
  APK_SCHEME_MAX_LINEAGE_NODES,
  APK_SCHEME_MAX_SIGNERS,
} from "./apkSignatureSchemes.js";
import { APK_SIGNING_BLOCK_MAX_PAIRS } from "./apkSigningBlock.js";
import { MAX_V1_SIGNATURE_ENTRIES, MAX_V1_SIGNERS } from "./apkV1Signature.js";

export const APK_SIGNATURE_BUDGETS = {
  max_file_bytes: {
    minimum: 1,
    maximum: 4 * 1024 * 1024 * 1024,
    default_value: 512 * 1024 * 1024,
    unit: "bytes",
  },
  max_output_bytes: {
    minimum: 1,
    maximum: 128 * 1024 * 1024,
    default_value: 8 * 1024 * 1024,
    unit: "bytes",
  },
  max_signing_block_pairs: {
    minimum: 1,
    maximum: 65_536,
    default_value: APK_SIGNING_BLOCK_MAX_PAIRS,
    unit: "count",
  },
  max_v1_signature_entries: {
    minimum: 1,
    maximum: 65_536,
    default_value: MAX_V1_SIGNATURE_ENTRIES,
    unit: "count",
  },
  max_v1_signers: {
    minimum: 1,
    maximum: 512,
    default_value: MAX_V1_SIGNERS,
    unit: "count",
  },
  max_signers: {
    minimum: 1,
    maximum: 512,
    default_value: APK_SCHEME_MAX_SIGNERS,
    unit: "count",
  },
  max_lineage_nodes: {
    minimum: 1,
    maximum: 512,
    default_value: APK_SCHEME_MAX_LINEAGE_NODES,
    unit: "count",
  },
  max_scheme_elements: {
    minimum: 1,
    maximum: 65_536,
    default_value: APK_SCHEME_MAX_ELEMENTS,
    unit: "count",
  },
} as const satisfies Record<string, ParameterBudget>;

export type ApkSignatureBudget = keyof typeof APK_SIGNATURE_BUDGETS;

export type ApkSignatureBudgetValues = Readonly<
  Record<ApkSignatureBudget, number>
>;

export const apkSignatureBudgetLimit =
  parameterBudgetLimitFor<ApkSignatureBudget>(APK_SIGNATURE_BUDGETS);

export const resolveApkSignatureBudgets =
  parameterBudgetDefaultsFor<ApkSignatureBudget>(APK_SIGNATURE_BUDGETS);

export const apkSignatureSchemeSchema = z.enum([
  "v1",
  "v2",
  "v3",
  "v3.1",
  "v3.2",
]);
const position = z.int().nonnegative();
const identity = {
  id: z.string().min(1),
  scheme: apkSignatureSchemeSchema,
  index: position,
};
const childIdentity = {
  ...identity,
  signer_id: z.string().min(1),
  signer_index: position,
};
export const apkSignerRowSchema = z.strictObject({
  ...identity,
  certificate: apkSignerSchema.shape.certificate,
  certificate_sha256: digestSchema.nullable(),
  signatures: apkSignerSchema.shape.signatures,
  public_key_bytes: position.nullable(),
  uninterpreted_signed_data_bytes: position.nullable(),
  uninterpreted_signer_bytes: position.nullable(),
  min_sdk: apkSignerSchema.shape.min_sdk,
  max_sdk: apkSignerSchema.shape.max_sdk,
  hybrid_requirement: apkSignerV3Schema.shape.hybrid_requirement,
  signature_file: z.string().nullable(),
  block_file: z.string().nullable(),
  signer_infos:
    apkSignatureResultSchema.shape.schemes.shape.v1.shape.signers.element.shape
      .signer_infos,
  decode_error: z.string().nullable(),
});
export const apkDigestRowSchema =
  apkSignerSchema.shape.digests.element.extend(childIdentity);
export const apkLineageRowSchema =
  apkSignerV3Schema.shape.rotation.shape.lineage.element.extend({
    ...childIdentity,
    previous_id: z.string().nullable(),
    certificate_sha256: digestSchema.nullable(),
  });
const filters = {
  ids: z.array(z.string()).optional(),
  schemes: z.array(apkSignatureSchemeSchema).optional(),
  signer_ids: z.array(z.string()).optional(),
  offset: position.default(0),
  limit: z.int().positive().default(32),
};
const signers = z.strictObject({
  ...filters,
  collection: z.literal("signers"),
  fields: z.array(apkSignerRowSchema.keyof()).optional(),
});
const digests = z.strictObject({
  ...filters,
  collection: z.literal("digests"),
  fields: z.array(apkDigestRowSchema.keyof()).optional(),
});
const lineage = z.strictObject({
  ...filters,
  collection: z.literal("lineage"),
  fields: z.array(apkLineageRowSchema.keyof()).optional(),
});
export const apkSignatureSelectionSchema = z.discriminatedUnion("collection", [
  signers,
  digests,
  lineage,
]);
export const apkSignatureViewRequestSchema = z.discriminatedUnion(
  "collection",
  [
    signers.extend({ kind: z.literal("apk-signature") }),
    digests.extend({ kind: z.literal("apk-signature") }),
    lineage.extend({ kind: z.literal("apk-signature") }),
  ],
);
export const apkSignatureViewItemsSchema = z.union([
  z.array(
    apkSignerRowSchema.partial().required({
      id: true,
      scheme: true,
      index: true,
      certificate_sha256: true,
    }),
  ),
  z.array(
    apkDigestRowSchema.partial().required({
      id: true,
      scheme: true,
      index: true,
      signer_id: true,
      signer_index: true,
    }),
  ),
  z.array(
    apkLineageRowSchema.partial().required({
      id: true,
      scheme: true,
      index: true,
      signer_id: true,
      signer_index: true,
      certificate_sha256: true,
    }),
  ),
]);
export const inspectApkSignatureInputSchema = z
  .strictObject({
    path: absoluteLocalPathStringSchema.describe(
      "Selected local APK/ZIP/AAB; static inspection only",
    ),
    max_file_bytes: parameterBudgetSchema(
      APK_SIGNATURE_BUDGETS.max_file_bytes,
    ).describe(
      "Maximum regular-file bytes admitted for reading (default 512 MiB, up to 4 GiB)",
    ),
    max_output_bytes: parameterBudgetSchema(
      APK_SIGNATURE_BUDGETS.max_output_bytes,
    ).describe(
      "Maximum projected or serialized signing report bytes including limitations (default 8 MiB, up to 128 MiB)",
    ),
    max_signing_block_pairs: parameterBudgetSchema(
      APK_SIGNATURE_BUDGETS.max_signing_block_pairs,
    ).describe(
      "Maximum ID/value pairs decoded from the APK Signing Block (default 4096, up to 65536)",
    ),
    max_v1_signature_entries: parameterBudgetSchema(
      APK_SIGNATURE_BUDGETS.max_v1_signature_entries,
    ).describe(
      "Maximum META-INF v1 signing entries retained from the central directory (default 4096, up to 65536)",
    ),
    max_v1_signers: parameterBudgetSchema(
      APK_SIGNATURE_BUDGETS.max_v1_signers,
    ).describe(
      "Maximum paired v1 signature blocks accepted (default 32, up to 512)",
    ),
    max_signers: parameterBudgetSchema(
      APK_SIGNATURE_BUDGETS.max_signers,
    ).describe(
      "Maximum signers decoded per v2/v3/v3.1/v3.2 scheme (default 32, up to 512)",
    ),
    max_lineage_nodes: parameterBudgetSchema(
      APK_SIGNATURE_BUDGETS.max_lineage_nodes,
    ).describe(
      "Maximum rotation-lineage nodes decoded per v3/v3.1/v3.2 signer (default 32, up to 512)",
    ),
    max_scheme_elements: parameterBudgetSchema(
      APK_SIGNATURE_BUDGETS.max_scheme_elements,
    ).describe(
      "Maximum digests, certificates, attributes, or signatures decoded per v2/v3/v3.1/v3.2 signer (default 4096, up to 65536)",
    ),
    detail: z.enum(["summary", "complete"]).default("summary"),
    view: apkSignatureSelectionSchema.optional(),
  })
  .superRefine((input, context) => {
    if (input.detail === "complete" && input.view !== undefined)
      context.addIssue({
        code: "custom",
        path: ["view"],
        message:
          "view requires summary delivery; omit it for complete Evidence",
      });
  });
