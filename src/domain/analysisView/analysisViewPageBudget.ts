import type { JsonValue } from "../jsonValue.js";
import { jsonValueByteLength } from "../jsonValueByteLength.js";
import { ANALYSIS_VIEW_PAGE_BYTES } from "./analysisViewErrors.js";

// Sealing adds a comma and the digest member to an existing object.
// The standalone measurement includes two braces instead of that comma.
const DIGEST_BYTES = jsonValueByteLength({ view_digest: "0".repeat(64) }) - 1;
export const VIEW_PROJECTION_BYTES = ANALYSIS_VIEW_PAGE_BYTES - DIGEST_BYTES;

/** Measure a nonempty page envelope with its eventual digest, up to the page budget. */
export const viewPageBytesWithDigest = (
  envelope: JsonValue,
  maxBytes = ANALYSIS_VIEW_PAGE_BYTES,
): number =>
  DIGEST_BYTES + jsonValueByteLength(envelope, maxBytes - DIGEST_BYTES);

/** Empty and single-row fallback pages must fit the allowance before adding rows. */
export const fallbackEnvelopeTooLarge = (
  rowCount: number,
  envelope: object,
  coverage: unknown,
): boolean =>
  rowCount <= 1 &&
  viewPageBytesWithDigest({ ...envelope, coverage } as JsonValue) >
    ANALYSIS_VIEW_PAGE_BYTES;

export interface RowByteBudget {
  readonly envelopeFits: boolean;
  readonly canAdmitMore: () => boolean;
  readonly admit: (row: JsonValue) => boolean;
}

/** Own row sizing while each page contract decides how to deliver an oversized first row. */
export const createRowByteBudget = (
  envelope: JsonValue,
  oversizedFirstRow: "reject" | "retain",
): RowByteBudget => {
  let bytes = viewPageBytesWithDigest(envelope);
  const envelopeFits = bytes <= ANALYSIS_VIEW_PAGE_BYTES;
  let count = 0;
  let full = false;
  return {
    envelopeFits,
    canAdmitMore: () => !full,
    admit: (row) => {
      if (full) return false;
      const remaining = Math.max(0, ANALYSIS_VIEW_PAGE_BYTES - bytes);
      const size = jsonValueByteLength(row, remaining) + Number(count > 0);
      if (bytes + size > ANALYSIS_VIEW_PAGE_BYTES) {
        full = true;
        if (count === 0 && oversizedFirstRow === "retain") {
          count = 1;
          return true;
        }
        return false;
      }
      bytes += size;
      count += 1;
      return true;
    },
  };
};

/** Reserve the longest coverage status and counters while measuring an unfinished page. */
export const WIDEST_VIEW_PAGE_COVERAGE = {
  status: "complete-within-view",
  examined: Number.MAX_SAFE_INTEGER,
  total: Number.MAX_SAFE_INTEGER,
  next_offset: Number.MAX_SAFE_INTEGER,
  exhausted: false,
} as const;
