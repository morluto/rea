import type * as t from "@babel/types";
import type { JavaScriptModuleOrigin } from "./javascriptSemanticIr.js";
import type { JavaScriptSemanticAnalysisState } from "./javascriptSemanticState.js";

export interface JavaScriptRequireOrigin {
  readonly origin: JavaScriptModuleOrigin;
  readonly call: t.CallExpression | t.OptionalCallExpression;
}

export type JavaScriptRequireLoaderFact =
  | "commonjs-loader"
  | "factory-loader"
  | "create-require"
  | "local"
  | "unknown";

type RequireOriginReader = (
  node: t.Node | null | undefined,
  state: JavaScriptSemanticAnalysisState,
) => JavaScriptRequireOrigin | undefined;

type RequireLoaderReader = (
  node: t.CallExpression | t.OptionalCallExpression | t.NewExpression,
  state: JavaScriptSemanticAnalysisState,
  factoryBindingIds: ReadonlySet<string>,
) => JavaScriptRequireLoaderFact;

export const semanticRequireOriginReaders: {
  origin: RequireOriginReader | undefined;
  candidate: RequireOriginReader | undefined;
  loader: RequireLoaderReader | undefined;
} = { origin: undefined, candidate: undefined, loader: undefined };

export const readSemanticRequireOrigin: RequireOriginReader = (node, state) =>
  semanticRequireOriginReaders.origin?.(node, state);

export const readSemanticRequireOriginCandidate: RequireOriginReader = (
  node,
  state,
) => semanticRequireOriginReaders.candidate?.(node, state);

export const readSemanticRequireLoader: RequireLoaderReader = (
  node,
  state,
  factoryBindingIds,
) =>
  semanticRequireOriginReaders.loader?.(node, state, factoryBindingIds) ??
  "unknown";
