import { z } from "zod";
import type { AnalysisInputIssue } from "./analysisErrorCore.js";

const isTextArgument = (schema: unknown): boolean => {
  if (
    schema instanceof z.ZodOptional ||
    schema instanceof z.ZodDefault ||
    schema instanceof z.ZodNullable
  )
    return isTextArgument(schema.unwrap());
  return schema instanceof z.ZodString;
};

interface ArgumentMistakeGuidance {
  readonly applies: (fields: Readonly<Record<string, unknown>>) => boolean;
  readonly expected: string;
  readonly message: string;
  readonly remediation: string;
}

const argumentCorrection = (
  given: string,
  expected: string,
  detail = "",
): ArgumentMistakeGuidance => ({
  expected,
  applies: (fields) => isTextArgument(fields[expected]),
  message: `Unrecognized argument '${given}'; did you mean '${expected}'?`,
  remediation: `Use '${expected}'${detail} instead of '${given}'.`,
});

const PROCEDURE_INSTEAD_OF_ADDRESS = argumentCorrection(
  "address",
  "procedure",
  " (a procedure name or address)",
);
const ADDRESS_INSTEAD_OF_PROCEDURE = argumentCorrection("procedure", "address");
const PATTERN_INSTEAD_OF_QUERY = argumentCorrection("query", "pattern");
const QUERY_INSTEAD_OF_PATTERN = argumentCorrection("pattern", "query");

const semanticQueryAction =
  "Supply a 'query' object with 'seed' and 'direction'.";

const SEMANTIC_QUERY: ArgumentMistakeGuidance = {
  expected: "query",
  applies: ({ query }) =>
    query instanceof z.ZodObject &&
    Object.hasOwn(query.shape, "seed") &&
    Object.hasOwn(query.shape, "direction"),
  message: `Unrecognized argument 'pattern'. ${semanticQueryAction}`,
  remediation: semanticQueryAction,
};

const INSTRUCTION_QUERY_ALIASES: ReadonlySet<string> = new Set([
  "pattern",
  "query",
  "immediate",
  "constant",
  "value",
]);

const instructionQueryInstead = (
  argumentName: string,
): ArgumentMistakeGuidance => ({
  expected: "scalar",
  applies: (fields) =>
    ["mnemonic", "operand", "scalar"].every((key) =>
      Object.hasOwn(fields, key),
    ),
  message: `Unrecognized argument '${argumentName}'; search_instructions takes mnemonic, operand, or scalar.`,
  remediation:
    "Use 'scalar' for an immediate value, 'mnemonic' for the instruction name, or 'operand' for operand text.",
});

const correctionFor = (
  operation: string | undefined,
  argumentName: string,
): ArgumentMistakeGuidance | undefined => {
  if (operation === undefined) return undefined;
  if (
    operation === "search_instructions" &&
    INSTRUCTION_QUERY_ALIASES.has(argumentName)
  )
    return instructionQueryInstead(argumentName);
  if (operation === "trace_javascript_semantics" && argumentName === "pattern")
    return SEMANTIC_QUERY;
  switch (argumentName) {
    case "address":
      return PROCEDURE_INSTEAD_OF_ADDRESS;
    case "procedure":
      return ADDRESS_INSTEAD_OF_PROCEDURE;
    case "query":
      return PATTERN_INSTEAD_OF_QUERY;
    case "pattern":
      return QUERY_INSTEAD_OF_PATTERN;
    default:
      return undefined;
  }
};

export const knownArgumentMistakeGuidance = (
  operation: string | undefined,
  argumentName: string,
  schema: z.ZodType | undefined,
): ArgumentMistakeGuidance | undefined => {
  const correction = correctionFor(operation, argumentName);
  if (correction === undefined || !(schema instanceof z.ZodObject))
    return undefined;
  const fields: Readonly<Record<string, unknown>> = schema.shape;
  return !Object.hasOwn(fields, argumentName) && correction.applies(fields)
    ? correction
    : undefined;
};

export const knownArgumentMistakeRemediation = (
  operation: string,
  issues: readonly AnalysisInputIssue[],
): string | undefined => {
  const hints: string[] = [];
  const seen = new Set<string>();
  for (const issue of issues) {
    if (issue.reason !== "unknown_argument" || issue.path.length !== 1)
      continue;
    const key = issue.path[0];
    if (typeof key !== "string") continue;
    const guidance = correctionFor(operation, key);
    if (
      guidance !== undefined &&
      issue.expected === guidance.expected &&
      !seen.has(guidance.remediation)
    ) {
      seen.add(guidance.remediation);
      hints.push(guidance.remediation);
    }
  }
  return hints.length === 0 ? undefined : hints.join(" ");
};

export interface ViewMistakeGuidance {
  readonly message: string;
  readonly remediation?: string;
}

export const knownViewMistakeGuidance = (
  operation: string | undefined,
  input: unknown,
  path: readonly (string | number)[],
): ViewMistakeGuidance | undefined => {
  if (operation !== "inspect_analysis_view") return undefined;
  const isViewProjection =
    path.length >= 2 &&
    path[path.length - 2] === "view" &&
    path[path.length - 1] === "projection";
  if (!isViewProjection) return undefined;

  const rawView =
    typeof input === "object" && input !== null
      ? ((input as Record<string, unknown>).view ??
        (
          (input as Record<string, unknown>).input as
            | Record<string, unknown>
            | undefined
        )?.view)
      : undefined;
  if (typeof rawView !== "object" || rawView === null) return undefined;

  const viewRecord = rawView as Record<string, unknown>;
  if (
    viewRecord.kind === "javascript" &&
    viewRecord.collection === "modules" &&
    viewRecord.projection === undefined
  ) {
    return {
      message:
        "To page modules, use view: { kind: 'page', collection: 'modules' }. For module references, specify projection: 'references'.",
      remediation:
        "Use view: { kind: 'page', collection: 'modules' } to page modules, or set projection: 'references'.",
    };
  }
  return undefined;
};
