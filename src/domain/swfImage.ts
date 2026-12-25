import { BinaryReader } from "./binaryContainer.js";
import type { SwfImageMetadata } from "./formatMetadata/swfMetadata.js";
import { hasPngSignature, readPngHeaderDimensions } from "./pngHeader.js";

export interface SwfImage {
  readonly metadata: SwfImageMetadata;
  readonly bytes: Buffer;
}

const endPng = Buffer.from("0000000049454e44ae426082", "hex");
const gif = Buffer.from("GIF89a");
const legacyPrefix = Buffer.from("ffd9ffd8ffd8", "hex");

const jpegDimensions = (bytes: Buffer) => {
  const reader = new BinaryReader(bytes, false, "swf");
  if (bytes.length < 4 || reader.u16(bytes.length - 2) !== 0xffd9) return;
  let at = 2;
  let frame: { width: number; height: number } | undefined;
  while (at < bytes.length - 2) {
    if (bytes[at++] !== 0xff) return;
    while (bytes[at] === 0xff) at++;
    if (at + 3 > bytes.length - 2) return;
    const marker = bytes[at++]!;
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
      return frame;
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
) => {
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
export const readSwfImage = (
  bytes: Buffer,
  tagOffset: number,
  payloadOffset: number,
  version: number,
): SwfImage => {
  const character_id =
    bytes.length < 2
      ? null
      : new BinaryReader(bytes, true, "swf").u16(0) || null;
  const metadata = {
    kind: "swf-image",
    tag_code: 21,
    character_id,
    normalized_tag_offset: tagOffset,
    normalized_payload_offset: payloadOffset,
  } as const;
  const raw = (conversion: "malformed" | "unsupported"): SwfImage => ({
    bytes,
    metadata: {
      ...metadata,
      conversion,
      image_format: null,
      width: null,
      height: null,
    },
  });
  if (!character_id || bytes.length === 2) return raw("malformed");
  const start =
    version < 8 &&
    bytes.subarray(2, 2 + legacyPrefix.length).equals(legacyPrefix)
      ? 6
      : 2;
  const image = bytes.subarray(start);
  const format = imageFormat(image, version);
  if (!format) return raw("unsupported");
  const dimensions = imageSize(image, format);
  if (!dimensions) return raw("malformed");
  return {
    bytes: image,
    metadata: {
      ...metadata,
      ...dimensions,
      normalized_payload_offset: payloadOffset + start,
      conversion: "embedded",
      image_format: format,
    },
  };
};
