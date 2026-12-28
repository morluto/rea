import * as t from "@babel/types";

import { inspectElectronBrowserNode } from "./electronStaticAnalysisBrowser.js";
import { deferElectronDynamicCode } from "./electronStaticAnalysisDynamicCode.js";
import { inspectElectronIpcNode } from "./electronStaticAnalysisIpc.js";
import { inspectElectronNativeNode } from "./electronStaticAnalysisNative.js";
import { inspectElectronProtocolNode } from "./electronStaticAnalysisProtocol.js";
import type { JavaScriptFindingContext } from "./javascriptStaticAnalysisState.js";
import type { JavaScriptSemanticAnalysisState } from "./javascriptSemanticState.js";
import {
  electronCandidateAuthority,
  electronCalleePath,
} from "./electronStaticAnalysisValues.js";
import { addLocatedFinding } from "./javascriptStaticAnalysisFindings.js";
import { range } from "./javascriptStaticAnalysisHelpers.js";

export const inspectElectronStaticNode = (
  node: t.Node,
  context: JavaScriptFindingContext,
  bindings: JavaScriptSemanticAnalysisState,
): void => {
  inspectElectronBrowserNode(node, context);
  inspectElectronIpcNode(node, context);
  inspectElectronNativeNode(node, context);
  deferElectronDynamicCode(node, context, bindings);
  const path =
    t.isCallExpression(node) || t.isOptionalCallExpression(node)
      ? (electronCalleePath(node.callee, context) ??
        context.electronInvocationPath?.(node))
      : undefined;
  const provenAppPathChange =
    context.electronAppPathChangePossible?.(node) === true;
  const candidateAppPathChange =
    !provenAppPathChange &&
    context.electronCandidateAppPathChangePossible?.(node) === true;
  if (
    (path !== undefined &&
      path[0] === "app" &&
      path[1] === "setAppPath" &&
      path
        .slice(2)
        .every((member) => ["call", "apply", "bind"].includes(member))) ||
    provenAppPathChange ||
    candidateAppPathChange
  )
    addLocatedFinding(context, {
      collection: context.accumulator.appPathChanges,
      key: "electron:app-path-change",
      node,
      value: {
        ...(candidateAppPathChange
          ? { loader_authority: "candidate" as const }
          : {}),
        ...(t.isCallExpression(node) || t.isOptionalCallExpression(node)
          ? electronCandidateAuthority(node.callee, context)
          : {}),
        module_key: null,
        location: range(node),
      },
    });
  inspectElectronProtocolNode(node, context);
};
