import type { ElectronCallPath } from "../../domain/javascript/electronStaticAnalysisTypes.js";
import { digestCanonicalValue } from "../../domain/canonicalDigest.js";

export const electronCallPathId = (
  filePath: string,
  path: ElectronCallPath,
): string => digestCanonicalValue([filePath, path], "Electron call path");
