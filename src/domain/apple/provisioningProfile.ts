import { z } from "zod";

import { artifactReportSourceSchema } from "../artifactReportSource.js";
import { digestSchema } from "../digests.js";
import { jsonValueSchema, type JsonValue } from "../jsonValue.js";
import { absoluteLocalPathStringSchema } from "../localPath.js";
import {
  parameterBudgetLimitFor,
  parameterBudgetSchema,
} from "../parameterBudget.js";
import { x509CertificateFactsSchema } from "../x509Certificate.js";
import { ENTITLEMENT_CLAIM_RESULTS } from "./provisioningEntitlements.js";

export const PROVISIONING_PROFILE_FORMAT = "provisioning-profile";

const MIB = 1024 * 1024;

export const PROVISIONING_PROFILE_BUDGETS = {
  max_file_bytes: {
    unit: "bytes",
    minimum: 1,
    maximum: 0xffffffff,
    default_value: 1024 * MIB,
  },
  max_profile_bytes: {
    unit: "bytes",
    minimum: 1,
    maximum: 16 * MIB,
    default_value: MIB,
  },
  max_executable_bytes: {
    unit: "bytes",
    minimum: 1,
    maximum: 1024 * MIB,
    default_value: 256 * MIB,
  },
  max_entries: {
    unit: "count",
    minimum: 1,
    maximum: 262_144,
    default_value: 65_536,
  },
} as const;
export type ProvisioningProfileBudget =
  keyof typeof PROVISIONING_PROFILE_BUDGETS;

export const isProvisioningProfileBudget = (
  name: string,
): name is ProvisioningProfileBudget =>
  Object.hasOwn(PROVISIONING_PROFILE_BUDGETS, name);

export const provisioningProfileBudgetLimit =
  parameterBudgetLimitFor<ProvisioningProfileBudget>(
    PROVISIONING_PROFILE_BUDGETS,
  );

export const inspectProvisioningProfileInputSchema = z.strictObject({
  path: absoluteLocalPathStringSchema.describe(
    "Absolute path of a .mobileprovision or .provisionprofile file, an app bundle directory, or an IPA",
  ),
  bundle_path: z
    .string()
    .min(1)
    .regex(/^[^\x00]*$/u)
    .optional()
    .describe(
      "IPA only: bundle inside the archive, such as Payload/App.app/PlugIns/Widget.appex; defaults to the single Payload app",
    ),
  max_file_bytes: parameterBudgetSchema(
    PROVISIONING_PROFILE_BUDGETS.max_file_bytes,
  ).describe("Size limit for the selected file or the bundle's executable"),
  max_profile_bytes: parameterBudgetSchema(
    PROVISIONING_PROFILE_BUDGETS.max_profile_bytes,
  ).describe("Size limit for the profile"),
  max_executable_bytes: parameterBudgetSchema(
    PROVISIONING_PROFILE_BUDGETS.max_executable_bytes,
  ).describe(
    "IPA only: size limit for the executable unpacked in memory to read its entitlements",
  ),
  max_entries: parameterBudgetSchema(
    PROVISIONING_PROFILE_BUDGETS.max_entries,
  ).describe("IPA only: ZIP entry limit"),
});
export type InspectProvisioningProfileInput = z.infer<
  typeof inspectProvisioningProfileInputSchema
>;

const count = z.int().nonnegative();
const entitlementsSchema = z.record(z.string(), jsonValueSchema);

const developerCertificateSchema = z.discriminatedUnion("status", [
  x509CertificateFactsSchema.extend({ status: z.literal("decoded") }),
  z.strictObject({
    status: z.literal("undecodable"),
    sha256: digestSchema.nullable(),
    bytes: count.nullable(),
  }),
]);

const PROVISIONING_DISTRIBUTIONS = [
  "developer-id-or-enterprise",
  "development-or-ad-hoc",
  "consistent-with-app-store",
  "unknown",
] as const;

const derProfileSchema = z.discriminatedUnion("status", [
  z.strictObject({ status: z.literal("absent") }),
  z.strictObject({ status: z.literal("undecodable"), reason: z.string() }),
  z.strictObject({
    status: z.literal("decoded"),
    payload_sha256: digestSchema,
    payload_bytes: count,
    differing_keys: z.array(z.string()),
    only_in_plist: z.array(z.string()),
    only_in_der: z.record(z.string(), jsonValueSchema),
  }),
]);

const profileSchema = z.strictObject({
  path: z.string(),
  sha256: digestSchema,
  bytes: count,
  cms: z.strictObject({
    signers: z.array(
      z.strictObject({
        identified_by: z.enum(["issuer-and-serial", "subject-key-identifier"]),
        certificate: x509CertificateFactsSchema.nullable(),
        digest_algorithm_oid: z.string(),
        signature_algorithm_oid: z.string(),
      }),
    ),
    certificates: count,
    trailing_bytes: count,
    payload_sha256: digestSchema,
    payload_bytes: count,
  }),
  distribution: z.strictObject({
    kind: z.enum(PROVISIONING_DISTRIBUTIONS),
    basis: z.array(z.enum(["ProvisionsAllDevices", "ProvisionedDevices"])),
  }),
  expiration: z.strictObject({
    date: z.string().nullable(),
    expired: z.boolean().nullable(),
  }),
  provisions_all_devices: z.boolean().nullable(),
  provisioned_devices: z
    .strictObject({ count, values: z.array(z.string()) })
    .nullable(),
  developer_certificates: z.array(developerCertificateSchema),
  entitlements: entitlementsSchema.nullable(),
  der_profile: derProfileSchema,
  undocumented_keys: z.record(z.string(), jsonValueSchema),
});
export type ProvisioningProfileFacts = z.infer<typeof profileSchema>;

const signedSliceSchema = z.strictObject({
  architecture: z.string(),
  file_offset: count,
  status: z.enum(["read", "unsigned", "no-entitlements", "unreadable"]),
  source: z.enum(["der", "xml"]).nullable(),
  forms_agree: z.boolean().nullable(),
  reason: z.string().nullable(),
  entitlements: entitlementsSchema.nullable().optional(),
});
export type SignedEntitlementSlice = z.infer<typeof signedSliceSchema>;

const entitlementComparisonSchema = z.strictObject({
  status: z.enum(["compared", "unknown"]),
  reason: z.string().nullable(),
  allowlist_source: z.enum(["der", "plist"]).nullable(),
  signed: entitlementsSchema.nullable(),
  slices: z.array(signedSliceSchema),
  claims: z.array(
    z.strictObject({
      key: z.string(),
      result: z.enum(ENTITLEMENT_CLAIM_RESULTS),
      patterns: z.array(z.string()).optional(),
      values_not_allowed: z.array(jsonValueSchema).optional(),
    }),
  ),
  unused: z.array(z.string()),
});
export type EntitlementComparison = z.infer<typeof entitlementComparisonSchema>;

export const provisioningProfileReportSchema = z.strictObject({
  artifact: artifactReportSourceSchema(count),
  selection: z.enum(["profile", "bundle", "ipa"]),
  observed_at: z.iso.datetime(),
  bundle: z
    .strictObject({
      path: z.string(),
      platform: z.enum(["macos", "other"]),
      executable: z.string().nullable(),
    })
    .nullable(),
  profile: profileSchema.nullable(),
  entitlement_comparison: entitlementComparisonSchema.nullable(),
  other_profiles: z.array(z.string()),
  limitations: z.array(z.string()),
});
export type ProvisioningProfileReport = z.infer<
  typeof provisioningProfileReportSchema
>;

export type ProvisioningPayload = Readonly<Record<string, JsonValue>>;

export const DOCUMENTED_PROVISIONING_KEYS: ReadonlySet<string> = new Set([
  "DeveloperCertificates",
  "Entitlements",
  "ProvisionedDevices",
  "ProvisionsAllDevices",
  "ExpirationDate",
  "DER-Encoded-Profile",
]);

export const stringValues = (value: unknown): string[] | null =>
  Array.isArray(value) &&
  value.every((entry): entry is string => typeof entry === "string")
    ? value
    : null;

export const provisioningDistribution = (
  payload: ProvisioningPayload,
): ProvisioningProfileFacts["distribution"] => {
  const allDevices = payload.ProvisionsAllDevices;
  const devices = payload.ProvisionedDevices;
  if (allDevices === undefined && devices === undefined)
    return { kind: "consistent-with-app-store", basis: [] };
  if (allDevices === true && devices === undefined)
    return {
      kind: "developer-id-or-enterprise",
      basis: ["ProvisionsAllDevices"],
    };
  if (allDevices === undefined && stringValues(devices) !== null)
    return { kind: "development-or-ad-hoc", basis: ["ProvisionedDevices"] };
  return {
    kind: "unknown",
    basis: [
      ...(allDevices === undefined ? [] : (["ProvisionsAllDevices"] as const)),
      ...(devices === undefined ? [] : (["ProvisionedDevices"] as const)),
    ],
  };
};
