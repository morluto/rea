import type { NamedDigestAlgorithm } from "../artifactIntegrity.js";
import { BinaryReader } from "../binaryContainer.js";
import {
  malformedInput,
  truncatedInput,
  type ParseFailureError,
} from "../parseFailure.js";
import { err, ok, type Result } from "../result.js";
import { decodeUtf8PreservingBomOrNull } from "../strictUtf8.js";

/**
 * Matter OTA image file (Matter Core Specification, OTA Software Update file
 * format). A 16-byte little-endian prefix (file identifier, total size, header
 * size) is followed by a Matter TLV header structure and the payload. Only the
 * prefix and header are interpreted; the payload is vendor-defined and is not
 * decoded, decrypted or executed.
 */
export const MATTER_OTA_FILE_IDENTIFIER = 0x1beef11e;
export const MATTER_OTA_PREFIX_BYTES = 16;

export const MATTER_OTA_INVENTORY_SCOPE =
  "Matter OTA inventory parses the 0x1BEEF11E file prefix and the TLV header (vendor and product IDs, software version, applicable versions, release-notes URL and image digest), checks the declared image digest against the payload, and exposes payload.bin. The payload is vendor-defined and is not decoded, decrypted or executed.";

/**
 * Hash algorithms from the IANA Named Information Hash Algorithm Registry that
 * the Matter header's ImageDigestType names. Truncated SHA-256 variants keep the
 * leading bytes of the full digest.
 */
export const MATTER_OTA_DIGEST_ALGORITHMS: Readonly<
  Record<
    number,
    {
      readonly name: NamedDigestAlgorithm;
      readonly nodeAlgorithm: string;
      readonly bytes: number;
    }
  >
> = {
  1: { name: "sha-256", nodeAlgorithm: "sha256", bytes: 32 },
  2: { name: "sha-256-128", nodeAlgorithm: "sha256", bytes: 16 },
  3: { name: "sha-256-120", nodeAlgorithm: "sha256", bytes: 15 },
  4: { name: "sha-256-96", nodeAlgorithm: "sha256", bytes: 12 },
  5: { name: "sha-256-64", nodeAlgorithm: "sha256", bytes: 8 },
  6: { name: "sha-256-32", nodeAlgorithm: "sha256", bytes: 4 },
  7: { name: "sha-384", nodeAlgorithm: "sha384", bytes: 48 },
  8: { name: "sha-512", nodeAlgorithm: "sha512", bytes: 64 },
  9: { name: "sha3-224", nodeAlgorithm: "sha3-224", bytes: 28 },
  10: { name: "sha3-256", nodeAlgorithm: "sha3-256", bytes: 32 },
  11: { name: "sha3-384", nodeAlgorithm: "sha3-384", bytes: 48 },
  12: { name: "sha3-512", nodeAlgorithm: "sha3-512", bytes: 64 },
};

export type MatterOtaParseError =
  | ParseFailureError<"malformed">
  | ParseFailureError<"truncated">;

export interface MatterOtaPrefix {
  readonly totalSize: number;
  readonly headerSize: number;
}

export interface MatterOtaHeader {
  readonly vendorId: number;
  readonly productId: number;
  readonly softwareVersion: number;
  readonly softwareVersionString: string;
  readonly payloadSize: number;
  readonly minApplicableSoftwareVersion: number | null;
  readonly maxApplicableSoftwareVersion: number | null;
  readonly releaseNotesUrl: string | null;
  readonly imageDigestType: number;
  readonly imageDigest: Buffer;
  /** Context tags the header carries beyond the ones defined for it. */
  readonly unknownTags: readonly number[];
}

const hex = (value: number, digits: number): string =>
  `0x${value.toString(16).padStart(digits, "0")}`;

/** Recognize the Matter OTA file identifier at the start of a file. */
export const hasMatterOtaIdentifier = (prefix: Uint8Array): boolean =>
  prefix.length >= 4 &&
  BinaryReader.fromView(prefix, true, "matter-ota").u32(0) ===
    MATTER_OTA_FILE_IDENTIFIER;

/** Parse the 16-byte file prefix. */
export const parseMatterOtaPrefix = (
  bytes: Uint8Array,
): Result<MatterOtaPrefix, MatterOtaParseError> => {
  if (bytes.length < MATTER_OTA_PREFIX_BYTES)
    return err(
      truncatedInput(
        "matter-ota",
        `Matter OTA file prefix is truncated: ${String(bytes.length)} bytes, expected ${String(MATTER_OTA_PREFIX_BYTES)}`,
        {
          offset: 0,
          field: "file_prefix",
          extent: {
            availableBytes: bytes.length,
            requiredBytes: MATTER_OTA_PREFIX_BYTES,
          },
        },
      ),
    );
  const view = BinaryReader.fromView(bytes, true, "matter-ota");
  const identifier = view.u32(0);
  if (identifier !== MATTER_OTA_FILE_IDENTIFIER)
    return err(
      malformedInput(
        "matter-ota",
        `Matter OTA file identifier mismatch: expected ${hex(MATTER_OTA_FILE_IDENTIFIER, 8)}, found ${hex(identifier, 8)}`,
        { offset: 0, field: "file_identifier" },
      ),
    );
  const totalSize = view.word(4, 64);
  if (totalSize > BigInt(Number.MAX_SAFE_INTEGER))
    return err(
      malformedInput(
        "matter-ota",
        `byte offset 4: total size ${totalSize.toString()} exceeds the largest file size REA can address`,
        { offset: 4, field: "total_size" },
      ),
    );
  const headerSize = view.u32(12);
  if (BigInt(MATTER_OTA_PREFIX_BYTES + headerSize) > totalSize)
    return err(
      malformedInput(
        "matter-ota",
        `byte offset 12: header size ${String(headerSize)} does not fit in the ${totalSize.toString()}-byte total size`,
        { offset: 12, field: "header_size" },
      ),
    );
  return ok({ totalSize: Number(totalSize), headerSize });
};

type TlvValue =
  | { readonly kind: "uint"; readonly value: bigint }
  | { readonly kind: "int"; readonly value: bigint }
  | {
      readonly kind: "utf8";
      readonly value: Buffer;
      /** File offset of the string's first byte. */
      readonly offset: number;
    }
  | { readonly kind: "bytes"; readonly value: Buffer }
  | { readonly kind: "other" };

/** Bytes a tag occupies for each tag-control value (control byte bits 5-7). */
const TAG_BYTES = [0, 1, 2, 4, 2, 4, 6, 8] as const;
const CONTEXT_TAG_CONTROL = 1;
const END_OF_CONTAINER = 0x18;

/** Read a little-endian TLV integer of 1, 2, 4 or 8 bytes. */
const tlvUnsigned = (
  view: BinaryReader,
  offset: number,
  width: number,
): bigint =>
  width === 8
    ? view.word(offset, 64)
    : BigInt(
        width === 1
          ? view.u8(offset)
          : width === 2
            ? view.u16(offset)
            : view.u32(offset),
      );

const tlvSigned = (view: BinaryReader, offset: number, width: number): bigint =>
  width === 8
    ? view.i64(offset)
    : BigInt(
        width === 1
          ? view.i8(offset)
          : width === 2
            ? view.i16(offset)
            : view.i32(offset),
      );

/**
 * Read one Matter TLV header structure. Nested containers under unknown tags
 * are skipped by depth; only top-level context-tagged scalars are retained.
 */
const readTlvStructure = (
  header: Buffer,
  base: number,
): Result<Map<number, TlvValue>, MatterOtaParseError> => {
  const fail = (offset: number, detail: string) =>
    err(
      malformedInput(
        "matter-ota",
        `byte offset ${String(base + offset)}: ${detail}`,
        { offset: base + offset, field: "header_tlv" },
      ),
    );
  const view = BinaryReader.fromView(header, true, "matter-ota");
  if (header.length === 0 || view.u8(0) !== 0x15)
    return fail(
      0,
      "Matter OTA header does not start with an anonymous TLV structure",
    );
  const fields = new Map<number, TlvValue>();
  let cursor = 1;
  let depth = 1;
  while (depth > 0) {
    if (cursor >= header.length)
      return fail(
        cursor,
        "Matter OTA header TLV ends before its structure is closed",
      );
    const elementOffset = cursor;
    const control = view.u8(cursor);
    cursor += 1;
    const type = control & 0x1f;
    const tagControl = control >> 5;
    if (type === END_OF_CONTAINER) {
      if (tagControl !== 0)
        return fail(elementOffset, "end-of-container element carries a tag");
      depth -= 1;
      continue;
    }
    const tagBytes = TAG_BYTES[tagControl]!;
    if (cursor + tagBytes > header.length)
      return fail(elementOffset, "TLV tag runs past the header");
    const contextTag =
      depth === 1 && tagControl === CONTEXT_TAG_CONTROL
        ? view.u8(cursor)
        : null;
    cursor += tagBytes;
    let value: TlvValue = { kind: "other" };
    if (type <= 0x07) {
      const width = 1 << (type & 0x03);
      if (cursor + width > header.length)
        return fail(elementOffset, "TLV integer runs past the header");
      value =
        type >= 0x04
          ? { kind: "uint", value: tlvUnsigned(view, cursor, width) }
          : { kind: "int", value: tlvSigned(view, cursor, width) };
      cursor += width;
    } else if (type === 0x08 || type === 0x09 || type === 0x14) {
      // Booleans and null carry no value bytes.
    } else if (type === 0x0a || type === 0x0b) {
      cursor += type === 0x0a ? 4 : 8;
    } else if (type >= 0x0c && type <= 0x13) {
      const lengthWidth = 1 << (type & 0x03);
      if (cursor + lengthWidth > header.length)
        return fail(elementOffset, "TLV string length runs past the header");
      const declared = tlvUnsigned(view, cursor, lengthWidth);
      cursor += lengthWidth;
      if (declared > BigInt(header.length - cursor))
        return fail(
          elementOffset,
          `TLV string of ${declared.toString()} bytes runs past the header`,
        );
      const length = Number(declared);
      const bytes = Buffer.from(view.range(cursor, length, "TLV string"));
      value =
        type <= 0x0f
          ? { kind: "utf8", value: bytes, offset: base + cursor }
          : { kind: "bytes", value: bytes };
      cursor += length;
    } else if (type >= 0x15 && type <= 0x17) {
      depth += 1;
    } else {
      return fail(
        elementOffset,
        `TLV element type ${hex(type, 2)} is reserved`,
      );
    }
    if (cursor > header.length)
      return fail(elementOffset, "TLV element runs past the header");
    if (contextTag !== null) {
      if (fields.has(contextTag))
        return fail(
          elementOffset,
          `header repeats context tag ${String(contextTag)}`,
        );
      fields.set(contextTag, value);
    }
  }
  if (cursor !== header.length)
    return fail(
      cursor,
      `${String(header.length - cursor)} byte(s) follow the header TLV structure inside the declared header size`,
    );
  return ok(fields);
};

/** Parse the TLV header that follows the 16-byte prefix. */
export const parseMatterOtaHeader = (
  header: Buffer,
  base: number = MATTER_OTA_PREFIX_BYTES,
): Result<MatterOtaHeader, MatterOtaParseError> => {
  const parsed = readTlvStructure(header, base);
  if (!parsed.ok) return parsed;
  const fields = parsed.value;
  const missing = (tag: number, name: string) =>
    err(
      malformedInput(
        "matter-ota",
        `Matter OTA header lacks required field ${name} (context tag ${String(tag)}) or gives it the wrong TLV type`,
        { offset: base, field: name },
      ),
    );
  const uint = (tag: number, max: bigint): bigint | undefined => {
    const value = fields.get(tag);
    return value?.kind === "uint" && value.value <= max
      ? value.value
      : undefined;
  };
  // Matter TLV UTF-8 strings must be valid UTF-8; a lossy decode would
  // replace the source bytes, so invalid text refuses the header.
  const utf8 = (
    tag: number,
    name: string,
  ): Result<string | undefined, MatterOtaParseError> => {
    const value = fields.get(tag);
    if (value?.kind !== "utf8") return ok(undefined);
    const text = decodeUtf8PreservingBomOrNull(value.value);
    return text === null
      ? err(
          malformedInput(
            "matter-ota",
            `byte offset ${String(value.offset)}: Matter OTA ${name} (context tag ${String(tag)}) is not valid UTF-8`,
            { offset: value.offset, field: name },
          ),
        )
      : ok(text);
  };
  const optional = (tag: number) => fields.has(tag);

  const vendorId = uint(0, 0xffffn);
  if (vendorId === undefined) return missing(0, "VendorID");
  const productId = uint(1, 0xffffn);
  if (productId === undefined) return missing(1, "ProductID");
  const softwareVersion = uint(2, 0xffff_ffffn);
  if (softwareVersion === undefined) return missing(2, "SoftwareVersion");
  const softwareVersionStringText = utf8(3, "SoftwareVersionString");
  if (!softwareVersionStringText.ok) return softwareVersionStringText;
  const softwareVersionString = softwareVersionStringText.value;
  if (softwareVersionString === undefined)
    return missing(3, "SoftwareVersionString");
  const payloadSize = uint(4, BigInt(Number.MAX_SAFE_INTEGER));
  if (payloadSize === undefined) return missing(4, "PayloadSize");
  const minApplicable = uint(5, 0xffff_ffffn);
  if (optional(5) && minApplicable === undefined)
    return missing(5, "MinApplicableSoftwareVersion");
  const maxApplicable = uint(6, 0xffff_ffffn);
  if (optional(6) && maxApplicable === undefined)
    return missing(6, "MaxApplicableSoftwareVersion");
  const releaseNotesUrlText = utf8(7, "ReleaseNotesURL");
  if (!releaseNotesUrlText.ok) return releaseNotesUrlText;
  const releaseNotesUrl = releaseNotesUrlText.value;
  if (optional(7) && releaseNotesUrl === undefined)
    return missing(7, "ReleaseNotesURL");
  const imageDigestType = uint(8, 0xffn);
  if (imageDigestType === undefined) return missing(8, "ImageDigestType");
  const digest = fields.get(9);
  if (digest?.kind !== "bytes") return missing(9, "ImageDigest");
  const algorithm = MATTER_OTA_DIGEST_ALGORITHMS[Number(imageDigestType)];
  if (algorithm !== undefined && digest.value.length !== algorithm.bytes)
    return err(
      malformedInput(
        "matter-ota",
        `Matter OTA ImageDigest is ${String(digest.value.length)} bytes, but ImageDigestType ${String(imageDigestType)} (${algorithm.name}) produces ${String(algorithm.bytes)}`,
        { offset: base, field: "ImageDigest" },
      ),
    );
  return ok({
    vendorId: Number(vendorId),
    productId: Number(productId),
    softwareVersion: Number(softwareVersion),
    softwareVersionString,
    payloadSize: Number(payloadSize),
    minApplicableSoftwareVersion:
      minApplicable === undefined ? null : Number(minApplicable),
    maxApplicableSoftwareVersion:
      maxApplicable === undefined ? null : Number(maxApplicable),
    releaseNotesUrl: releaseNotesUrl ?? null,
    imageDigestType: Number(imageDigestType),
    imageDigest: digest.value,
    unknownTags: [...fields.keys()]
      .filter((tag) => tag > 9)
      .sort((a, b) => a - b),
  });
};
