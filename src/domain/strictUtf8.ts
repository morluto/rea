import { isUtf8 } from "node:buffer";

export type Utf8BomPolicy = "preserve" | "strip-signature";

export const strictUtf8Decoder = (bom: Utf8BomPolicy): TextDecoder =>
  new TextDecoder("utf-8", { fatal: true, ignoreBOM: bom === "preserve" });

const preserving = strictUtf8Decoder("preserve");
const stripping = strictUtf8Decoder("strip-signature");

export const decodeStrictUtf8 = (
  bytes: Uint8Array,
  bom: Utf8BomPolicy,
): string => (bom === "preserve" ? preserving : stripping).decode(bytes);

export const decodeUtf8PreservingBomOrNull = (
  bytes: Uint8Array,
): string | null => {
  try {
    return decodeStrictUtf8(bytes, "preserve");
  } catch {
    return null;
  }
};

export const isStrictUtf8 = (bytes: Uint8Array): boolean => isUtf8(bytes);
