import { decodeStrictUtf8, type Utf8BomPolicy } from "./strictUtf8.js";
import { errorMessage } from "../kernel/errorMessage.js";
export type SafeJsonParseResult =
  | { readonly ok: true; readonly value: unknown }
  | { readonly ok: false; readonly error: string; readonly cause: unknown };

const failedParse = (cause: unknown) =>
  ({ ok: false, error: errorMessage(cause), cause }) as const;

export const safeParseUtf8Json = (
  bytes: Uint8Array,
  bom: Utf8BomPolicy = "preserve",
): SafeJsonParseResult => {
  let text: string;
  try {
    text = decodeStrictUtf8(bytes, bom);
  } catch (cause: unknown) {
    return failedParse(cause);
  }
  return safeParseJson(text);
};

export const safeParseBase64UrlJson = (token: string): SafeJsonParseResult => {
  const bytes = Buffer.from(token, "base64url");
  if (bytes.toString("base64url") !== token)
    return failedParse(new SyntaxError("Expected unpadded base64url"));
  return safeParseUtf8Json(bytes);
};

export const safeParseJson = (
  value: string,
  reviver?: (
    key: string,
    value: unknown,
    context?: { readonly source?: string },
  ) => unknown,
): SafeJsonParseResult => {
  try {
    return { ok: true, value: JSON.parse(value, reviver) as unknown };
  } catch (cause: unknown) {
    return failedParse(cause);
  }
};
