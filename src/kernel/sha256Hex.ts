import { createHash } from "node:crypto";

export const sha256Hex = (
  data: string | NodeJS.ArrayBufferView,
  encoding?: BufferEncoding,
): string =>
  (typeof data === "string" && encoding !== undefined
    ? createHash("sha256").update(data, encoding)
    : createHash("sha256").update(data)
  ).digest("hex");
