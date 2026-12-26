import type { StandardSchemaWithJSON } from "@modelcontextprotocol/server";
import type { AnalysisInputIssue } from "../domain/analysisErrorCore.js";

export const advertisedSchema = (
  jsonSchema: StandardSchemaWithJSON["~standard"]["jsonSchema"],
): StandardSchemaWithJSON => ({
  "~standard": {
    version: 1,
    vendor: "rea",
    jsonSchema,
    validate: (value) => ({ value }),
  },
});

export type InputIssues = NonNullable<
  Awaited<ReturnType<StandardSchemaWithJSON["~standard"]["validate"]>>["issues"]
>;

export const inputIssueText = ({
  path,
  message,
}: InputIssues[number]): string =>
  path === undefined || path.length === 0
    ? message
    : `${path.map((part) => String(typeof part === "object" ? part.key : part)).join(".")}: ${message}`;

export const inputIssueDiagnostic = (issues: InputIssues): string =>
  issues.map(inputIssueText).join(", ");

export const standardInputIssue = (
  issues: InputIssues,
): AnalysisInputIssue => ({
  path: [],
  reason: "invalid_value",
  message: inputIssueDiagnostic(issues),
});
