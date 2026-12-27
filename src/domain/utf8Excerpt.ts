import { excerptText, type ExcerptText } from "./excerpt.js";

export const utf8TailExcerpt = (
  text: string,
  maximumBytes: number,
): {
  readonly text: ExcerptText;
  readonly bytes: number;
  readonly truncated: boolean;
} => {
  if (!(maximumBytes > 0))
    return { text: excerptText(""), bytes: 0, truncated: text.length > 0 };
  const candidateStart = Math.max(0, text.length - Math.ceil(maximumBytes) - 1);
  const encoded = Buffer.from(text.slice(candidateStart), "utf8");
  if (candidateStart === 0 && encoded.byteLength <= maximumBytes)
    return {
      text: excerptText(text),
      bytes: encoded.byteLength,
      truncated: false,
    };
  let start = Math.max(
    0,
    encoded.byteLength - Math.max(0, Math.floor(maximumBytes)),
  );
  while (start < encoded.byteLength && ((encoded[start] ?? 0) & 0xc0) === 0x80)
    start += 1;
  const tail = encoded.subarray(start);
  return {
    text: excerptText(tail.toString("utf8")),
    bytes: tail.byteLength,
    truncated: true,
  };
};
