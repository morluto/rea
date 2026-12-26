import { inflateSync } from "node:zlib";
import { nodeCodecResult } from "../kernel/nodeCodecResult.js";
import { systemCodeFromError } from "../kernel/reportedSystemCode.js";
import { encodePng } from "./pngEncoder.js";
import {
  conversionLimit,
  mediaLimit,
  reserve,
  stoppedBy,
  type SwfMediaBudgets,
} from "./swfMedia.js";

const inflatePixels = (bytes: Buffer, expected: number) => {
  try {
    const { buffer, consumedBytes } = nodeCodecResult(
      inflateSync(bytes, { info: true, maxOutputLength: expected }),
    );
    return buffer.length === expected && consumedBytes === bytes.length
      ? buffer
      : undefined;
  } catch (cause) {
    switch (systemCodeFromError(cause)) {
      case "Z_BUF_ERROR":
      case "Z_DATA_ERROR":
      case "Z_NEED_DICT":
      case "ERR_BUFFER_TOO_LARGE":
        return;
      default:
        throw cause;
    }
  }
};

interface SwfBitmap {
  readonly data: Buffer;
  readonly width: number;
  readonly height: number;
  readonly decodedBytes: number;
  readonly channels: 1 | 3 | 4;
  writeRows(pixels: Buffer, rows: Buffer, stride: number): boolean;
}

export const decodeSwfBitmap = (
  bitmap: SwfBitmap,
  budgets: SwfMediaBudgets,
) => {
  const { data, width, height, decodedBytes, channels } = bitmap;
  const charge = (amount: number) =>
    reserve(budgets.output, amount, mediaLimit);
  try {
    charge(decodedBytes);
    const pixels = inflatePixels(data, decodedBytes);
    if (!pixels) return { conversion: "malformed" } as const;
    const stride = width * channels + 1;
    charge(stride * height);
    const rows = Buffer.alloc(stride * height);
    if (!bitmap.writeRows(pixels, rows, stride))
      return { conversion: "malformed" } as const;
    const colorType = channels === 1 ? 0 : channels === 3 ? 2 : 6;
    return {
      conversion: "png",
      bytes: encodePng(width, height, colorType, rows, {
        budget: budgets.output,
        exhausted: (size) => conversionLimit(budgets.output, size),
      }),
    } as const;
  } catch (cause) {
    return {
      conversion: "limited",
      conversion_limits: stoppedBy(cause, budgets),
    } as const;
  }
};
