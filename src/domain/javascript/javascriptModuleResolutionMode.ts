import { posix } from "node:path";
import type { JavaScriptArtifactFileKind } from "./javascriptArtifactFiles.js";

export const isJsonModuleTarget = (
  path: string,
  kind: JavaScriptArtifactFileKind | undefined,
): boolean =>
  posix.extname(path) === ".json" &&
  (kind === "json" || kind === "package-json");

export const isNativeAddonModuleTarget = (
  path: string,
  kind: JavaScriptArtifactFileKind | undefined,
): boolean => posix.extname(path) === ".node" && kind === "native-addon";

export const explicitJavaScriptLoaderMode = (
  path?: string,
): "module" | "commonjs" | undefined => {
  switch (path === undefined ? undefined : posix.extname(path)) {
    case ".mjs":
    case ".mts":
      return "module";
    case ".cjs":
    case ".cts":
      return "commonjs";
    default:
      return undefined;
  }
};

export const hasCaseVariantJavaScriptLoaderSuffix = (
  path?: string,
): boolean => {
  if (path === undefined) return false;
  const suffix = /\.(?:js|ts|mjs|cjs|mts|cts)$/iu.exec(path)?.[0];
  return suffix !== undefined && suffix !== suffix.toLowerCase();
};

export type JavaScriptModuleResolutionMode =
  | "import"
  | "require"
  | "compiler-dependent";

export const moduleResolutionModeForJavaScriptReference = (
  sourcePath: string,
  referenceKind:
    | "static-import"
    | "dynamic-import"
    | "import-meta-resolve"
    | "require",
  explicitMode?: JavaScriptModuleResolutionMode,
): JavaScriptModuleResolutionMode => {
  if (explicitMode !== undefined) return explicitMode;
  if (referenceKind === "require") return "require";
  if (
    referenceKind === "dynamic-import" ||
    referenceKind === "import-meta-resolve"
  )
    return "import";
  const loaderMode = explicitJavaScriptLoaderMode(sourcePath);
  if (loaderMode !== undefined)
    return loaderMode === "commonjs" ? "require" : "import";
  const extension = posix.extname(sourcePath).toLowerCase();
  if (extension === ".ts" || extension === ".tsx") return "compiler-dependent";
  return "import";
};
