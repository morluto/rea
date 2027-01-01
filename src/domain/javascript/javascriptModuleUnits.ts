import type { ApplicationNode } from "./javascriptApplicationGraphSchemas.js";

type JavaScriptModuleKind =
  | "javascript-asset"
  | "javascript-module"
  | "source-module";

export const isJavaScriptModuleKind = (
  kind: ApplicationNode["kind"],
): kind is JavaScriptModuleKind =>
  kind === "javascript-asset" ||
  kind === "javascript-module" ||
  kind === "source-module";

export const isJavaScriptExportBinding = (
  observation: ApplicationNode["observations"][number],
): boolean => observation.properties.semantic_role === "export-binding";

export const isJavaScriptModuleUnit = (
  node: ApplicationNode,
): node is ApplicationNode & { readonly kind: JavaScriptModuleKind } =>
  isJavaScriptModuleKind(node.kind) &&
  !node.observations.some(isJavaScriptExportBinding);

export const isJavaScriptSourceModule = (node: ApplicationNode): boolean =>
  node.kind === "source-module" ||
  node.observations.some(
    ({ properties }) => properties.semantic_role === "source-module",
  );
