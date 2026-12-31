import { z } from "zod";
import type { AnalysisInputIssue } from "./analysisErrorCore.js";

const argumentType = (schema: unknown): unknown => {
  if (
    schema instanceof z.ZodOptional ||
    schema instanceof z.ZodDefault ||
    schema instanceof z.ZodNullable
  )
    return argumentType(schema.unwrap());
  return schema;
};

interface ArgumentMistakeGuidance {
  readonly expected: string;
  readonly message: string;
  readonly argumentRemediation: string;
}

const argumentCorrection = (
  given: string,
  expected: string,
  detail = "",
): ArgumentMistakeGuidance => ({
  expected,
  message: `Unrecognized argument '${given}'; did you mean '${expected}'?`,
  argumentRemediation: `Use '${expected}'${detail} instead of '${given}'.`,
});

const PROCEDURE_INSTEAD_OF_ADDRESS = argumentCorrection(
  "address",
  "procedure",
  " (a procedure name or address)",
);
const ADDRESS_INSTEAD_OF_PROCEDURE = argumentCorrection("procedure", "address");
const PATTERN_INSTEAD_OF_QUERY = argumentCorrection("query", "pattern");
const QUERY_INSTEAD_OF_PATTERN = argumentCorrection("pattern", "query");

const CURSOR_INSTEAD_OF_NEXT_CURSOR = argumentCorrection(
  "next_cursor",
  "cursor",
  " with the non-empty token returned by the previous page",
);

const OFFSET_INSTEAD_OF_NEXT_OFFSET = argumentCorrection(
  "next_offset",
  "offset",
  " with the next_offset returned by the previous page",
);

const semanticQueryAction =
  "Supply a 'query' object with 'seed' and 'direction'.";

const SEMANTIC_QUERY: ArgumentMistakeGuidance = {
  expected: "query",
  message: `Unrecognized argument 'pattern'. ${semanticQueryAction}`,
  argumentRemediation: semanticQueryAction,
};

const INSTRUCTION_QUERY_ALIASES: ReadonlySet<string> = new Set([
  "pattern",
  "query",
  "immediate",
  "constant",
  "value",
]);

const textCorrection = (
  argumentName: string,
): ArgumentMistakeGuidance | undefined => {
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

const namedOffsetCorrection = (
  argumentName: string,
  fields: Readonly<Record<string, unknown>>,
  value: unknown,
): ArgumentMistakeGuidance | undefined => {
  const match = /^next_([a-z][a-z0-9_]*)_offset$/u.exec(argumentName);
  if (match === null) return undefined;
  const expected = `${match[1]!}_offset`;
  const field = argumentType(fields[expected]);
  if (!(field instanceof z.ZodNumber) || typeof value !== "number")
    return undefined;
  return field.safeParse(value).success
    ? argumentCorrection(
        argumentName,
        expected,
        ` with the ${argumentName} returned by the previous page`,
      )
    : undefined;
};

const pageCorrection = (
  key: "next_cursor" | "next_offset",
  fields: Readonly<Record<string, unknown>>,
  value: unknown,
): ArgumentMistakeGuidance | undefined => {
  const hint =
    key === "next_cursor"
      ? CURSOR_INSTEAD_OF_NEXT_CURSOR
      : OFFSET_INSTEAD_OF_NEXT_OFFSET;
  const field = argumentType(fields[hint.expected]);
  if (key === "next_cursor") {
    if (
      !(field instanceof z.ZodString) ||
      typeof value !== "string" ||
      value.length === 0
    )
      return undefined;
  } else if (!(field instanceof z.ZodNumber) || typeof value !== "number")
    return undefined;
  return field.safeParse(value).success ? hint : undefined;
};

export const knownArgumentMistakeGuidance = (
  operation: string,
  argumentName: string,
  schema: z.ZodType | undefined,
  argumentAt: (name: string) => unknown,
): ArgumentMistakeGuidance | undefined => {
  if (!(schema instanceof z.ZodObject)) return undefined;
  const fields: Readonly<Record<string, unknown>> = schema.shape;
  if (Object.hasOwn(fields, argumentName)) return undefined;
  if (argumentName === "next_cursor" || argumentName === "next_offset")
    return pageCorrection(argumentName, fields, argumentAt(argumentName));
  const namedOffset = namedOffsetCorrection(
    argumentName,
    fields,
    argumentAt(argumentName),
  );
  if (namedOffset !== undefined) return namedOffset;
  if (
    operation === "search_instructions" &&
    INSTRUCTION_QUERY_ALIASES.has(argumentName) &&
    ["mnemonic", "operand", "scalar"].every((key) => Object.hasOwn(fields, key))
  )
    return {
      expected: "scalar",
      message: `Unrecognized argument '${argumentName}'; search_instructions takes mnemonic, operand, or scalar.`,
      argumentRemediation:
        "Use 'scalar' for an immediate value, 'mnemonic' for the instruction name, or 'operand' for operand text.",
    };
  if (
    operation === "trace_javascript_semantics" &&
    argumentName === "pattern"
  ) {
    const query = argumentType(fields.query);
    if (
      query instanceof z.ZodObject &&
      Object.hasOwn(query.shape, "seed") &&
      Object.hasOwn(query.shape, "direction")
    )
      return SEMANTIC_QUERY;
  }
  if (
    argumentName === "procedure" &&
    argumentType(fields.symbol) instanceof z.ZodString
  )
    return undefined;
  const correction = textCorrection(argumentName);
  return correction !== undefined &&
    argumentType(fields[correction.expected]) instanceof z.ZodString
    ? correction
    : undefined;
};

export const knownArgumentMistakeRemediation = (
  issues: readonly AnalysisInputIssue[],
): string | undefined => {
  const hints = new Set<string>();
  for (const issue of issues) {
    if (
      issue.reason === "unknown_argument" &&
      issue.path.length === 1 &&
      issue.argumentRemediation !== undefined
    )
      hints.add(issue.argumentRemediation);
  }
  return hints.size === 0 ? undefined : [...hints].join(" ");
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
