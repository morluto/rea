import * as t from "@babel/types";

import { sanitizeBrowserUrl } from "./browserObservation.js";
import { hasScheme } from "./artifactPathSyntax.js";
import {
  isNullishJavaScriptSyntax,
  stringValue,
  staticObjectProperty,
  type ObjectDataPropertyValue,
} from "./javascript/javascriptAstValues.js";

export const objectValue = (
  object: t.ObjectExpression,
  name: string,
): ObjectDataPropertyValue | undefined => {
  const result = staticObjectProperty(object, name, isNullishJavaScriptSyntax);
  return result.status === "explicit" ? result.value : undefined;
};

export const objectString = (
  object: t.ObjectExpression,
  name: string,
): string | undefined => stringValue(objectValue(object, name));

export const isUrlLikeModuleSpecifier = (specifier: string): boolean =>
  specifier.startsWith("/") ||
  specifier.startsWith("./") ||
  specifier.startsWith("../") ||
  hasScheme(specifier);

export const resolveSpecifier = (
  specifier: string,
  base: string,
): string | null => {
  try {
    const resolved = new URL(specifier, base);
    if (resolved.protocol !== "http:" && resolved.protocol !== "https:")
      return null;
    return sanitizeBrowserUrl(resolved.href).url;
  } catch (cause: unknown) {
    void cause;
    return null;
  }
};

export const location = (scriptKey: string, node: t.Node) => ({
  script_key: scriptKey,
  ...locationFields(node),
});

export const locationFields = (node: t.Node) => ({
  line: node.loc?.start.line ?? null,
  column: node.loc?.start.column ?? null,
});
