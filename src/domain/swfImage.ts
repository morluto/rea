import {
  jpegDimensions,
  jpegMarkerPairBytes,
  jpegPrefixBytes,
} from "./swfJpeg.js";
import {
  mediaLimit,
  reserve,
  stoppedBy,
  type SwfMediaBudgets,
} from "./swfMedia.js";
import { BinaryReader } from "./binaryContainer.js";
import type {
  SwfImageMetadata,
  SwfImageAlphaMetadata,
} from "./formatMetadata/swfMetadata.js";
import { hasPngSignature, readPngHeaderDimensions } from "./pngHeader.js";

export interface SwfImage {
  readonly metadata: SwfImageMetadata;
  readonly bytes: Buffer;
  readonly alpha?: OpacityPlane;
  readonly alphaPng?: OpacityPlane;
}

interface OpacityPlane {
  readonly metadata: SwfImageAlphaMetadata;
  readonly bytes: Buffer;
}

const endPng = Buffer.from("0000000049454e44ae426082", "hex");
const gif = Buffer.from("GIF89a");

const imageSize = (
  bytes: Buffer,
  format: NonNullable<SwfImageMetadata["image_format"]>,
):
  | {
      width: number;
      height: number;
      hasTables?: boolean;
      strayMarkersAt?: number;
    }
  | null
  | undefined => {
  if (format === "jpeg") return jpegDimensions(bytes);
  if (format === "png")
    return bytes.subarray(-endPng.length).equals(endPng)
      ? readPngHeaderDimensions(bytes)
      : undefined;
  if (bytes.length < 14 || bytes.at(-1) !== 0x3b) return;
  const packed = bytes[10]!;
  const tableBytes = packed & 0x80 ? 3 * (2 << (packed & 7)) : 0;
  if (13 + tableBytes >= bytes.length) return;
  const reader = new BinaryReader(bytes, true, "swf");
  const width = reader.u16(6);
  const height = reader.u16(8);
  return width && height ? { width, height } : undefined;
};

const imageFormat = (image: Buffer, version: number) => {
  if (image[0] === 0xff && image[1] === 0xd8) return "jpeg";
  if (version < 8) return;
  if (hasPngSignature(image)) return "png";
  if (image.subarray(0, gif.length).equals(gif)) return "gif";
  return;
};

export interface SwfImageRecord {
  readonly code: 6 | 21 | 35 | 90;
  readonly bytes: Buffer;
  readonly tagOffset: number;
  readonly payloadOffset: number;
}

const minimumVersion = { 6: 1, 21: 2, 35: 3, 90: 10 } as const;

export type SwfJpegTables = Buffer | "missing" | "empty" | "malformed";

export const readSwfImage = (
  { code, bytes, tagOffset, payloadOffset }: SwfImageRecord,
  version: number,
  tables: SwfJpegTables,
  budgets: SwfMediaBudgets,
): SwfImage => {
  const reader = new BinaryReader(bytes, true, "swf");
  const character_id = bytes.length < 2 ? null : reader.u16(0) || null;
  const metadata = {
    kind: "swf-image",
    tag_code: code,
    character_id,
    normalized_tag_offset: tagOffset,
    normalized_payload_offset: payloadOffset,
    ...(code === 90 && bytes.length >= 8 ? { deblock_raw: reader.u16(6) } : {}),
  } as const;
  const raw = (
    conversion: "malformed" | "unsupported" | "limited",
    limits?: SwfImageMetadata["conversion_limits"],
  ): SwfImage => ({
    bytes,
    metadata: {
      ...metadata,
      conversion,
      ...(limits ? { conversion_limits: limits } : {}),
      image_format: null,
      width: null,
      height: null,
    },
  });
  const header = code === 35 ? 6 : code === 90 ? 8 : 2;
  if (!character_id || bytes.length <= header) return raw("malformed");
  if (version < minimumVersion[code]) return raw("unsupported");
  const end = header === 2 ? bytes.length : header + reader.u32(2);
  if (end === header || end > bytes.length) return raw("malformed");
  const encoded = bytes.subarray(header, end);
  const start =
    header + jpegPrefixBytes(encoded, code === 6 ? version : undefined);
  const image = bytes.subarray(start, end);
  const format = imageFormat(image, version);
  if (!format || (code === 6 && format !== "jpeg")) return raw("unsupported");
  if (end < bytes.length && format !== "jpeg") return raw("malformed");
  const size = imageSize(image, format);
  if (!size) return raw("malformed");
  const { strayMarkersAt, hasTables, ...dimensions } = size;
  const shared = code === 6 && typeof tables !== "string" ? tables : undefined;
  if (code === 6 && !shared) {
    if (tables === "malformed") return raw("malformed");
    if (!hasTables)
      return raw(tables === "missing" ? "unsupported" : "malformed");
  }
  const parts: Buffer[] = shared ? [shared] : [];
  if (strayMarkersAt !== undefined) {
    parts.push(
      image.subarray(shared ? 2 : 0, strayMarkersAt),
      image.subarray(strayMarkersAt + jpegMarkerPairBytes),
    );
  } else if (shared) parts.push(image.subarray(2));
  let output = image;
  if (parts.length) {
    const length = parts.reduce((total, part) => total + part.length, 0);
    try {
      reserve(budgets.output, length, mediaLimit);
    } catch (cause) {
      return raw("limited", stoppedBy(cause, budgets));
    }
    output = Buffer.concat(parts, length);
  }
  return {
    bytes: output,
    metadata: {
      ...metadata,
      ...dimensions,
      normalized_payload_offset: payloadOffset + start,
      ...(strayMarkersAt === undefined
        ? {}
        : {
            normalized_removed_markers_offset:
              payloadOffset + start + strayMarkersAt,
          }),
      conversion: shared ? "jpeg" : "embedded",
      image_format: format,
    },
    ...((code === 35 || code === 90) && end < bytes.length
      ? {
          alpha: {
            bytes: bytes.subarray(end),
            metadata: {
              kind: "swf-image-alpha",
              encoding: "zlib",
              tag_code: code,
              character_id,
              normalized_tag_offset: tagOffset,
              normalized_payload_offset: payloadOffset + end,
              ...dimensions,
            },
          },
        }
      : {}),
  };
};
