import { BinaryReader } from "./binaryContainer.js";
import { decodeSwfBitmap } from "./swfBitmap.js";
import type { SwfImage } from "./swfImage.js";
import type { SwfMediaBudgets } from "./swfMedia.js";

export interface SwfLosslessRecord {
  readonly code: 20 | 36;
  readonly tagOffset: number;
  readonly payloadOffset: number;
  readonly bytes: Buffer;
}

const straight = (value: number, alpha: number) =>
  alpha === 0 ? 0 : Math.round((value * 255) / alpha);

const writeDirect = (
  pixels: Buffer,
  rows: Buffer,
  stride: number,
  withAlpha: boolean,
) => {
  let input = 0;
  for (let start = 0; start < rows.length; start += stride) {
    let at = start + 1;
    while (at < start + stride) {
      const prefix = pixels[input++]!;
      if (!withAlpha && prefix !== 0) return false;
      const alpha = withAlpha ? prefix : 255;
      for (let c = 0; c < 3; c++) {
        const value = pixels[input++]!;
        if (value > alpha) return false;
        rows[at++] = straight(value, alpha);
      }
      if (withAlpha) rows[at++] = alpha;
    }
  }
  return true;
};

export const exportSwfLossless = (
  { code, bytes, tagOffset, payloadOffset }: SwfLosslessRecord,
  budgets: SwfMediaBudgets,
): SwfImage => {
  const reader = new BinaryReader(bytes, true, "swf");
  const character_id = bytes.length < 2 ? null : reader.u16(0) || null;
  const format = bytes[2];
  const width = bytes.length < 5 ? null : reader.u16(3) || null;
  const height = bytes.length < 7 ? null : reader.u16(5) || null;
  const metadata = {
    kind: "swf-image",
    tag_code: code,
    character_id,
    width,
    height,
    normalized_tag_offset: tagOffset,
    normalized_payload_offset: payloadOffset,
    ...(format === undefined ? {} : { bitmap_format: format }),
    image_format: null,
  } as const;
  if (!character_id || !width || !height || bytes.length === 7)
    return { bytes, metadata: { ...metadata, conversion: "malformed" } };
  if (format !== 5)
    return { bytes, metadata: { ...metadata, conversion: "unsupported" } };
  const withAlpha = code === 36;
  const output = decodeSwfBitmap(
    {
      data: bytes.subarray(7),
      width,
      height,
      decodedBytes: width * height * 4,
      channels: withAlpha ? 4 : 3,
      writeRows: (pixels, rows, stride) =>
        writeDirect(pixels, rows, stride, withAlpha),
    },
    budgets,
  );
  if (output.conversion !== "png")
    return { bytes, metadata: { ...metadata, ...output } };
  return {
    bytes: output.bytes,
    metadata: {
      ...metadata,
      conversion: "png",
      image_format: "png",
      normalized_payload_offset: payloadOffset + 7,
    },
  };
};
