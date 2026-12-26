import {
  SOURCE_MAP_FRAMING_PREFIX,
  sourceMapJsonText,
} from "./sourceMapEnvelope.js";
import { byteOrderMarkEncoding } from "./textByteOrderMark.js";

export const mayHaveSourceMapPrefix = (prefix: Buffer): boolean => {
  const encoding = byteOrderMarkEncoding(prefix);
  if (encoding === "utf-32") return true;
  try {
    const text = new TextDecoder(encoding ?? "utf-8", { fatal: true }).decode(
      prefix,
      { stream: true },
    );
    return mayHaveSourceMapText(text);
  } catch (cause) {
    if (!(cause instanceof TypeError)) throw cause;
    return !hasVisibleNonMapPrefix(
      new TextDecoder(encoding ?? "utf-8").decode(prefix),
    );
  }
};

export const mayHaveSourceMapText = (decoded: string): boolean => {
  const source = sourceMapJsonText(decoded);
  const text = source.trimStart();
  return (
    SOURCE_MAP_FRAMING_PREFIX.startsWith(source) ||
    text.length === 0 ||
    text.startsWith("{")
  );
};

export const hasVisibleNonMapPrefix = (text: string): boolean => {
  const envelope = text.startsWith(SOURCE_MAP_FRAMING_PREFIX);
  if (envelope && !/[\r\n]/u.test(text)) return false;
  const first = sourceMapJsonText(text).trimStart().charCodeAt(0);
  return (
    first >= 0x21 &&
    first <= 0x7e &&
    first !== 0x7b &&
    (envelope || first !== 0x29)
  );
};
