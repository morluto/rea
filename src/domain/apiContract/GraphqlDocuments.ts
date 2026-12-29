import { GraphQLError, Source, parse, visit, type DocumentNode } from "graphql";
import { AnalysisResourceConstraintError } from "../analysisErrorCore.js";
import { fixedAllowanceOptions } from "../fixedAllowanceRemediation.js";
import { hostRangeErrorKind } from "../parseFailure.js";
import {
  API_CONTRACT_OPERATION,
  API_CONTRACT_MAX_FILE_BYTES,
  type ApiContractArtifact,
} from "./apiContract.js";
import {
  GRAPHQL_CONTRACT_LIMITS,
  type GraphqlSource,
} from "./graphqlContract.js";

export interface GraphqlSourceDocument {
  readonly artifact: ApiContractArtifact;
  readonly text: string;
}

export class GraphqlDocumentRefusal extends Error {
  readonly source: GraphqlSource | null;
  constructor(
    cause: GraphQLError,
    document: GraphqlSourceDocument,
    role: GraphqlSource["role"],
  ) {
    super("The GraphQL parser refused this document.", { cause });
    const offset = cause.positions?.[0],
      location = cause.locations?.[0];
    this.source =
      offset === undefined || location === undefined
        ? null
        : {
            role,
            sha256: document.artifact.sha256,
            start_utf16: offset,
            end_utf16: offset,
            line: location.line,
            column: location.column,
          };
  }
}

export const parseGraphqlDocument = (
  document: GraphqlSourceDocument,
  role: GraphqlSource["role"],
): DocumentNode => {
  try {
    const parsed = parse(new Source(document.text, document.artifact.path), {
      maxLexicalTokens: GRAPHQL_CONTRACT_LIMITS.lexicalTokens,
      maxComments: GRAPHQL_CONTRACT_LIMITS.comments,
      maxSourceLength: API_CONTRACT_MAX_FILE_BYTES,
    });
    let depth = 0;
    visit(parsed, {
      enter() {
        depth++;
        if (depth > GRAPHQL_CONTRACT_LIMITS.astDepth)
          throw new AnalysisResourceConstraintError(
            API_CONTRACT_OPERATION,
            "memory",
            "GraphQL AST nesting exceeds the 128-level traversal allowance.",
            { max_ast_depth: GRAPHQL_CONTRACT_LIMITS.astDepth },
            fixedAllowanceOptions(
              `The GraphQL AST nesting allowance of ${String(GRAPHQL_CONTRACT_LIMITS.astDepth)} levels`,
              "parser",
              { limit: GRAPHQL_CONTRACT_LIMITS.astDepth, unit: "levels" },
            ),
          );
      },
      leave() {
        depth--;
      },
    });
    return parsed;
  } catch (cause) {
    if (cause instanceof GraphQLError)
      throw new GraphqlDocumentRefusal(cause, document, role);
    throw graphqlRuntimeConstraint(cause, role, "parse") ?? cause;
  }
};

export const graphqlRuntimeConstraint = (
  cause: unknown,
  role: GraphqlSource["role"],
  phase: "parse" | "buildASTSchema" | "buildClientSchema",
): AnalysisResourceConstraintError | undefined => {
  const limit = hostRangeErrorKind(cause);
  if (limit === undefined) return undefined;
  const stage = phase === "parse" ? "parsing" : "schema construction";
  const input =
    role === "schema" ? "GraphQL schema" : "GraphQL operations document";
  const stack = limit === "stack-overflow";
  return new AnalysisResourceConstraintError(
    API_CONTRACT_OPERATION,
    "memory",
    stack
      ? `GraphQL ${stage} exceeded the runtime call stack.`
      : `GraphQL ${stage} exceeded a runtime representation limit.`,
    null,
    {
      cause,
      diagnostics: { parser: "graphql-js", role, phase, host_limit: limit },
      measuredExhaustion: true,
      retryable: false,
      remediationAction: stack
        ? `Reduce nesting in the ${input} and retry with a complete document.`
        : `Use a smaller, complete ${input}.`,
    },
  );
};
