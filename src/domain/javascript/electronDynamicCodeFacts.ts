import type { ElectronDynamicCodeFinding } from "./electronStaticAnalysisTypes.js";

export const isPossibleCachedDataCompilation = (
  finding: ElectronDynamicCodeFinding,
): boolean => finding.cached_data_status !== "absent";
