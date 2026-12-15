import {
  parameterBudgetSchema,
  parameterBudgetLimit,
} from "../parameterBudget.js";
import { z } from "zod";
import { peHeaderAnomaliesSchema } from "./peHeaderAnomalies.js";
import { peImageBaseSchema } from "./peAddressSpace.js";
import { knownCoverageStatusSchema } from "../coverage.js";

import { artifactReportSourceSchema } from "../artifactReportSource.js";
import { digestSchema } from "../digests.js";
import { absoluteLocalPathStringSchema } from "../localPath.js";

const uint = z.number().int().min(0).max(0xffffffff);
const range = z.strictObject({ offset: uint, bytes: uint });

/** Hard ceiling on the caller-selected input read budget. */
export const MAX_INSPECT_PE_CERTIFICATE_FILE_BYTES = 536870912;
/** Hard ceiling on concatenated WIN_CERTIFICATE entries. */
export const MAX_INSPECT_PE_CERTIFICATE_ENTRIES = 64;

const entryBudget = {
  minimum: 1,
  maximum: MAX_INSPECT_PE_CERTIFICATE_ENTRIES,
  default_value: 8,
  unit: "count",
} as const;

export const peCertificateEntryLimit = (effectiveValue: number) =>
  parameterBudgetLimit("max_entries", entryBudget, effectiveValue);

export const PE_CERTIFICATE_TYPES = [
  "x509",
  "pkcs7",
  "reserved",
  "ts_stack_signed",
  "unknown",
] as const;
export type PeCertificateType = (typeof PE_CERTIFICATE_TYPES)[number];

/** Map WIN_CERTIFICATE wCertificateType to a named kind; unknown stays unknown. */
export const peCertificateTypeName = (type: number): PeCertificateType => {
  switch (type) {
    case 0x0001:
      return "x509";
    case 0x0002:
      return "pkcs7";
    case 0x0003:
      return "reserved";
    case 0x0004:
      return "ts_stack_signed";
    default:
      return "unknown";
  }
};

/** Complete bounded inspection of one PE Authenticode certificate table. */
export const inspectPeCertificatesInputSchema = z.strictObject({
  path: absoluteLocalPathStringSchema.describe(
    "Absolute filesystem path to a PE image",
  ),
  max_file_bytes: z
    .number()
    .int()
    .min(64)
    .max(MAX_INSPECT_PE_CERTIFICATE_FILE_BYTES)
    .default(67108864)
    .describe(
      "Maximum bytes this reader reads from the artifact: headers, directories and the ranges they reference (default 64 MiB). The file may be larger; its one hashing pass is not counted",
    ),
  max_entries: parameterBudgetSchema(entryBudget).describe(
    "Maximum WIN_CERTIFICATE entries to examine; exceeding the budget fails without partial success",
  ),
});

const distinguishedNameSchema = z.strictObject({
  text: z.string(),
  attributes: z.array(
    z.strictObject({
      oid: z.string(),
      oid_name: z.string().nullable(),
      value: z.string(),
      // Older retained Evidence omitted RDN grouping.
      rdn_index: uint.optional(),
    }),
  ),
});

const x509CertificateSchema = z.strictObject({
  location: range,
  der_sha256: digestSchema,
  serial_hex: z.string().regex(/^[0-9a-f]*$/),
  issuer: distinguishedNameSchema,
  subject: distinguishedNameSchema,
  not_before: z.string(),
  not_after: z.string(),
  signature_algorithm_oid: z.string(),
  signature_algorithm_name: z.string().nullable(),
});

const signerInfoSchema = z.strictObject({
  digest_algorithm_oid: z.string(),
  digest_algorithm_name: z.string().nullable(),
  signature_algorithm_oid: z.string(),
  signature_algorithm_name: z.string().nullable(),
  issuer: distinguishedNameSchema.nullable(),
  serial_hex: z
    .string()
    .regex(/^[0-9a-f]*$/)
    .nullable(),
  subject_key_identifier_hex: z
    .string()
    .regex(/^[0-9a-f]*$/)
    .nullable(),
  authenticated_attributes: z.boolean(),
  // Null means the signer has no unsigned attributes; an array lists them.
  unsigned_attribute_oids: z.array(z.string()).nullable(),
});

const pkcs7Schema = z.strictObject({
  content_type_oid: z.string(),
  content_type_name: z.string().nullable(),
  digest_algorithm_oids: z.array(z.string()),
  certificates: z.array(x509CertificateSchema),
  signers: z.array(signerInfoSchema),
});

const certificateEntrySchema = z.strictObject({
  index: uint,
  location: range,
  length: uint,
  revision: uint,
  certificate_type: uint,
  certificate_type_name: z.enum(PE_CERTIFICATE_TYPES),
  payload: z.strictObject({
    location: range,
    bytes: uint,
    sha256: digestSchema,
  }),
  pkcs7: pkcs7Schema.nullable(),
});

/** Observed IMAGE_DIRECTORY_ENTRY_SECURITY table; absence is null, not unsigned-everywhere. */
export const peCertificatesSchema = z.strictObject({
  artifact: artifactReportSourceSchema(uint),
  format: z.enum(["pe32", "pe32-plus"]),
  machine: uint,
  image_base: peImageBaseSchema,
  table: z
    .strictObject({
      location: range,
      data_directory_location: range,
    })
    .nullable(),
  entries: z.array(certificateEntrySchema),
  coverage: z.strictObject({
    status: knownCoverageStatusSchema,
    examined_entries: uint,
    certificates: uint,
  }),
  /** Evidence saved before this field existed omits it. */
  header_anomalies: peHeaderAnomaliesSchema.optional(),
  limitations: z.array(z.string()),
});

export type PeCertificates = z.infer<typeof peCertificatesSchema>;
export type InspectPeCertificatesInput = z.infer<
  typeof inspectPeCertificatesInputSchema
>;
