import {
  isHighSurrogate,
  isLowSurrogate,
} from "../kernel/hasUnpairedSurrogate.js";

/** JSON escapes a control code unit using two or six ASCII characters. */
export const jsonControlEscapeLength = (unit: number): number =>
  unit === 0x08 ||
  unit === 0x09 ||
  unit === 0x0a ||
  unit === 0x0c ||
  unit === 0x0d
    ? 2
    : 6;

/**
 * JSON string-body bytes for the character at an in-range UTF-16 index.
 * A four-byte result identifies a valid pair and consumes two code units.
 */
export const jsonStringCharacterByteLength = (
  value: string,
  index: number,
): number => {
  const unit = value.charCodeAt(index);
  if (unit === 0x22 || unit === 0x5c) return 2;
  if (unit < 0x20) return jsonControlEscapeLength(unit);
  if (unit < 0x80) return 1;
  if (unit < 0x800) return 2;
  if (isHighSurrogate(unit))
    return isLowSurrogate(value.charCodeAt(index + 1)) ? 4 : 6;
  return isLowSurrogate(unit) ? 6 : 3;
};

/** UTF-8 JSON string bytes without serialization; above budget only establishes overflow. */
export const jsonStringByteLength = (
  value: string,
  budget = Number.POSITIVE_INFINITY,
): number => {
  // Unescaped text has its native UTF-8 length. Stop before surrogate code
  // units so the bounded loop continues to distinguish pairs from lone units.
  let index = 0;
  let bytes = 2;
  if (value.length >= 1024 && value.length + 2 <= budget) {
    const prefixEnd =
      /["\\\u0000-\u001f\ud800-\udfff]/.exec(value)?.index ?? value.length;
    const prefix =
      prefixEnd === value.length ? value : value.slice(0, prefixEnd);
    const prefixBytes = Buffer.byteLength(prefix, "utf8") + 2;
    if (prefixBytes <= budget) {
      index = prefixEnd;
      bytes = prefixBytes;
    }
  }
  for (; index < value.length && bytes <= budget; index++) {
    const charBytes = jsonStringCharacterByteLength(value, index);
    bytes += charBytes;
    if (charBytes === 4) index++;
  }
  return bytes;
};
