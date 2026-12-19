import { decodeStrictUtf8 } from "./strictUtf8.js";
import { errorMessage } from "../kernel/errorMessage.js";
export type SafeJsonParseResult =
  | { readonly ok: true; readonly value: unknown }
  | { readonly ok: false; readonly error: string; readonly cause: unknown };

const failedParse = (cause: unknown) =>
  ({ ok: false, error: errorMessage(cause), cause }) as const;

export const safeParseUtf8Json = (bytes: Uint8Array): SafeJsonParseResult => {
  let text: string;
  try {
    text = decodeStrictUtf8(bytes, "preserve");
  } catch (cause: unknown) {
    return failedParse(cause);
  }
  return safeParseJson(text);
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
