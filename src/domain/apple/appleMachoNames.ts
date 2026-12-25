import { decodeUtf8PreservingBomOrNull } from "../strictUtf8.js";
export type MachoName = string | { readonly bytes_base64: string };

export const decodeMachoName = (bytes: Buffer): MachoName =>
  decodeUtf8PreservingBomOrNull(bytes) ?? {
    bytes_base64: bytes.toString("base64"),
  };

export const decodeMachoFixedName = (bytes: Buffer): string => {
  const nul = bytes.indexOf(0);
  return bytes.subarray(0, nul < 0 ? bytes.length : nul).toString("latin1");
};
