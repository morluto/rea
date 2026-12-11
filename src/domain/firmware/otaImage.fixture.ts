import { createHash } from "node:crypto";

import { MATTER_OTA_FILE_IDENTIFIER } from "./matterOta.js";
import { ZIGBEE_OTA_FILE_IDENTIFIER } from "./zigbeeOta.js";

export interface ZigbeeOtaSubElementItem {
  readonly tag: number;
  readonly value: Uint8Array;
  /** Override the declared length. */
  readonly length?: number;
}

export interface ZigbeeOtaFixture {
  readonly manufacturerCode?: number;
  readonly imageType?: number;
  readonly fileVersion?: number;
  readonly stackVersion?: number;
  readonly headerString?: string;
  readonly securityCredentialVersion?: number;
  /** IEEE address as 16 hex digits, most significant first. */
  readonly upgradeFileDestination?: string;
  readonly hardwareVersions?: readonly [number, number];
  readonly fieldControl?: number;
  readonly extraHeaderBytes?: number;
  readonly headerLength?: number;
  readonly subElements?: readonly ZigbeeOtaSubElementItem[];
  /** Override the declared total image size. */
  readonly totalImageSize?: number;
  readonly trailing?: Uint8Array;
}

/** Build a Zigbee OTA Upgrade file from its header fields and sub-elements. */
export const buildZigbeeOtaFile = (options: ZigbeeOtaFixture = {}): Buffer => {
  const optional: Buffer[] = [];
  let fieldControl = 0;
  if (options.securityCredentialVersion !== undefined) {
    fieldControl |= 0x0001;
    optional.push(Buffer.from([options.securityCredentialVersion]));
  }
  if (options.upgradeFileDestination !== undefined) {
    fieldControl |= 0x0002;
    optional.push(Buffer.from(options.upgradeFileDestination, "hex").reverse());
  }
  if (options.hardwareVersions !== undefined) {
    fieldControl |= 0x0004;
    const versions = Buffer.alloc(4);
    versions.writeUInt16LE(options.hardwareVersions[0], 0);
    versions.writeUInt16LE(options.hardwareVersions[1], 2);
    optional.push(versions);
  }
  const fixed = Buffer.alloc(56);
  const extra = Buffer.alloc(options.extraHeaderBytes ?? 0);
  const headerLength =
    options.headerLength ??
    fixed.length +
      optional.reduce((sum, part) => sum + part.length, 0) +
      extra.length;
  const items: readonly ZigbeeOtaSubElementItem[] = options.subElements ?? [
    { tag: 0x0000, value: Buffer.from("vendor image bytes") },
  ];
  const subElements = items.map((item) => {
    const head = Buffer.alloc(6);
    head.writeUInt16LE(item.tag, 0);
    head.writeUInt32LE(item.length ?? item.value.length, 2);
    return Buffer.concat([head, item.value]);
  });
  const body = Buffer.concat(subElements);
  fixed.writeUInt32LE(ZIGBEE_OTA_FILE_IDENTIFIER, 0);
  fixed.writeUInt16LE(0x0100, 4);
  fixed.writeUInt16LE(headerLength, 6);
  fixed.writeUInt16LE(options.fieldControl ?? fieldControl, 8);
  fixed.writeUInt16LE(options.manufacturerCode ?? 0x117c, 10);
  fixed.writeUInt16LE(options.imageType ?? 0x2101, 12);
  fixed.writeUInt32LE(options.fileVersion ?? 0x0102_0304, 14);
  fixed.writeUInt16LE(options.stackVersion ?? 0x0002, 18);
  fixed.write(options.headerString ?? "REA test OTA", 20, 32, "latin1");
  fixed.writeUInt32LE(options.totalImageSize ?? headerLength + body.length, 52);
  return Buffer.concat([
    fixed,
    ...optional,
    extra,
    body,
    options.trailing ?? Buffer.alloc(0),
  ]);
};

type TlvField =
  | {
      readonly tag: number;
      readonly uint: number;
      readonly width?: 1 | 2 | 4 | 8;
    }
  | { readonly tag: number; readonly utf8: string }
  | { readonly tag: number; readonly bytes: Uint8Array }
  | { readonly tag: number; readonly raw: Uint8Array };

const encodeUint = (value: number, width: 1 | 2 | 4 | 8): Buffer => {
  const bytes = Buffer.alloc(width);
  if (width === 8) bytes.writeBigUInt64LE(BigInt(value), 0);
  else bytes.writeUIntLE(value, 0, width);
  return bytes;
};

const minimalWidth = (value: number): 1 | 2 | 4 | 8 =>
  value <= 0xff ? 1 : value <= 0xffff ? 2 : value <= 0xffff_ffff ? 4 : 8;

/** Encode context-tagged fields inside one anonymous Matter TLV structure. */
export const encodeMatterOtaHeaderTlv = (
  fields: readonly TlvField[],
): Buffer => {
  const parts: Buffer[] = [Buffer.from([0x15])];
  for (const field of fields) {
    if ("raw" in field) {
      parts.push(Buffer.from(field.raw));
    } else if ("uint" in field) {
      const width = field.width ?? minimalWidth(field.uint);
      const type = 0x04 + Math.log2(width);
      parts.push(
        Buffer.from([0x20 | type, field.tag]),
        encodeUint(field.uint, width),
      );
    } else {
      const data =
        "utf8" in field
          ? Buffer.from(field.utf8, "utf8")
          : Buffer.from(field.bytes);
      const type = "utf8" in field ? 0x0c : 0x10;
      parts.push(Buffer.from([0x20 | type, field.tag, data.length]), data);
    }
  }
  parts.push(Buffer.from([0x18]));
  return Buffer.concat(parts);
};

export interface MatterOtaFixture {
  readonly vendorId?: number;
  readonly productId?: number;
  readonly softwareVersion?: number;
  readonly softwareVersionString?: string;
  readonly payload?: Uint8Array;
  readonly minApplicable?: number;
  readonly maxApplicable?: number;
  readonly releaseNotesUrl?: string;
  readonly digestType?: number;
  readonly digest?: Uint8Array;
  readonly extraFields?: readonly TlvField[];
  /** Replace the whole header TLV. */
  readonly headerTlv?: Uint8Array;
  readonly totalSize?: number;
  readonly declaredPayloadSize?: number;
  readonly trailing?: Uint8Array;
}

/** Build a Matter OTA image whose SHA-256 digest matches its payload. */
export const buildMatterOtaImage = (options: MatterOtaFixture = {}): Buffer => {
  const payload = Buffer.from(
    options.payload ?? Buffer.from("matter vendor payload"),
  );
  const digest =
    options.digest ?? createHash("sha256").update(payload).digest();
  const header =
    options.headerTlv === undefined
      ? encodeMatterOtaHeaderTlv([
          { tag: 0, uint: options.vendorId ?? 0xfff1, width: 2 },
          { tag: 1, uint: options.productId ?? 0x8000, width: 2 },
          { tag: 2, uint: options.softwareVersion ?? 2, width: 4 },
          { tag: 3, utf8: options.softwareVersionString ?? "2.0" },
          {
            tag: 4,
            uint: options.declaredPayloadSize ?? payload.length,
            width: 8,
          },
          ...(options.minApplicable === undefined
            ? []
            : [{ tag: 5, uint: options.minApplicable, width: 4 as const }]),
          ...(options.maxApplicable === undefined
            ? []
            : [{ tag: 6, uint: options.maxApplicable, width: 4 as const }]),
          ...(options.releaseNotesUrl === undefined
            ? []
            : [{ tag: 7, utf8: options.releaseNotesUrl }]),
          { tag: 8, uint: options.digestType ?? 1, width: 1 },
          { tag: 9, bytes: digest },
          ...(options.extraFields ?? []),
        ])
      : Buffer.from(options.headerTlv);
  const prefix = Buffer.alloc(16);
  prefix.writeUInt32LE(MATTER_OTA_FILE_IDENTIFIER, 0);
  prefix.writeBigUInt64LE(
    BigInt(options.totalSize ?? 16 + header.length + payload.length),
    4,
  );
  prefix.writeUInt32LE(header.length, 12);
  return Buffer.concat([
    prefix,
    header,
    payload,
    options.trailing ?? Buffer.alloc(0),
  ]);
};
