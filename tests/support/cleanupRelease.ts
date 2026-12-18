import { AnalysisCleanupRelease } from "../../src/domain/analysisCleanupRelease.js";
import type { AnalysisError } from "../../src/domain/analysisErrorBase.js";

export const releaseOwnedCleanup = <T extends AnalysisError>(error: T): T => {
  const release = new AnalysisCleanupRelease();
  release.bind(error);
  release.confirm();
  return error;
};
