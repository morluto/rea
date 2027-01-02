import type { BinaryReader } from "../domain/binaryContainer.js";
export const IL2CPP_METADATA_FAILURE_REASONS = {
  unsupported: [
    "unrecognized-magic",
    "unsupported-version",
    "unsupported-layout",
  ],
  corrupt: [
    "truncated-header",
    "unexpected-header-size",
    "section-out-of-bounds",
    "section-overlap",
    "record-size-mismatch",
    "type-index-width",
    "index-out-of-range",
    "nested-type-conflict",
    "declaring-type-mismatch",
    "image-range-overlap",
    "invalid-string",
    "invalid-method-definition-token",
  ],
} as const;
export type Il2cppMetadataFailureReason =
  (typeof IL2CPP_METADATA_FAILURE_REASONS)[keyof typeof IL2CPP_METADATA_FAILURE_REASONS][number];

export const IL2CPP_METADATA_FORMAT = "il2cpp-metadata";

export type Il2cppMetadataTruncatedSite = Pick<
  TargetFailureFacts,
  "offset" | "field"
> & { readonly extent?: TruncatedExtent };

const metadataFailure = (
  reason: Il2cppMetadataFailureReason,
  detail: string,
  site: Il2cppMetadataTruncatedSite,
): ParseFailure & {
  readonly kind: "malformed" | "truncated" | "unsupported";
} =>
  (IL2CPP_METADATA_FAILURE_REASONS.unsupported as readonly string[]).includes(
    reason,
  )
    ? {
        kind: "unsupported",
        format: IL2CPP_METADATA_FORMAT,
        detail,
        undecodedContent: false,
      }
    : reason === "truncated-header"
      ? { kind: "truncated", format: IL2CPP_METADATA_FORMAT, detail, ...site }
      : { kind: "malformed", format: IL2CPP_METADATA_FORMAT, detail };

export class Il2cppMetadataFormatFailure extends ParseFailureError<
  "malformed" | "truncated" | "unsupported"
> {
  constructor(
    readonly reason: Il2cppMetadataFailureReason,
    message: string,
    {
      site = {},
      ...options
    }: ErrorOptions & { readonly site?: Il2cppMetadataTruncatedSite } = {},
  ) {
    super(metadataFailure(reason, `${reason}: ${message}`, site), options);
    this.name = "Il2cppMetadataFormatFailure";
  }
}

export const checkedSectionCount = (
  section: Il2cppMetadataSection,
  recordBytes: number,
): number => {
  if (section.size % recordBytes !== 0)
    throw new Il2cppMetadataFormatFailure(
      "record-size-mismatch",
      `section ${section.name} size ${section.size} is not a whole multiple of its ${recordBytes}-byte records`,
    );
  const count = section.size / recordBytes;
  if (section.count !== null && count !== section.count)
    throw new Il2cppMetadataFormatFailure(
      "record-size-mismatch",
      `section ${section.name} size ${section.size} does not hold ${section.count} ${recordBytes}-byte records`,
    );
  return count;
};

export const checkRange = (
  label: string,
  start: number,
  length: number,
  total: number,
) => {
  if (length === 0 && start >= -1 && start <= total) return;
  if (start < 0 || start + length > total)
    throw new Il2cppMetadataFormatFailure(
      "index-out-of-range",
      `${label} range [${start}, ${start + length}) is outside the ${total} available entries`,
    );
};

export const readIndex = (
  reader: BinaryReader,
  offset: number,
  width: 1 | 2 | 4,
) => {
  if (width === 1) {
    const value = reader.u8(offset);
    return value === 0xff ? -1 : value;
  }
  if (width === 2) {
    const value = reader.u16(offset);
    return value === 0xffff ? -1 : value;
  }
  return reader.i32(offset);
};
import type { Il2cppMetadataSection } from "../domain/il2cpp/il2cppMetadata.js";
import {
  ParseFailureError,
  type ParseFailure,
} from "../domain/parseFailure.js";
import type {
  TargetFailureFacts,
  TruncatedExtent,
} from "../domain/targetFailure.js";
