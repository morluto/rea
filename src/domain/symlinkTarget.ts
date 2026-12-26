import { isStrictUtf8 } from "./strictUtf8.js";

export const observedSymlinkTarget = (
  raw: Buffer,
): { text: string | null; hex: string } => {
  return {
    text: isStrictUtf8(raw) ? raw.toString("utf8") : null,
    hex: raw.toString("hex"),
  };
};
