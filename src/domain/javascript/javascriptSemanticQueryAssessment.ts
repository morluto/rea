import { uniqueSorted } from "../canonicalOrdering.js";
import type { JavaScriptSemanticGraph } from "./javascriptSemanticGraph.js";
import type { JavaScriptSemanticGraphUnknown } from "./javascriptSemanticGraphSchemas.js";
import type {
  JavaScriptSemanticQueryInput,
  JavaScriptSemanticQueryResult,
} from "./javascriptSemanticQuerySchemas.js";

export interface JavaScriptSemanticQueryAssessmentInput {
  readonly graph: JavaScriptSemanticGraph;
  readonly seed: JavaScriptSemanticQueryInput["seed"];
  readonly totalSeeds: number;
  readonly expectedMatches: number;
  readonly hasExpectation: boolean;
  readonly unknowns: readonly JavaScriptSemanticGraphUnknown[];
  readonly candidateRelations: number;
}

export interface JavaScriptSemanticQueryAssessment {
  readonly status: JavaScriptSemanticQueryResult["status"];
  readonly coverage: JavaScriptSemanticQueryResult["coverage"];
  readonly limitations: string[];
}

export const assessJavaScriptSemanticQuery = (
  input: JavaScriptSemanticQueryAssessmentInput,
): JavaScriptSemanticQueryAssessment => ({
  status: queryStatus(input),
  coverage: queryCoverage(input),
  limitations: queryLimitations(input),
});

const queryCoverage = (
  input: JavaScriptSemanticQueryAssessmentInput,
): JavaScriptSemanticQueryResult["coverage"] => ({
  status:
    input.graph.coverage.status === "unavailable"
      ? "unavailable"
      : input.unknowns.length > 0 ||
          input.candidateRelations > 0 ||
          input.graph.coverage.status !== "complete" ||
          input.graph.coverage.truncated
        ? "partial"
        : "complete",
});

const queryStatus = (
  input: JavaScriptSemanticQueryAssessmentInput,
): JavaScriptSemanticQueryResult["status"] => {
  if (input.graph.coverage.status === "unavailable") return "unsupported";
  if (input.candidateRelations > 0) return "ambiguous";
  if (input.unknowns.length > 0 || input.graph.coverage.truncated)
    return "partial";
  if (
    input.totalSeeds === 0 ||
    (input.hasExpectation && input.expectedMatches === 0)
  )
    return input.graph.coverage.status !== "complete" ? "partial" : "no-match";
  return input.totalSeeds > 1 ? "ambiguous" : "found";
};

const queryLimitations = (
  input: JavaScriptSemanticQueryAssessmentInput,
): string[] =>
  uniqueSorted([
    "Semantic graph reachability is a static inference and does not prove runtime execution.",
    ...input.graph.limitations,
    ...(input.unknowns.length === 0
      ? []
      : [
          "Relevant dynamic, unsupported, incomplete, or ambiguous semantics remain unknown.",
        ]),
    ...(input.candidateRelations === 0
      ? []
      : [
          "Candidate relations remain ambiguous and do not establish a resolved semantic path.",
        ]),
    ...(input.totalSeeds === 0 ? unmatchedSeedLimitations(input) : []),
  ]);

const SEMANTIC_NODE_RETENTION_PARAMETERS = new Set([
  "max_semantic_nodes",
  "max_semantic_nodes_per_file",
]);

const NUMERIC_LITERAL_TEXT =
  /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$|^0[xX][\da-fA-F]+$|^0[oO][0-7]+$|^0[bB][01]+$/u;

const unmatchedSeedLimitations = (
  input: JavaScriptSemanticQueryAssessmentInput,
): string[] => {
  const reached = (input.graph.coverage.controls ?? []).filter(
    ({ parameter }) => SEMANTIC_NODE_RETENTION_PARAMETERS.has(parameter),
  );
  const settings = reached
    .map(
      ({ parameter, effective_value }) =>
        `${parameter} ${String(effective_value)}`,
    )
    .join(" and ");
  const parameters = reached.map(({ parameter }) => parameter).join(" and ");
  const seed = input.seed;
  return [
    ...(reached.length === 0
      ? []
      : [
          `No seed matched, and semantic node retention stopped at ${settings}, so a matching node can be in the omitted part of the analyzed sources; this result does not show absence. Raise ${parameters} on the next analyze_javascript_application call (coverage.controls of the application Evidence lists the bounds), then trace the new Evidence.`,
        ]),
    ...(seed.kind === "literal" &&
    typeof seed.value === "string" &&
    NUMERIC_LITERAL_TEXT.test(seed.value.trim())
      ? [
          `The literal seed is the string ${JSON.stringify(seed.value)}. String seeds match string literals only; numeric literals match a JSON number by value, so pass value ${String(Number(seed.value))}, which matches that number in any source spelling such as an exponent or hexadecimal form.`,
        ]
      : []),
  ];
};
