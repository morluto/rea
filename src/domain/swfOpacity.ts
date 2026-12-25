import { inflateSync } from "node:zlib";
import { nodeCodecResult } from "../kernel/nodeCodecResult.js";
import { systemCodeFromError } from "../kernel/reportedSystemCode.js";
import { encodePng } from "./pngEncoder.js";
import type { SwfImage } from "./swfImage.js";
import {
  conversionLimit,
  mediaLimit,
  reserve,
  stoppedBy,
  type SwfMediaBudgets,
} from "./swfMedia.js";

const inflateOpacity = (bytes: Buffer, expected: number) => {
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

export const exportSwfOpacity = (
  image: SwfImage,
  budgets: SwfMediaBudgets,
): SwfImage => {
  const { alpha } = image;
  if (!alpha) return image;
  const { bytes, metadata } = alpha;
  const { width, height } = metadata;
  const charge = (amount: number) =>
    reserve(budgets.output, amount, mediaLimit);
  try {
    const size = width * height;
    charge(size);
    const pixels = inflateOpacity(bytes, size);
    if (!pixels)
      return {
        ...image,
        alpha: { bytes, metadata: { ...metadata, conversion: "malformed" } },
      };
    const stride = width + 1;
    charge(stride * height);
    const rows = Buffer.alloc(stride * height);
    for (let row = 0; row < height; row++)
      pixels.copy(rows, row * stride + 1, row * width, (row + 1) * width);
    const png = encodePng(width, height, 0, rows, {
      budget: budgets.output,
      exhausted: (size) => conversionLimit(budgets.output, size),
    });
    const source = { ...metadata, conversion: "png" } as const;
    return {
      ...image,
      alpha: { bytes, metadata: source },
      alphaPng: { bytes: png, metadata: { ...source, encoding: "png" } },
    };
  } catch (cause) {
    return {
      ...image,
      alpha: {
        bytes,
        metadata: {
          ...metadata,
          conversion: "limited",
          conversion_limits: stoppedBy(cause, budgets),
        },
      },
    };
  }
};
