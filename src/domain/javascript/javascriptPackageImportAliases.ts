import { selectPackageSubpathPattern } from "./javascriptPackageSubpathPatterns.js";

export type PackageImportSpecifierClassification =
  | { readonly kind: "invalid" }
  | { readonly kind: "exact"; readonly key: string };

export type PackageImportLookup =
  | { readonly kind: "undefined-map" }
  | {
      readonly kind: "missing-key";
      readonly declared: readonly string[];
    }
  | {
      readonly kind: "pattern-found";
      readonly target: unknown;
      readonly capture: string;
      readonly declared: readonly string[];
    }
  | {
      readonly kind: "found";
      readonly target: unknown;
      readonly declared: readonly string[];
    };

export type PackageImportTargetClassification =
  | { readonly kind: "relative"; readonly target: string }
  | { readonly kind: "invalid"; readonly target: string }
  | { readonly kind: "recursive"; readonly target: string }
  | { readonly kind: "external-package"; readonly target: string };

export const classifyPackageImportSpecifier = (
  specifier: string,
): PackageImportSpecifierClassification => {
  if (specifier === "#" || specifier.endsWith("/")) return { kind: "invalid" };
  return { kind: "exact", key: specifier };
};

export const isPackageImportPatternKey = (key: string): boolean =>
  key.includes("*") || key.endsWith("/");

export const lookupPackageImport = (
  imports: unknown,
  key: string,
): PackageImportLookup => {
  if (typeof imports !== "object" || imports === null || Array.isArray(imports))
    return { kind: "undefined-map" };
  const declared = Object.keys(imports);
  if (Object.hasOwn(imports, key) && !isPackageImportPatternKey(key))
    return {
      kind: "found",
      target: Reflect.get(imports, key),
      declared,
    };
  const pattern = selectPackageSubpathPattern(declared, key);
  if (pattern !== null)
    return {
      kind: "pattern-found",
      target: Reflect.get(imports, pattern.key),
      capture: pattern.capture,
      declared,
    };
  return { kind: "missing-key", declared };
};

export const classifyPackageImportTargetString = (
  target: string,
): PackageImportTargetClassification => {
  if (target.startsWith("./")) return { kind: "relative", target };
  if (
    target.startsWith("../") ||
    target.startsWith("/") ||
    URL.canParse(target)
  )
    return { kind: "invalid", target };
  if (target.startsWith("#")) return { kind: "recursive", target };
  return { kind: "external-package", target };
};
