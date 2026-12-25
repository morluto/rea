import { z } from "zod";
import type {
  JavaScriptSourcePoint,
  JavaScriptSourceRange,
} from "./javascriptStaticAnalysisTypes.js";

export const compareJavaScriptSourcePoints = (
  left: JavaScriptSourcePoint,
  right: JavaScriptSourcePoint,
): number => left.line - right.line || left.column - right.column;

export const javascriptSourceRangeContains = (
  outer: JavaScriptSourceRange,
  inner: JavaScriptSourceRange,
): boolean =>
  compareJavaScriptSourcePoints(outer.start, inner.start) <= 0 &&
  compareJavaScriptSourcePoints(outer.end, inner.end) >= 0;

export const javascriptSourceRangeKey = (
  range: JavaScriptSourceRange,
): string =>
  `${range.start.line}:${range.start.column}-${range.end.line}:${range.end.column}`;

const sourcePointSchema = z.strictObject({
  line: z.number().int().min(1),
  column: z.number().int().min(0),
});

export const javascriptSourceRangeSchema = z
  .strictObject({ start: sourcePointSchema, end: sourcePointSchema })
  .superRefine((range, context) => {
    if (compareJavaScriptSourcePoints(range.end, range.start) < 0)
      context.addIssue({
        code: "custom",
        path: ["end"],
        message: "Source range end must not precede its start",
      });
  })
  .describe(
    "One-based lines, zero-based UTF-16 columns; start inclusive, end exclusive.",
  );
