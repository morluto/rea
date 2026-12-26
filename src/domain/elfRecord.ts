import { err } from "./result.js";
import type { TruncatedExtent } from "./targetFailure.js";

export const truncatedElfRecord = (message: string, extent: TruncatedExtent) =>
  err({ kind: "truncated" as const, message, extent });
