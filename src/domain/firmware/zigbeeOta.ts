import { BinaryReader } from "../binaryContainer.js";
import {
  decodeLimit,
  malformedInput,
  truncatedInput,
  type ParseFailureError,
} from "../parseFailure.js";
import { err, ok, type Result } from "../result.js";

/**
 * Zigbee OTA Upgrade file (Zigbee Cluster Library, OTA Upgrade cluster file
 * format; all fields little-endian). Only the OTA header and the sub-element
 * framing are interpreted. The upgrade image itself is vendor-defined and is
 * neither decoded, decrypted nor executed, and signatures are not verified.
 */
export const ZIGBEE_OTA_FILE_IDENTIFIER = 0x0beef11e;
export const ZIGBEE_OTA_HEADER_MIN_BYTES = 56;
export const ZIGBEE_OTA_SUB_ELEMENT_HEADER_BYTES = 6;
/**
 * Sub-elements listed inline in the root metadata row. Every sub-element is
 * still an entry and the rest are counted in `omitted_sub_elements`, so this
 * fixed cap bounds one metadata row, not what is read or extracted; it
 * matches MCUboot's inline TLV list.
 */
export const ZIGBEE_OTA_INLINE_SUB_ELEMENT_LIMIT = 128;

export const ZIGBEE_OTA_INVENTORY_SCOPE =
  "Zigbee OTA inventory parses the little-endian 0x0BEEF11E OTA header and its tag/length sub-elements, and exposes each sub-element's value as an entry. The upgrade image is vendor-defined and is not decoded, decrypted or executed; ECDSA signatures and certificates are located, not verified.";

const FIELD_CONTROL_SECURITY_CREDENTIAL = 0x0001;
const FIELD_CONTROL_DEVICE_SPECIFIC = 0x0002;
const FIELD_CONTROL_HARDWARE_VERSIONS = 0x0004;
const KNOWN_FIELD_CONTROL_MASK =
  FIELD_CONTROL_SECURITY_CREDENTIAL |
  FIELD_CONTROL_DEVICE_SPECIFIC |
  FIELD_CONTROL_HARDWARE_VERSIONS;

const STACK_VERSION_NAMES: Readonly<Record<number, string>> = {
  0x0000: "zigbee-2006",
  0x0001: "zigbee-2007",
  0x0002: "zigbee-pro",
  0x0003: "zigbee-ip",
};

const SECURITY_CREDENTIAL_NAMES: Readonly<Record<number, string>> = {
  0x00: "se-1.0",
  0x01: "se-1.1",
  0x02: "se-2.0",
  0x03: "se-1.2",
};

const SUB_ELEMENT_NAMES: Readonly<Record<number, string>> = {
  0x0000: "upgrade-image",
  0x0001: "ecdsa-signature-suite-1",
  0x0002: "ecdsa-signing-certificate-suite-1",
  0x0003: "image-integrity-code",
  0x0004: "picture-data",
  0x0005: "ecdsa-signature-suite-2",
  0x0006: "ecdsa-signing-certificate-suite-2",
};

const IMAGE_TYPE_NAMES: Readonly<Record<number, string>> = {
  0xffc0: "client-security-credentials",
  0xffc1: "client-configuration",
  0xffc2: "server-log",
  0xffff: "wildcard",
};

export type ZigbeeOtaParseError =
  | ParseFailureError<"malformed">
  | ParseFailureError<"truncated">;

/** The named allowance a sub-element walk stops at. */
export const ZIGBEE_OTA_SUB_ELEMENT_COUNT_LIMIT =
  "The Zigbee OTA sub-element allowance";

export interface ZigbeeOtaHeader {
  readonly headerVersion: number;
  readonly headerLength: number;
  readonly fieldControl: number;
  readonly unknownFieldControl: number;
  readonly manufacturerCode: number;
  readonly imageType: number;
  readonly imageTypeName: string | null;
  readonly fileVersion: number;
  readonly stackVersion: number;
  readonly stackVersionName: string | null;
  /** The 32-byte header string up to its first NUL, decoded as Latin-1. */
  readonly headerString: string;
  readonly totalImageSize: number;
  readonly securityCredentialVersion: number | null;
  readonly securityCredentialVersionName: string | null;
  /** IEEE address of the only device this file is for, as 16 hex digits. */
  readonly upgradeFileDestination: string | null;
  readonly minimumHardwareVersion: number | null;
  readonly maximumHardwareVersion: number | null;
  /** Header bytes after the fields the field control declares. */
  readonly unparsedHeaderBytes: number;
}

export interface ZigbeeOtaSubElement {
  readonly index: number;
  readonly tag: number;
  /** Named tags from the specification; `manufacturer-specific` for 0xF000-0xFFFF. */
  readonly tagName: string | null;
  /** Offset of the 6-byte tag/length header in the file. */
  readonly offset: number;
  /** Offset of the value in the file. */
  readonly valueOffset: number;
  readonly length: number;
}

const hex = (value: number, digits: number): string =>
  `0x${value.toString(16).padStart(digits, "0")}`;

/** Recognize the Zigbee OTA file identifier at the start of a file. */
export const hasZigbeeOtaIdentifier = (prefix: Uint8Array): boolean =>
  prefix.length >= 4 &&
  BinaryReader.fromView(prefix, true, "zigbee-ota").u32(0) ===
    ZIGBEE_OTA_FILE_IDENTIFIER;

/** Name a sub-element tag; unnamed reserved tags return null. */
export const zigbeeOtaSubElementName = (tag: number): string | null =>
  SUB_ELEMENT_NAMES[tag] ?? (tag >= 0xf000 ? "manufacturer-specific" : null);

/** Parse the OTA header from the first `header_length` bytes of the file. */
export const parseZigbeeOtaHeader = (
  bytes: Uint8Array,
): Result<ZigbeeOtaHeader, ZigbeeOtaParseError> => {
  if (bytes.length < ZIGBEE_OTA_HEADER_MIN_BYTES)
    return err(
      truncatedInput(
        "zigbee-ota",
        `Zigbee OTA header is truncated: ${String(bytes.length)} bytes, expected at least ${String(ZIGBEE_OTA_HEADER_MIN_BYTES)}`,
        {
          offset: 0,
          field: "ota_header",
          extent: {
            availableBytes: bytes.length,
            requiredBytes: ZIGBEE_OTA_HEADER_MIN_BYTES,
          },
        },
      ),
    );
  const reader = BinaryReader.fromView(bytes, true, "zigbee-ota");
  const identifier = reader.u32(0);
  if (identifier !== ZIGBEE_OTA_FILE_IDENTIFIER)
    return err(
      malformedInput(
        "zigbee-ota",
        `Zigbee OTA file identifier mismatch: expected ${hex(ZIGBEE_OTA_FILE_IDENTIFIER, 8)}, found ${hex(identifier, 8)}`,
        { offset: 0, field: "file_identifier" },
      ),
    );
  const headerLength = reader.u16(6);
  const fieldControl = reader.u16(8);
  const optionalBytes =
    ((fieldControl & FIELD_CONTROL_SECURITY_CREDENTIAL) !== 0 ? 1 : 0) +
    ((fieldControl & FIELD_CONTROL_DEVICE_SPECIFIC) !== 0 ? 8 : 0) +
    ((fieldControl & FIELD_CONTROL_HARDWARE_VERSIONS) !== 0 ? 4 : 0);
  const declaredFieldsEnd = ZIGBEE_OTA_HEADER_MIN_BYTES + optionalBytes;
  if (headerLength < declaredFieldsEnd)
    return err(
      malformedInput(
        "zigbee-ota",
        `byte offset 6: OTA header length ${String(headerLength)} is smaller than the ${String(declaredFieldsEnd)} bytes its field control ${hex(fieldControl, 4)} declares`,
        { offset: 6, field: "header_length" },
      ),
    );
  if (bytes.length < headerLength)
    return err(
      truncatedInput(
        "zigbee-ota",
        `Zigbee OTA header declares ${String(headerLength)} bytes, but only ${String(bytes.length)} are present`,
        {
          offset: 0,
          field: "ota_header",
          extent: { availableBytes: bytes.length, requiredBytes: headerLength },
        },
      ),
    );
  const totalImageSize = reader.u32(52);
  if (totalImageSize < headerLength)
    return err(
      malformedInput(
        "zigbee-ota",
        `byte offset 52: total image size ${String(totalImageSize)} is smaller than the ${String(headerLength)}-byte OTA header`,
        { offset: 52, field: "total_image_size" },
      ),
    );
  const stringBytes = reader.bytes.subarray(20, 52);
  const nul = stringBytes.indexOf(0);
  const headerString = Buffer.from(
    nul === -1 ? stringBytes : stringBytes.subarray(0, nul),
  ).toString("latin1");

  let cursor = ZIGBEE_OTA_HEADER_MIN_BYTES;
  let securityCredentialVersion: number | null = null;
  if ((fieldControl & FIELD_CONTROL_SECURITY_CREDENTIAL) !== 0) {
    securityCredentialVersion = reader.u8(cursor);
    cursor += 1;
  }
  let upgradeFileDestination: string | null = null;
  if ((fieldControl & FIELD_CONTROL_DEVICE_SPECIFIC) !== 0) {
    // The IEEE address is a little-endian 64-bit value.
    upgradeFileDestination = Buffer.from(
      reader.bytes.subarray(cursor, cursor + 8),
    )
      .reverse()
      .toString("hex");
    cursor += 8;
  }
  let minimumHardwareVersion: number | null = null;
  let maximumHardwareVersion: number | null = null;
  if ((fieldControl & FIELD_CONTROL_HARDWARE_VERSIONS) !== 0) {
    minimumHardwareVersion = reader.u16(cursor);
    maximumHardwareVersion = reader.u16(cursor + 2);
    cursor += 4;
  }
  const imageType = reader.u16(12);
  const stackVersion = reader.u16(18);
  return ok({
    headerVersion: reader.u16(4),
    headerLength,
    fieldControl,
    unknownFieldControl: fieldControl & ~KNOWN_FIELD_CONTROL_MASK & 0xffff,
    manufacturerCode: reader.u16(10),
    imageType,
    imageTypeName: IMAGE_TYPE_NAMES[imageType] ?? null,
    fileVersion: reader.u32(14),
    stackVersion,
    stackVersionName: STACK_VERSION_NAMES[stackVersion] ?? null,
    headerString,
    totalImageSize,
    securityCredentialVersion,
    securityCredentialVersionName:
      securityCredentialVersion === null
        ? null
        : (SECURITY_CREDENTIAL_NAMES[securityCredentialVersion] ?? null),
    upgradeFileDestination,
    minimumHardwareVersion,
    maximumHardwareVersion,
    unparsedHeaderBytes: headerLength - cursor,
  });
};

/**
 * Walk the tag/length sub-element headers between the OTA header and the
 * declared total image size. `readHeader` returns the 6 header bytes at a file
 * offset, so values are never read. The format bounds no sub-element count,
 * so the walk stops with a limit failure before retaining more than
 * `maximumCount` records.
 */
export const parseZigbeeOtaSubElements = async (
  header: Pick<ZigbeeOtaHeader, "headerLength" | "totalImageSize">,
  readHeader: (offset: number) => Promise<Uint8Array>,
  maximumCount: number,
): Promise<
  Result<
    readonly ZigbeeOtaSubElement[],
    ZigbeeOtaParseError | ParseFailureError<"limit">
  >
> => {
  const subElements: ZigbeeOtaSubElement[] = [];
  let cursor = header.headerLength;
  while (cursor < header.totalImageSize) {
    const index = subElements.length;
    if (index === maximumCount)
      return err(
        decodeLimit(
          "zigbee-ota",
          `byte offset ${String(cursor)}: the file holds more than ${String(maximumCount)} sub-elements`,
          { name: ZIGBEE_OTA_SUB_ELEMENT_COUNT_LIMIT, maximum: maximumCount },
          { offset: cursor, field: "sub_element" },
        ),
      );
    if (cursor + ZIGBEE_OTA_SUB_ELEMENT_HEADER_BYTES > header.totalImageSize)
      return err(
        malformedInput(
          "zigbee-ota",
          `byte offset ${String(cursor)}: sub-element ${String(index)} header overruns the ${String(header.totalImageSize)}-byte total image size`,
          { offset: cursor, field: "sub_element" },
        ),
      );
    const fields = BinaryReader.fromView(
      await readHeader(cursor),
      true,
      "zigbee-ota",
    );
    const tag = fields.u16(0);
    const length = fields.u32(2);
    const valueOffset = cursor + ZIGBEE_OTA_SUB_ELEMENT_HEADER_BYTES;
    if (valueOffset + length > header.totalImageSize)
      return err(
        malformedInput(
          "zigbee-ota",
          `byte offset ${String(cursor)}: sub-element ${String(index)} (tag ${hex(tag, 4)}) declares ${String(length)} bytes past the ${String(header.totalImageSize)}-byte total image size`,
          { offset: cursor + 2, field: "sub_element_length" },
        ),
      );
    subElements.push({
      index,
      tag,
      tagName: zigbeeOtaSubElementName(tag),
      offset: cursor,
      valueOffset,
      length,
    });
    cursor = valueOffset + length;
  }
  return ok(subElements);
};
