import { splitsSurrogatePair } from "../kernel/hasUnpairedSurrogate.js";

export const jsonControlEscapeLength = (unit: number): number =>
  unit === 0x08 ||
  unit === 0x09 ||
  unit === 0x0a ||
  unit === 0x0c ||
  unit === 0x0d
    ? 2
    : 6;

// Escapes and surrogates require more than a raw prefix measurement.
const JSON_ESCAPE_OR_SURROGATE = /["\\\u0000-\u001f\ud800-\udfff]/;

export const jsonEscapeOrSurrogateIndex = (value: string): number => {
  const index = value.search(JSON_ESCAPE_OR_SURROGATE);
  return index === -1 ? value.length : index;
};

export const jsonStringCharacterByteLength = (
  value: string,
  index: number,
): number => {
  const unit = value.charCodeAt(index);
  if (unit === 0x22 || unit === 0x5c) return 2;
  if (unit < 0x20) return jsonControlEscapeLength(unit);
  if (unit < 0x80) return 1;
  if (unit < 0x800) return 2;
  if (unit >= 0xd800 && unit <= 0xdfff)
    return splitsSurrogatePair(value, index + 1) ? 4 : 6;
  return 3;
};

export const jsonStringByteLength = (
  value: string,
  budget = Number.POSITIVE_INFINITY,
): number => {
  let index = 0;
  let bytes = 2;
  if (value.length >= 1024 && value.length + 2 <= budget) {
    const prefixEnd = jsonEscapeOrSurrogateIndex(value);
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
