import { z } from "zod";
import { errorMessage } from "../kernel/errorMessage.js";

export interface ValidationIssueFacts {
  readonly path: readonly (string | number)[];
  readonly constraint: string | undefined;
  readonly remainingIssueCount: number;
}

export const firstValidationIssue = (
  cause: unknown,
): ValidationIssueFacts | undefined => {
  if (!(cause instanceof z.ZodError)) return undefined;
  const [first, ...rest] = cause.issues;
  if (first === undefined) return undefined;
  const constraint: unknown =
    first.code === "custom" ? first.params?.["constraint"] : undefined;
  return {
    path: first.path.map((key) =>
      typeof key === "number" ? key : String(key),
    ),
    constraint: typeof constraint === "string" ? constraint : undefined,
    remainingIssueCount: rest.length,
  };
};

export const describeValidationFailure = (
  cause: unknown,
  firstIssueMessage?: string,
): string => {
  if (!(cause instanceof z.ZodError)) return errorMessage(cause);
  const [first, ...rest] = cause.issues;
  const location =
    first === undefined || first.path.length === 0
      ? "the document root"
      : first.path.map(String).join(".");
  return `at ${location}: ${firstIssueMessage ?? first?.message ?? "invalid value"}${rest.length === 0 ? "" : ` (${String(rest.length)} more issues)`}`;
};
