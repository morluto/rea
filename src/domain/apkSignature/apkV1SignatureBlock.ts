import {
  decodeCmsSignedData,
  type CmsSignedData,
  type CmsSignedDataError,
} from "../cmsSignedData.js";
import { err, type Result } from "../result.js";

const V1_BLOCK_RESOURCES = {
  certificates: "v1-block-certificates",
  "signer-infos": "v1-signer-infos",
  "asn1-elements": "asn1-elements",
  "asn1-depth": "asn1-depth",
  "oid-bytes": "oid-bytes",
  "oid-arc-bytes": "oid-arc-bytes",
} as const;

type SignedDataBudget = Extract<
  CmsSignedDataError,
  { readonly kind: "budget-exceeded" }
>;

export type ApkV1BlockError =
  | { readonly kind: "malformed-pkcs7"; readonly detail: string }
  | {
      readonly kind: "budget-exceeded";
      readonly resource: (typeof V1_BLOCK_RESOURCES)[SignedDataBudget["resource"]];
      readonly limit: number;
    };

export type ApkV1SignedData = Omit<CmsSignedData, "content">;

export const decodeV1SignatureBlock = (
  bytes: Uint8Array,
): Result<ApkV1SignedData, ApkV1BlockError> => {
  const decoded = decodeCmsSignedData(bytes);
  if (decoded.ok) return decoded;
  const { error } = decoded;
  return err(
    error.kind === "malformed"
      ? { kind: "malformed-pkcs7", detail: error.detail }
      : { ...error, resource: V1_BLOCK_RESOURCES[error.resource] },
  );
};
