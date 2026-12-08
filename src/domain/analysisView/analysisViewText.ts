import { invalidAnalysisView } from "./analysisViewErrors.js";
import type { AnalysisError } from "../analysisErrorBase.js";
import { excerptEnd } from "../excerpt.js";
import { ok, type Result } from "../result.js";
import { z } from "zod";
import {
  pageViewCoverage,
  type AnalysisViewCoverage,
} from "./analysisViewCoverage.js";

/** Clip listed summary text and record when any field exceeds its limit. */
export const createSummaryTextBound = (maximum: number) => {
  let truncated = false;
  function clip(value: string, limit?: number): string;
  function clip(value: string | null, limit?: number): string | null;
  function clip(value: string | null, limit = maximum): string | null {
    if (value === null || value.length <= limit) return value;
    truncated = true;
    return value.slice(0, excerptEnd(value, limit));
  }
  return {
    clip,
    truncationNotice(evidenceId: string, subject = "A name"): string[] {
      return truncated
        ? [
            `${subject} was truncated to fit the summary view; inspect parent Evidence ${evidenceId} for the complete value.`,
          ]
        : [];
    },
    get truncated() {
      return truncated;
    },
  };
};

/** Exact text pages use UTF-16 code-unit offsets without splitting surrogate pairs. */
export const analysisTextPageItemSchema = z.strictObject({
  text: z.string(),
  unit: z.literal("utf16-code-units"),
});

/** Slice text by UTF-16 code units without losing a partial Unicode character. */
export const analysisTextPage = (
  body: string,
  offset: number,
  limit: number,
  label = "Pseudocode",
): Result<
  {
    readonly item: Readonly<z.output<typeof analysisTextPageItemSchema>>;
    readonly coverage: AnalysisViewCoverage;
  },
  AnalysisError
> => {
  const start = Math.min(offset, body.length);
  const high = (n: number) => n >= 0xd800 && n <= 0xdbff;
  const low = (n: number) => n >= 0xdc00 && n <= 0xdfff;
  const splitsPair = (index: number) =>
    index > 0 &&
    index < body.length &&
    high(body.charCodeAt(index - 1)) &&
    low(body.charCodeAt(index));
  if (splitsPair(start))
    return invalidAnalysisView(
      `${label} offset splits a UTF-16 surrogate pair.`,
    );
  let end = Math.min(start + limit, body.length);
  if (end > start && splitsPair(end)) end--;
  if (end === start && start < body.length)
    return invalidAnalysisView(
      `Increase ${label.toLowerCase()} limit to include the next complete Unicode character.`,
    );
  return ok({
    item: { text: body.slice(start, end), unit: "utf16-code-units" },
    coverage: pageViewCoverage(start, end - start, body.length),
  });
};
