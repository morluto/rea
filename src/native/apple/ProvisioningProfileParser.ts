import { readAsn1BerHeader } from "../../domain/asn1Ber.js";
import { hasBinaryPlistSignature } from "../../domain/apple/appleArchiveFormat.js";
import { decodeDerPropertyList } from "../../domain/apple/derPropertyList.js";
import {
  DOCUMENTED_PROVISIONING_KEYS,
  PROVISIONING_PROFILE_FORMAT,
  provisioningDistribution,
  type ProvisioningPayload,
  type ProvisioningProfileFacts,
} from "../../domain/apple/provisioningProfile.js";
import type { Entitlements } from "../../domain/apple/provisioningEntitlements.js";
import {
  decodeCmsSignedData,
  type CmsSignedData,
} from "../../domain/cmsSignedData.js";
import { equalJsonValues, type JsonValue } from "../../domain/jsonValue.js";
import {
  decodeLimit,
  malformedInput,
  ParseFailureError,
  truncatedInput,
  unrecognizedInput,
} from "../../domain/parseFailure.js";
import { certificateFacts } from "../../domain/x509Certificate.js";
import { isRecord } from "../../kernel/isRecord.js";
import { sha256Hex } from "../../kernel/sha256Hex.js";
import {
  decodeProvisioningPropertyList,
  projectPropertyList,
  type DecodedPropertyList,
} from "./ProvisioningPropertyList.js";

export interface ParsedProvisioningProfile {
  readonly facts: ProvisioningProfileFacts;
  readonly allowlist: {
    readonly source: "der" | "plist";
    readonly entitlements: Entitlements;
  } | null;
  readonly limitations: readonly string[];
}

const signedPayload = (
  bytes: Uint8Array,
): { readonly cms: CmsSignedData; readonly payload: Buffer } => {
  const decoded = decodeCmsSignedData(bytes);
  if (!decoded.ok) {
    const { error } = decoded;
    if (error.kind === "budget-exceeded")
      throw decodeLimit(
        PROVISIONING_PROFILE_FORMAT,
        `The CMS message exceeds the ${String(error.limit)} ${error.resource} allowance`,
        { name: `cms-${error.resource}`, maximum: error.limit },
      );
    throw malformedInput(
      PROVISIONING_PROFILE_FORMAT,
      `The file is not a CMS signed-data message: ${error.detail}`,
    );
  }
  const { content } = decoded.value;
  if (content.status !== "attached")
    throw malformedInput(
      PROVISIONING_PROFILE_FORMAT,
      content.status === "detached"
        ? "The CMS message has no attached payload"
        : `The CMS payload cannot be read: ${content.detail}`,
    );
  return { cms: decoded.value, payload: Buffer.from(content.bytes) };
};

const CMS_SEQUENCE_TAG = 0x30;

const admitCmsMessage = (bytes: Uint8Array): void => {
  if (bytes[0] !== CMS_SEQUENCE_TAG)
    throw unrecognizedInput(
      PROVISIONING_PROFILE_FORMAT,
      hasPropertyListStart(bytes)
        ? "The file is a property list without the CMS signature that wraps a provisioning profile"
        : "The file is not a CMS signed-data message",
    );
  let header;
  try {
    header = readAsn1BerHeader(bytes);
  } catch (cause: unknown) {
    if (cause instanceof ParseFailureError) return;
    throw cause;
  }
  const required =
    header.length === null ? null : header.headerLength + header.length;
  if (required !== null && required > bytes.length)
    throw truncatedInput(
      PROVISIONING_PROFILE_FORMAT,
      `The CMS message declares ${String(required)} bytes and the file has ${String(bytes.length)}`,
      {
        offset: 0,
        extent: { availableBytes: bytes.length, requiredBytes: required },
      },
    );
};

const hasPropertyListStart = (bytes: Uint8Array): boolean =>
  hasBinaryPlistSignature(bytes) ||
  /^\s*<(?:\?xml|!DOCTYPE plist|plist)/u.test(
    Buffer.from(bytes.subarray(0, 64)).toString("latin1"),
  );

const payloadPropertyList = (payload: Buffer): DecodedPropertyList => {
  try {
    return decodeProvisioningPropertyList(payload);
  } catch (cause: unknown) {
    if (!(cause instanceof ParseFailureError) || cause.kind === "limit")
      throw cause;
    throw malformedInput(
      PROVISIONING_PROFILE_FORMAT,
      `The CMS payload is not a property list: ${cause.message}`,
      { cause },
    );
  }
};

const certificateDigests = (
  value: unknown,
  digest: (entry: Uint8Array) => string,
): string[] | undefined =>
  Array.isArray(value) &&
  value.every((entry): entry is Uint8Array => entry instanceof Uint8Array)
    ? value.map(digest).sort()
    : undefined;

type DerProfile =
  | { readonly status: "absent" }
  | { readonly status: "undecodable"; readonly reason: string }
  | {
      readonly status: "decoded";
      readonly payload: Buffer;
      readonly list: DecodedPropertyList;
    };

const readDerProfile = (plist: DecodedPropertyList): DerProfile => {
  if (!Object.hasOwn(plist.source, "DER-Encoded-Profile"))
    return { status: "absent" };
  const embedded = plist.source["DER-Encoded-Profile"];
  if (!(embedded instanceof Uint8Array))
    return { status: "undecodable", reason: "DER-Encoded-Profile is not data" };
  try {
    const { payload } = signedPayload(embedded);
    return {
      status: "decoded",
      payload,
      list: projectPropertyList(decodeDerPropertyList(payload)),
    };
  } catch (cause: unknown) {
    if (!(cause instanceof ParseFailureError)) throw cause;
    return { status: "undecodable", reason: cause.message };
  }
};

const compareForms = (
  plist: DecodedPropertyList,
  der: DecodedPropertyList,
): Pick<
  Extract<ProvisioningProfileFacts["der_profile"], { status: "decoded" }>,
  "differing_keys" | "only_in_plist" | "only_in_der"
> => {
  const agrees = (key: string): boolean => {
    if (key !== "DeveloperCertificates")
      return equalJsonValues(plist.values[key], der.values[key]);
    const full = certificateDigests(plist.source[key], (entry) =>
      sha256Hex(entry),
    );
    const recorded = certificateDigests(der.source[key], (entry) =>
      Buffer.from(entry).toString("hex"),
    );
    return (
      full !== undefined &&
      recorded !== undefined &&
      equalJsonValues(full, recorded)
    );
  };
  const keys = Object.keys(plist.values).filter(
    (key) => key !== "DER-Encoded-Profile",
  );
  return {
    differing_keys: keys.filter(
      (key) => Object.hasOwn(der.values, key) && !agrees(key),
    ),
    only_in_plist: keys.filter((key) => !Object.hasOwn(der.values, key)),
    only_in_der: Object.fromEntries(
      Object.entries(der.values).filter(
        ([key]) => !Object.hasOwn(plist.values, key),
      ),
    ),
  };
};

const developerCertificates = (
  value: unknown,
): ProvisioningProfileFacts["developer_certificates"] =>
  (Array.isArray(value) ? value : []).map((entry: unknown) => {
    if (!(entry instanceof Uint8Array))
      return { status: "undecodable", sha256: null, bytes: null };
    const facts = certificateFacts(entry);
    return facts.subject === null && facts.serial_number === null
      ? {
          status: "undecodable",
          sha256: facts.sha256_fingerprint,
          bytes: entry.length,
        }
      : { status: "decoded", ...facts };
  });

const entitlementsOf = (payload: ProvisioningPayload): Entitlements | null => {
  const value = payload.Entitlements;
  return isRecord(value) ? (value as Record<string, JsonValue>) : null;
};

const stringValues = (value: unknown): string[] | null =>
  Array.isArray(value) &&
  value.every((entry): entry is string => typeof entry === "string")
    ? value
    : null;

const agreedDistribution = (
  plist: DecodedPropertyList,
  der: DerProfile,
  limitations: string[],
): ProvisioningProfileFacts["distribution"] => {
  const text = provisioningDistribution(plist.values);
  if (der.status !== "decoded") return text;
  const binary = provisioningDistribution(der.list.values);
  if (binary.kind === text.kind) return text;
  limitations.push(
    `The property list suggests ${text.kind} distribution and DER-Encoded-Profile suggests ${binary.kind}, so distribution is unknown.`,
  );
  return {
    kind: "unknown",
    basis: [...new Set([...text.basis, ...binary.basis])],
  };
};

const cmsFacts = (
  cms: CmsSignedData,
  payload: Uint8Array,
): ProvisioningProfileFacts["cms"] => {
  const known = cms.certificates.map(certificateFacts);
  return {
    signers: cms.signerInfos.map((signer) => ({
      identified_by: signer.identifiedBy,
      certificate:
        signer.certificateIndex === null
          ? null
          : (known[signer.certificateIndex] ?? null),
      digest_algorithm_oid: signer.digestAlgorithmOid,
      signature_algorithm_oid: signer.signatureAlgorithmOid,
    })),
    certificates: cms.certificates.length,
    trailing_bytes: cms.trailingBytes,
    payload_sha256: sha256Hex(payload),
    payload_bytes: payload.length,
  };
};

const entitlementAllowlist = (
  der: DerProfile,
  entitlements: Entitlements | null,
): ParsedProvisioningProfile["allowlist"] => {
  if (der.status === "undecodable") return null;
  if (der.status === "absent")
    return entitlements === null ? null : { source: "plist", entitlements };
  const recorded = entitlementsOf(der.list.values);
  return recorded === null ? null : { source: "der", entitlements: recorded };
};

export const parseProvisioningProfile = (
  path: string,
  bytes: Uint8Array,
  observedAt: Date,
): ParsedProvisioningProfile => {
  admitCmsMessage(bytes);
  const { cms, payload } = signedPayload(bytes);
  const plist = payloadPropertyList(payload);
  const der = readDerProfile(plist);
  const limitations = [...plist.limitations];

  const {
    ExpirationDate: expiration,
    ProvisionsAllDevices: allDevices,
    ProvisionedDevices: devices,
    DeveloperCertificates: certificates,
  } = plist.source;
  const expires =
    expiration instanceof Date && !Number.isNaN(expiration.getTime())
      ? expiration
      : null;
  const deviceValues = stringValues(devices);
  const entitlements = entitlementsOf(plist.values);
  const unexpected = [
    ...(expires === null ? ["ExpirationDate"] : []),
    ...(Array.isArray(certificates) ? [] : ["DeveloperCertificates"]),
    ...(entitlements === null ? ["Entitlements"] : []),
    ...(devices !== undefined && deviceValues === null
      ? ["ProvisionedDevices"]
      : []),
    ...(allDevices !== undefined && typeof allDevices !== "boolean"
      ? ["ProvisionsAllDevices"]
      : []),
  ];
  if (unexpected.length > 0)
    limitations.push(
      `The profile's ${unexpected.join(", ")} is missing or does not have the documented type, so its fields are empty.`,
    );

  return {
    facts: {
      path,
      sha256: sha256Hex(bytes),
      bytes: bytes.length,
      cms: cmsFacts(cms, payload),
      distribution: agreedDistribution(plist, der, limitations),
      expiration: {
        date: expires?.toISOString().replace(".000Z", "Z") ?? null,
        expired: expires === null ? null : expires <= observedAt,
      },
      provisions_all_devices:
        typeof allDevices === "boolean" ? allDevices : null,
      provisioned_devices:
        deviceValues === null
          ? null
          : { count: deviceValues.length, values: deviceValues },
      developer_certificates: developerCertificates(certificates),
      entitlements,
      der_profile:
        der.status === "decoded"
          ? {
              status: "decoded",
              payload_sha256: sha256Hex(der.payload),
              payload_bytes: der.payload.length,
              ...compareForms(plist, der.list),
            }
          : der,
      undocumented_keys: Object.fromEntries(
        Object.entries(plist.values).filter(
          ([key]) => !DOCUMENTED_PROVISIONING_KEYS.has(key),
        ),
      ),
    },
    allowlist: entitlementAllowlist(der, entitlements),
    limitations,
  };
};
