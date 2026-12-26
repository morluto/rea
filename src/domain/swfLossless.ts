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
      if (!withAlpha) {
        for (let c = 0; c < 3; c++) rows[at++] = pixels[input++]!;
        continue;
      }
      const alpha = pixels[input++]!;
      for (let c = 0; c < 3; c++) {
        const value = pixels[input++]!;
        if (value > alpha) return false;
        rows[at++] = straight(value, alpha);
      }
      rows[at++] = alpha;
    }
  }
  return true;
};

const packedLayout = (width: number, height: number) => {
  const rowBytes = Math.ceil(width / 2) * 4;
  const expand = (bits: number) => Math.round((bits * 255) / 31);
  return {
    decodedBytes: rowBytes * height,
    writeRows(pixels: Buffer, rows: Buffer, stride: number) {
      const reader = new BinaryReader(pixels, false, "swf");
      for (let y = 0; y < height; y++) {
        let out = y * stride + 1;
        for (let x = 0; x < width; x++) {
          const pixel = reader.u16(y * rowBytes + 2 * x);
          if (pixel & 0x8000) return false;
          rows[out++] = expand(pixel >>> 10);
          rows[out++] = expand((pixel >>> 5) & 31);
          rows[out++] = expand(pixel & 31);
        }
      }
      return true;
    },
  };
};

const indexedLayout = (
  colors: number,
  width: number,
  height: number,
  channels: 3 | 4,
) => {
  const tableBytes = colors * channels;
  const rowBytes = Math.ceil(width / 4) * 4;
  return {
    decodedBytes: tableBytes + rowBytes * height,
    writeRows(pixels: Buffer, rows: Buffer, stride: number) {
      if (channels === 4) {
        for (let i = 0; i < tableBytes; i += 4) {
          const alpha = pixels[i + 3]!;
          for (let c = 0; c < 3; c++) {
            const sample = pixels[i + c]!;
            if (sample > alpha) return false;
            pixels[i + c] = straight(sample, alpha);
          }
        }
      }
      for (let y = 0; y < height; y++) {
        const start = tableBytes + y * rowBytes;
        let out = y * stride + 1;
        for (let x = 0; x < width; x++) {
          const index = pixels[start + x]!;
          if (index >= colors) return false;
          const color = index * channels;
          for (let c = 0; c < channels; c++) rows[out++] = pixels[color + c]!;
        }
      }
      return true;
    },
  };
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
  const header = format === 3 ? 8 : 7;
  if (!character_id || !width || !height || bytes.length <= header)
    return { bytes, metadata: { ...metadata, conversion: "malformed" } };
  if (format !== 5 && format !== 3 && !(code === 20 && format === 4))
    return { bytes, metadata: { ...metadata, conversion: "unsupported" } };
  const withAlpha = code === 36;
  const channels = withAlpha ? 4 : 3;
  const layout =
    format === 3
      ? indexedLayout(bytes[7]! + 1, width, height, channels)
      : format === 4
        ? packedLayout(width, height)
        : {
            decodedBytes: width * height * channels,
            writeRows: (pixels: Buffer, rows: Buffer, stride: number) =>
              writeDirect(pixels, rows, stride, withAlpha),
          };
  const output = decodeSwfBitmap(
    { data: bytes.subarray(header), width, height, channels, ...layout },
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
      normalized_payload_offset: payloadOffset + header,
    },
  };
};
