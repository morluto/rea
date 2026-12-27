import { decodeStrictUtf8 } from "../domain/strictUtf8.js";
export class EvmCarrierFailure extends Error {}

const asciiWhitespace = (code: number): boolean =>
  code === 0x20 || (code >= 0x09 && code <= 0x0d);

export const decodeEvmBytecodeCarrier = (
  bytes: Uint8Array,
  encoding: "raw" | "hex",
): Uint8Array => {
  if (encoding === "raw") return Uint8Array.from(bytes);
  let text: string;
  try {
    text = decodeStrictUtf8(bytes, "preserve");
  } catch (cause: unknown) {
    throw new EvmCarrierFailure("Hex carrier must be valid UTF-8.", { cause });
  }
  let start = 0;
  let end = text.length;
  while (start < end && asciiWhitespace(text.charCodeAt(start))) start += 1;
  while (end > start && asciiWhitespace(text.charCodeAt(end - 1))) end -= 1;
  const code = text.slice(start, end).replace(/^0x/i, "");
  if (!/^(?:[a-fA-F0-9]{2})*$/.test(code))
    throw new EvmCarrierFailure(
      "Hex carrier requires complete hexadecimal byte pairs, an optional 0x prefix and outer ASCII whitespace; interior separators are invalid.",
    );
  return Uint8Array.from(Buffer.from(code, "hex"));
};
