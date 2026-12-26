import type * as t from "@babel/types";
import type {
  JavaScriptOpaqueScopeEffects,
  JavaScriptSemanticAnalysisState,
} from "./javascriptSemanticState.js";

export const createSemanticOpaqueEffects =
  (): JavaScriptOpaqueScopeEffects => ({
    mayReferenceGlobalCode: false,
    evalCalls: [],
    sites: new WeakSet(),
    sloppySites: new WeakSet(),
    byScope: new Map(),
    children: new Map(),
    globalSites: [],
  });

export const recordSemanticGlobalCodeReference = (
  state: JavaScriptSemanticAnalysisState,
): void => {
  state.opaqueEffects.mayReferenceGlobalCode = true;
};

export const semanticDirectEvalRecorded = (
  state: JavaScriptSemanticAnalysisState,
): boolean => state.opaqueEffects.byScope.size > 0;

export const isSemanticDirectEvalSite = (
  node: t.Node,
  state: JavaScriptSemanticAnalysisState,
): boolean => state.opaqueEffects.sites.has(node);

export const semanticGlobalCodeSites = (
  state: JavaScriptSemanticAnalysisState,
): readonly t.Node[] => state.opaqueEffects.globalSites;
