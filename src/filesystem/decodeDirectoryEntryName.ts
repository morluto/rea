import { isStrictUtf8 } from "../domain/strictUtf8.js";

export type DirectoryEntryName =
  | { readonly kind: "decoded"; readonly name: string }
  | { readonly kind: "unrepresentable"; readonly rawHex: string };

export const decodeDirectoryEntryName = (
  raw: string | Buffer,
): DirectoryEntryName => {
  if (typeof raw === "string") return { kind: "decoded", name: raw };
  return isStrictUtf8(raw)
    ? { kind: "decoded", name: raw.toString("utf8") }
    : { kind: "unrepresentable", rawHex: raw.toString("hex") };
};
