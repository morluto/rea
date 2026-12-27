import type { SwfImage } from "./swfImage.js";
import { decodeSwfBitmap } from "./swfBitmap.js";
import type { SwfMediaBudgets } from "./swfMedia.js";

export const exportSwfOpacity = (
  image: SwfImage,
  budgets: SwfMediaBudgets,
): SwfImage => {
  const { alpha } = image;
  if (!alpha) return image;
  const { bytes, metadata } = alpha;
  const { width, height } = metadata;
  const output = decodeSwfBitmap(
    {
      data: bytes,
      width,
      height,
      decodedBytes: width * height,
      channels: 1,
      writeRows(pixels, rows, stride) {
        for (let row = 0; row < height; row++)
          pixels.copy(rows, row * stride + 1, row * width, (row + 1) * width);
        return true;
      },
    },
    budgets,
  );
  if (output.conversion !== "png")
    return { ...image, alpha: { bytes, metadata: { ...metadata, ...output } } };
  const source = { ...metadata, conversion: output.conversion };
  return {
    ...image,
    alpha: { bytes, metadata: source },
    alphaPng: { bytes: output.bytes, metadata: { ...source, encoding: "png" } },
  };
};
