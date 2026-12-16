import { excerptText, type ExcerptText } from "./excerpt.js";

export const utf8HeadExcerpt = (
  text: string,
  maximumBytes: number,
): {
  readonly text: ExcerptText;
  readonly bytes: number;
  readonly truncated: boolean;
} => {
  if (maximumBytes <= 0)
    return { text: excerptText(""), bytes: 0, truncated: text.length > 0 };
  if (text.length * 3 <= maximumBytes)
    return {
      text: excerptText(text),
      bytes: Buffer.byteLength(text, "utf8"),
      truncated: false,
    };
  const { read, written } = new TextEncoder().encodeInto(
    text,
    new Uint8Array(maximumBytes),
  );
  return {
    text: excerptText(text.slice(0, read)),
    bytes: written,
    truncated: read < text.length,
  };
};
