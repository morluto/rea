import {
  ANALYSIS_VIEW_PAGE_BYTES,
  invalidAnalysisView,
} from "./analysisViewErrors.js";
import type { AnalysisError } from "../analysisErrorBase.js";
import type { BoundedList } from "../boundedList.js";
import { excerptEnd } from "../excerpt.js";
import { jsonStringCharacterByteLength } from "../jsonStringByteLength.js";
import type { JsonValue } from "../jsonValue.js";
import { ok, type Result } from "../result.js";
import { z } from "zod";
import { splitsSurrogatePair } from "../../kernel/hasUnpairedSurrogate.js";
import {
  pageViewCoverage,
  type AnalysisViewCoverage,
} from "./analysisViewCoverage.js";
import {
  viewPageBytesWithDigest,
  WIDEST_VIEW_PAGE_COVERAGE,
} from "./analysisViewPageBudget.js";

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

/** Point to parent Evidence when a summary only includes part of a collection. */
export const omissionNotice = (
  { items, omitted }: BoundedList<unknown>,
  subject: string,
  evidenceId: string,
  verb: "lists" | "omits" = "lists",
): string[] => {
  if (omitted <= 0) return [];
  const count = verb === "lists" ? items.length : omitted;
  return [
    `The summary ${verb} ${String(count)} of ${String(items.length + omitted)} ${subject}; inspect parent Evidence ${evidenceId} for the rest.`,
  ];
};

/** Exact text pages use UTF-16 code-unit offsets without splitting surrogate pairs. */
export const analysisTextPageItemSchema = z.strictObject({
  text: z.string(),
  unit: z.literal("utf16-code-units"),
});

type AnalysisTextPageResult = Result<
  {
    readonly item: Readonly<z.output<typeof analysisTextPageItemSchema>>;
    readonly coverage: AnalysisViewCoverage;
  },
  AnalysisError
>;

const projectAnalysisTextRange = (
  body: string,
  { offset, limit }: { readonly offset: number; readonly limit: number },
  label: string,
  selectEnd: (start: number, maxEnd: number) => number,
): AnalysisTextPageResult => {
  const start = Math.min(offset, body.length);
  if (splitsSurrogatePair(body, start))
    return invalidAnalysisView(
      `${label} offset splits a UTF-16 surrogate pair.`,
    );
  const maxEnd = Math.min(start + limit, body.length);
  const end = selectEnd(start, maxEnd);
  if (end === start && start < body.length)
    return invalidAnalysisView(
      `Increase ${label.toLowerCase()} limit to include the next complete Unicode character.`,
    );
  return ok({
    item: { text: body.slice(start, end), unit: "utf16-code-units" },
    coverage: pageViewCoverage(start, end - start, body.length),
  });
};

/** Slice text by UTF-16 code units without losing a partial Unicode character. */
export const analysisTextPage = (
  body: string,
  offset: number,
  limit: number,
  label = "Pseudocode",
): AnalysisTextPageResult =>
  projectAnalysisTextRange(body, { offset, limit }, label, (start, maxEnd) =>
    maxEnd > start && splitsSurrogatePair(body, maxEnd) ? maxEnd - 1 : maxEnd,
  );

/**
 * Slice text up to both the code-unit limit and ANALYSIS_VIEW_PAGE_BYTES for
 * the caller's envelope, keeping complete characters and advancing at least
 * one complete character when the envelope itself leaves no budget.
 */
export const byteBoundedAnalysisTextPage = (
  body: string,
  page: { readonly offset: number; readonly limit: number },
  envelope: JsonValue,
  label = "Pseudocode",
): AnalysisTextPageResult => {
  const remainingBytes = Math.max(
    0,
    ANALYSIS_VIEW_PAGE_BYTES - viewPageBytesWithDigest(envelope),
  );
  return projectAnalysisTextRange(body, page, label, (start, maxEnd) => {
    let end = start;
    let bytes = 0;
    while (end < maxEnd) {
      const charBytes = jsonStringCharacterByteLength(body, end);
      const step = charBytes === 4 ? 2 : 1;
      if (end + step > maxEnd) break;
      if (bytes + charBytes > remainingBytes) {
        if (end === start) end += step;
        break;
      }
      bytes += charBytes;
      end += step;
    }
    return end;
  });
};

/** Project a byte-bounded text view whose result matches `{ ...base, item, coverage }`. */
export const byteBoundedTextItemView = <
  Base extends {
    readonly view: { readonly offset: number; readonly limit: number };
  },
>(
  body: string,
  base: Base,
  label = "Pseudocode",
): Result<
  Base & {
    readonly item: Readonly<z.output<typeof analysisTextPageItemSchema>>;
    readonly coverage: AnalysisViewCoverage;
  },
  AnalysisError
> => {
  const page = byteBoundedAnalysisTextPage(
    body,
    base.view,
    {
      ...base,
      item: { text: "", unit: "utf16-code-units" as const },
      coverage: WIDEST_VIEW_PAGE_COVERAGE,
    } as JsonValue,
    label,
  );
  return page.ok ? ok({ ...base, ...page.value }) : page;
};
