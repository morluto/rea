import { decodeLimit } from "../../domain/parseFailure.js";

export const APPLE_IPS_FORMAT = "apple-ips";

export type AppleIpsSelectedBoundary =
  | "threads"
  | "frames"
  | "images"
  | "registers"
  | "integer_text";

export type AppleIpsFixedBoundary =
  | "termination_reasons"
  | "unlisted_keys"
  | "nesting";

export const appleIpsLimit = (
  name: AppleIpsSelectedBoundary | AppleIpsFixedBoundary,
  maximum: number,
  detail: string,
) => decodeLimit(APPLE_IPS_FORMAT, detail, { name, maximum });
