import type { DirectAnalysisDependencies } from "../../src/application/DirectAnalysisDependencies.js";
import { parseConfig } from "../../src/config/parseConfig.js";

export const directAnalysisDependencies = (
  createSession: () => ReturnType<
    DirectAnalysisDependencies["createArtifactBinarySession"]
  >,
  overrides: Partial<DirectAnalysisDependencies> = {},
): DirectAnalysisDependencies => ({
  readConfiguration: () => parseConfig({}),
  createBinarySession: createSession,
  createNativeDispatchBinarySession: createSession,
  createArtifactBinarySession: createSession,
  createNativeBinarySession: createSession,
  createManagedBinarySession: createSession,
  ...overrides,
});
