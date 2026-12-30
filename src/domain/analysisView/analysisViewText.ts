import {
  ANALYSIS_VIEW_PAGE_BYTES,
  invalidAnalysisView,
} from "./analysisViewErrors.js";
import type { AnalysisError } from "../analysisErrorBase.js";
import type { BoundedList } from "../boundedList.js";
import { excerptEnd } from "../excerpt.js";
import {
  JSON_STRING_CHUNK_CODE_UNITS,
  jsonStringCharacterByteLength,
} from "../jsonStringByteLength.js";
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

export const summaryTextTruncationNotice = (
  truncated: boolean,
  evidenceId: string,
  subject = "A name",
): string[] =>
  truncated
    ? [
        `${subject} was truncated to fit the summary view; inspect parent Evidence ${evidenceId} for the complete value.`,
      ]
    : [];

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
      return summaryTextTruncationNotice(truncated, evidenceId, subject);
    },
    get truncated() {
      return truncated;
    },
  };
};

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

type TextPageRange = { readonly offset: number; readonly limit: number };

const admitAnalysisTextRange = (
  body: string,
  { offset, limit }: TextPageRange,
  label: string,
): Result<
  { readonly start: number; readonly maxEnd: number },
  AnalysisError
> => {
  const start = Math.min(offset, body.length);
  if (splitsSurrogatePair(body, start))
    return invalidAnalysisView(
      `${label} offset splits a UTF-16 surrogate pair.`,
      "offset",
    );
  return ok({ start, maxEnd: Math.min(start + limit, body.length) });
};

const completeAnalysisTextPage = (
  body: string,
  start: number,
  end: number,
  label: string,
): AnalysisTextPageResult => {
  if (end === start && start < body.length)
    return invalidAnalysisView(
      `Increase ${label.toLowerCase()} limit to include the next complete Unicode character.`,
      "limit",
    );
  return ok({
    item: { text: body.slice(start, end), unit: "utf16-code-units" },
    coverage: pageViewCoverage(start, end - start, body.length),
  });
};

const completeTextEnd = (body: string, start: number, maxEnd: number): number =>
  maxEnd > start && splitsSurrogatePair(body, maxEnd) ? maxEnd - 1 : maxEnd;

export const analysisTextPage = (
  body: string,
  offset: number,
  limit: number,
  label = "Pseudocode",
): AnalysisTextPageResult => {
  const range = admitAnalysisTextRange(body, { offset, limit }, label);
  if (!range.ok) return range;
  const { start, maxEnd } = range.value;
  return completeAnalysisTextPage(
    body,
    start,
    completeTextEnd(body, start, maxEnd),
    label,
  );
};

const MAX_JSON_BYTES_PER_CODE_UNIT = 6;

function* byteBoundedAnalysisTextPageSteps(
  body: string,
  page: TextPageRange,
  envelope: JsonValue,
  label: string,
): Generator<void, AnalysisTextPageResult> {
  const range = admitAnalysisTextRange(body, page, label);
  if (!range.ok) return range;
  const { start, maxEnd } = range.value;
  const remainingBytes = Math.max(
    0,
    ANALYSIS_VIEW_PAGE_BYTES - viewPageBytesWithDigest(envelope),
  );
  if ((maxEnd - start) * MAX_JSON_BYTES_PER_CODE_UNIT <= remainingBytes)
    return completeAnalysisTextPage(
      body,
      start,
      completeTextEnd(body, start, maxEnd),
      label,
    );

  let end = start;
  let bytes = 0;
  let checkpoint = start + JSON_STRING_CHUNK_CODE_UNITS;
  while (end < maxEnd) {
    if (end >= checkpoint) {
      checkpoint = end + JSON_STRING_CHUNK_CODE_UNITS;
      yield;
    }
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
  return completeAnalysisTextPage(body, start, end, label);
}

const completeTextPageSteps = <Value>(steps: Generator<void, Value>): Value => {
  let step = steps.next();
  while (!step.done) step = steps.next();
  return step.value;
};

export const byteBoundedAnalysisTextPage = (
  body: string,
  page: TextPageRange,
  envelope: JsonValue,
  label = "Pseudocode",
): AnalysisTextPageResult =>
  completeTextPageSteps(
    byteBoundedAnalysisTextPageSteps(body, page, envelope, label),
  );

export function* byteBoundedTextItemViewSteps<
  Base extends { readonly view: TextPageRange },
>(
  body: string,
  base: Base,
  label = "Pseudocode",
): Generator<
  void,
  Result<
    Base & {
      readonly item: Readonly<z.output<typeof analysisTextPageItemSchema>>;
      readonly coverage: AnalysisViewCoverage;
    },
    AnalysisError
  >
> {
  const page = yield* byteBoundedAnalysisTextPageSteps(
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
}

export const byteBoundedTextItemView = <
  Base extends { readonly view: TextPageRange },
>(
  body: string,
  base: Base,
  label = "Pseudocode",
) => completeTextPageSteps(byteBoundedTextItemViewSteps(body, base, label));
