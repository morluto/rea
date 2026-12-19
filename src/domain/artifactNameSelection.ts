import { zipPackageFormatForPath } from "./zipPackageFormat.js";

export const hasRiffXma2Filename = (path: string): boolean =>
  /\.(?:xma|xma2)$/iu.test(path);

export const namedArtifactFormat = (
  path: string,
): "asar" | "plist" | "source-map" | "javascript" | undefined => {
  const lower = path.toLowerCase();
  if (lower.endsWith(".asar")) return "asar";
  if (lower.endsWith(".plist")) return "plist";
  if (lower.endsWith(".map")) return "source-map";
  return /\.(?:m?js|cjs)$/u.test(lower) ? "javascript" : undefined;
};

export const hasQualcommMbnFilename = (path: string): boolean =>
  /\.mbn$/iu.test(path);

export const artifactNameForClassification = (
  selectedPath: string,
  canonicalPath: string,
): string =>
  hasRiffXma2Filename(selectedPath) ||
  namedArtifactFormat(selectedPath) !== undefined ||
  zipPackageFormatForPath(selectedPath) !== undefined ||
  hasQualcommMbnFilename(selectedPath) ||
  /\.(?:app|pkg|dmg)$/iu.test(selectedPath)
    ? selectedPath
    : canonicalPath;
