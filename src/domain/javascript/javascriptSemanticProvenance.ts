import type {
  JavaScriptBindingProvenance,
  JavaScriptModuleOrigin,
} from "./javascriptSemanticIr.js";
import type { JavaScriptSemanticPrimitive } from "./javascriptSemanticValueTypes.js";
import { uniqueSortedBy } from "../canonicalOrdering.js";

export const semanticLocalProvenance = (): JavaScriptBindingProvenance => ({
  status: "local",
  origins: [],
  reason: null,
});

export const semanticUnresolvedProvenance = (
  status: "unknown" | "cycle",
  reason: string,
): JavaScriptBindingProvenance => ({ status, origins: [], reason });

export const semanticAmbiguousProvenance = (
  origins: readonly JavaScriptModuleOrigin[],
  reason: string,
): JavaScriptBindingProvenance => ({ status: "ambiguous", origins, reason });

export const semanticOriginsProvenance = (
  origins: readonly JavaScriptModuleOrigin[],
): JavaScriptBindingProvenance => {
  const unique = uniqueSemanticOrigins(origins);
  const origin = unique[0];
  return unique.length === 1 &&
    origin !== undefined &&
    origin.loaderAuthority !== "candidate"
    ? { status: "module", origins: [origin], reason: null }
    : semanticAmbiguousProvenance(
        unique,
        unique.some(({ loaderAuthority }) => loaderAuthority === "candidate")
          ? "CommonJS loader authority is unknown."
          : "Multiple module origins.",
      );
};

export const uniqueSemanticOrigins = (
  origins: readonly JavaScriptModuleOrigin[],
): JavaScriptModuleOrigin[] => uniqueSortedBy(origins, semanticOriginKey);

const semanticOriginKey = (origin: JavaScriptModuleOrigin): string =>
  JSON.stringify([
    origin.specifier,
    origin.importedPath,
    origin.resolutionMode ?? "import",
    origin.loaderAuthority ?? "proven",
  ]);

export const semanticPrimitiveKey = (
  value: JavaScriptSemanticPrimitive,
): string =>
  `${value === null ? "null" : typeof value}:${JSON.stringify(value)}`;

export const semanticBuiltinNamespacePath = (
  importedPath: readonly string[],
): boolean =>
  importedPath.length === 0 ||
  (importedPath.length === 1 && importedPath[0] === "default");
