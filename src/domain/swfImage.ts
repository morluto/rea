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
const strayMarkers = Buffer.from("ffd9ffd8", "hex");
const strayJpegPrefix = Buffer.from("ffd9ffd8ffd8", "hex");

const jpegDimensions = (bytes: Buffer) => {
  const reader = new BinaryReader(bytes, false, "swf");
  if (bytes.length < 4 || reader.u16(bytes.length - 2) !== 0xffd9) return;
  let at = 2;
  let frame: { width: number; height: number } | undefined;
  let strayMarkersAt: number | undefined;
  while (at < bytes.length - 2) {
    if (bytes[at++] !== 0xff) return;
    while (bytes[at] === 0xff) at++;
    if (at + 3 > bytes.length - 2) return;
    const marker = bytes[at++]!;
    if (
      !frame &&
      strayMarkersAt === undefined &&
      bytes.subarray(at - 2, at + 2).equals(strayMarkers)
    ) {
      strayMarkersAt = at - 2;
      at += 2;
      continue;
    }
    if (!marker || (marker >= 0xd0 && marker <= 0xd9)) return;
    const size = reader.u16(at);
    if (size < 2 || at + size > bytes.length - 2) return;
    if (marker === 0xda) {
      if (
        size < 8 ||
        size !== 6 + 2 * bytes[at + 2]! ||
        at + size === bytes.length - 2
      )
        return;
      return (
        frame && {
          ...frame,
          ...(strayMarkersAt === undefined ? {} : { strayMarkersAt }),
        }
      );
    }
    if (
      marker >= 0xc0 &&
      marker <= 0xcf &&
      marker !== 0xc4 &&
      marker !== 0xc8 &&
      marker !== 0xcc
    ) {
      if (frame || size < 11 || size !== 8 + 3 * bytes[at + 7]!) return;
      const height = reader.u16(at + 3);
      const width = reader.u16(at + 5);
      if (!width || !height) return;
      frame = { width, height };
    }
    at += size;
  }
  return;
};

const imageSize = (
  bytes: Buffer,
  format: NonNullable<SwfImageMetadata["image_format"]>,
):
  | { width: number; height: number; strayMarkersAt?: number }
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
  readonly code: 21 | 35 | 90;
  readonly bytes: Buffer;
  readonly tagOffset: number;
  readonly payloadOffset: number;
}

export const readSwfImage = (
  { code, bytes, tagOffset, payloadOffset }: SwfImageRecord,
  version: number,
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
  const header = code === 21 ? 2 : code === 35 ? 6 : 8;
  if (!character_id || bytes.length <= header) return raw("malformed");
  const end = code === 21 ? bytes.length : header + reader.u32(2);
  if (end === header || end > bytes.length) return raw("malformed");
  const encoded = bytes.subarray(header, end);
  const start = encoded
    .subarray(0, strayJpegPrefix.length)
    .equals(strayJpegPrefix)
    ? header + strayMarkers.length
    : header;
  const image = bytes.subarray(start, end);
  const format = imageFormat(image, version);
  if (!format) return raw("unsupported");
  if (end < bytes.length && format !== "jpeg") return raw("malformed");
  const size = imageSize(image, format);
  if (!size) return raw("malformed");
  const { strayMarkersAt, ...dimensions } = size;
  let output = image;
  if (strayMarkersAt !== undefined) {
    const length = image.length - strayMarkers.length;
    try {
      reserve(budgets.output, length, mediaLimit);
    } catch (cause) {
      return raw("limited", stoppedBy(cause, budgets));
    }
    output = Buffer.concat(
      [
        image.subarray(0, strayMarkersAt),
        image.subarray(strayMarkersAt + strayMarkers.length),
      ],
      length,
    );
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
      conversion: "embedded",
      image_format: format,
    },
    ...(code !== 21 && end < bytes.length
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
