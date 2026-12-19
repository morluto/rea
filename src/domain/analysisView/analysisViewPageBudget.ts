import type { JsonValue } from "../jsonValue.js";
import {
  createJsonValueByteSizer,
  jsonValueByteLength,
} from "../jsonValueByteLength.js";
import { ANALYSIS_VIEW_PAGE_BYTES } from "./analysisViewErrors.js";

const DIGEST_BYTES = jsonValueByteLength({ view_digest: "0".repeat(64) }) - 1;
export const VIEW_PROJECTION_BYTES = ANALYSIS_VIEW_PAGE_BYTES - DIGEST_BYTES;

export const viewPageBytesWithDigest = (
  envelope: JsonValue,
  maxBytes = ANALYSIS_VIEW_PAGE_BYTES,
): number =>
  DIGEST_BYTES + jsonValueByteLength(envelope, maxBytes - DIGEST_BYTES);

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

export const createRowByteBudget = (
  envelope: JsonValue,
  oversizedFirstRow: "reject" | "retain",
): RowByteBudget => {
  let bytes = viewPageBytesWithDigest(envelope);
  const envelopeFits = bytes <= ANALYSIS_VIEW_PAGE_BYTES;
  let count = 0;
  let full = false;
  let sizeRow = jsonValueByteLength;
  return {
    envelopeFits,
    canAdmitMore: () => !full,
    admit: (row) => {
      if (full) return false;
      const remaining = Math.max(0, ANALYSIS_VIEW_PAGE_BYTES - bytes);
      if (count === 1) sizeRow = createJsonValueByteSizer();
      const size = sizeRow(row, remaining) + Number(count > 0);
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

export const WIDEST_VIEW_PAGE_COVERAGE = {
  status: "complete-within-view",
  examined: Number.MAX_SAFE_INTEGER,
  total: Number.MAX_SAFE_INTEGER,
  next_offset: Number.MAX_SAFE_INTEGER,
  exhausted: false,
} as const;
