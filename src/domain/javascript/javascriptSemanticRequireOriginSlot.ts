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

type ConvertedBuiltinReader = (
  node: t.Node,
  state: JavaScriptSemanticAnalysisState,
) => JavaScriptModuleOrigin | undefined;

type RequireLoaderReader = (
  node: t.CallExpression | t.OptionalCallExpression | t.NewExpression,
  state: JavaScriptSemanticAnalysisState,
  factoryBindingIds: ReadonlySet<string>,
) => JavaScriptRequireLoaderFact;

export const semanticRequireOriginReaders: {
  candidate: RequireOriginReader | undefined;
  converted: ConvertedBuiltinReader | undefined;
  loader: RequireLoaderReader | undefined;
} = {
  candidate: undefined,
  converted: undefined,
  loader: undefined,
};

export const readSemanticRequireOriginCandidate: RequireOriginReader = (
  node,
  state,
) => semanticRequireOriginReaders.candidate?.(node, state);

export const readSemanticConvertedBuiltinExport: ConvertedBuiltinReader = (
  node,
  state,
) => semanticRequireOriginReaders.converted?.(node, state);

export const readSemanticRequireLoader: RequireLoaderReader = (
  node,
  state,
  factoryBindingIds,
) =>
  semanticRequireOriginReaders.loader?.(node, state, factoryBindingIds) ??
  "unknown";
